// ============================================================================
// `npm run seed:fresh-demo -- --yes` — wipe every operational table and log,
// apply the schema, seed the canonical demo masters/data, then leave ONLY the
// Super Admin system login and create one active employee with a linked login
// for each staff role so the real HR onboarding -> User Access workflow can be
// tested.
//
// Safety: the command refuses to run without --yes and refuses production.
// Pass `--backup [file]` to take a custom-format pg_dump copy before the wipe
// (the default file goes under ./backups/). The BS calendar reference tables
// are preserved (they are not business data), exactly like `npm run seed:verify`.
// Audit and transaction logs are wiped.
// ============================================================================
import dotenv from 'dotenv';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runSchemaMigrations } from '../server/src/boot/migrations';
import {
  applyVerificationSeed,
  wipeOperationalData,
} from './seed/applyVerificationSeed';
import { buildVerificationDataset, checkDatasetInvariants } from './seed/verificationDataset';
import { applyDemoModuleFixtures } from './seed/demoModuleFixtures';
import { assertBsCalendarReady } from './seed/bsCalendarSeed';
import { replaceUsersWithOnboardingEmployees, ONBOARDING_ROLE_EMPLOYEES, FRESH_DEMO_PASSWORD } from './seed/freshDemoAccounts';
import { buildPermissionSeedEntries } from '../server/src/boot/permissionSeed';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { assertCurrentDatabase, describeTarget, resolveDbTarget } from './dbTarget.mjs';

dotenv.config({ quiet: true } as any);
const { Pool } = pg;
const TARGET = resolveDbTarget();

function usage(): void {
  console.log('Usage: npm run seed:fresh-demo -- --yes [--backup [file]]');
  console.log('  --yes            Confirm the destructive wipe of operational rows and logs.');
  console.log('  --backup [file]  Run pg_dump (custom format) before the wipe; default ./backups/fresh-demo-<UTC>.dump.');
  console.log('  --help           Show this help.');
}

function parseOptions(argv: string[]): { confirmed: boolean; backupPath: string | null; help: boolean } {
  let confirmed = false;
  let backupPath: string | null = null;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--yes') confirmed = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--backup') {
      const next = argv[index + 1];
      if (next && !next.startsWith('--')) {
        backupPath = next;
        index += 1;
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        backupPath = path.join(process.cwd(), 'backups', `fresh-demo-${stamp}.dump`);
      }
    } else if (arg.startsWith('--backup=')) {
      backupPath = arg.slice('--backup='.length);
      if (!backupPath) throw new Error('--backup needs a file path after "=".');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { confirmed, backupPath, help };
}

async function main() {
  let options: { confirmed: boolean; backupPath: string | null; help: boolean };
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (err: any) {
    console.error(`Fresh demo seed: ${err?.message || err}`);
    usage();
    process.exit(1);
  }
  if (options.help) {
    usage();
    return;
  }
  if (process.env.NODE_ENV === 'production') {
    console.error('Refusing to run seed:fresh-demo with NODE_ENV=production. It wipes operational data and logs.');
    process.exit(1);
  }
  if (!options.confirmed) {
    console.error('Refusing to wipe operational data and logs without --yes.');
    usage();
    process.exit(1);
  }
  const backupPath = options.backupPath ? path.resolve(options.backupPath) : null;

  const dataset = buildVerificationDataset();
  const invariantErrors = checkDatasetInvariants(dataset);
  if (invariantErrors.length > 0) {
    console.error('Verification dataset does not satisfy its own rules:');
    for (const error of invariantErrors) console.error(`   - ${error}`);
    process.exit(1);
  }

  console.log('------------------------------------------------------------------');
  console.log('Fresh demo seeder (HR onboarding + User Access workflow)');
  console.log(`Target: ${describeTarget(TARGET)}`);
  console.log('------------------------------------------------------------------');

  const pool = new Pool({ connectionString: TARGET.connectionString, connectionTimeoutMillis: 8000 });
  const client = await pool.connect();
  try {
    const reached = await assertCurrentDatabase(client, TARGET, { label: 'seed target' });
    console.log(`Server reports ${reached.reached}; current_database() matches the target.`);
    const schemaSql = fs.readFileSync(path.join(process.cwd(), 'scripts', 'schema.sql'), 'utf8');

    if (backupPath) {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      console.log(`Taking a pre-wipe backup with pg_dump: ${backupPath}`);
      const dump = spawnSync(
        process.env.BACKUP_PG_DUMP || 'pg_dump',
        ['-Fc', '--no-acl', '--no-owner', '-f', backupPath, TARGET.connectionString],
        { encoding: 'utf8' }
      );
      if (dump.error) throw new Error(`pg_dump could not start: ${dump.error.message}`);
      if (dump.status !== 0) {
        throw new Error(`pg_dump failed (exit ${dump.status}): ${(dump.stderr || '').trim()}`);
      }
      console.log(`Pre-wipe backup saved: ${backupPath}`);
    }

    console.log('WARNING: this run will clear all operational rows and logs in the target above.');
    await assertBsCalendarReady(client);

    let wiped: string[] = [];
    let applied: string[] = [];
    await client.query('BEGIN');
    try {
      wiped = await wipeOperationalData(client);
      await client.query(schemaSql);
      applied = (
        await runSchemaMigrations(client, {
          baselineSql: schemaSql,
          migrationsDir: path.join(process.cwd(), 'scripts', 'migrations'),
          transaction: 'outer',
        })
      ).applied;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      console.error('Reset rolled back: the database is unchanged and no rows were seeded.');
      throw err;
    }
    console.log(`Cleared ${wiped.length} tables (all operational rows and logs; BS calendar preserved).`);
    console.log(`Migrations recorded: ${applied.length ? applied.join(', ') : 'none pending'}.`);

    console.log('Seeding canonical demo masters, documents, stock and ledger...');
    const summary = await applyVerificationSeed(client, dataset);
    console.log('Seeding demo module fixtures (finance, operations, HR, settings)...');
    Object.assign(summary, await applyDemoModuleFixtures(client, dataset));

    console.log('Replacing demo logins with the HR onboarding role employees...');
    const fresh = await replaceUsersWithOnboardingEmployees(client);
    summary.freshDemoEmployees = fresh.seededEmployees;
    Object.assign(summary, fresh.workplace);

    // Make sure the new permission matrix row exists immediately (the server
    // also seeds missing operations on boot).
    for (const [operationId, role, allowed] of buildPermissionSeedEntries(DEFAULT_PERMISSIONS_MATRIX)) {
      await client.query(
        'INSERT INTO permission_matrix (operation_id, role, allowed) VALUES ($1, $2, $3) ON CONFLICT (operation_id, role) DO NOTHING',
        [operationId, role, allowed]
      );
    }

    const users = (await client.query(
    'SELECT u.email, u.role, u.status, e.employee_code, e.is_active FROM users u LEFT JOIN employees e ON e.user_id = u.id ORDER BY u.email'
  )).rows as Array<{ email: string; role: string; status: string; employee_code: string | null; is_active: boolean | null }>;
    console.log(`Seeded rows: ${JSON.stringify(summary)}`);
    console.log(`Logins after cleanup (${fresh.removedUsers} old users removed, ${users.length} total):`);
    for (const user of users) {
      console.log(`  ${user.email} / ${FRESH_DEMO_PASSWORD}  ${user.role}  ${user.employee_code ? `employee ${user.employee_code}` : 'system account'}`);
    }
    console.log('All 11 role employees have an active linked login. Sign in as any listed account with Demo@123.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Fresh demo seed failed:', err);
  process.exit(1);
});
