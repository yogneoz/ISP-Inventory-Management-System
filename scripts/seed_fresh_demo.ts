// ============================================================================
// `npm run seed:fresh-demo` — wipe every operational table and log, apply the
// schema, seed the canonical demo masters/data, then leave ONLY the Super Admin
// system login and seed one unlinked employee for each staff role so the real
// HR onboarding -> User Access role assignment workflow can be tested.
//
// The BS calendar reference tables are preserved (they are not business data),
// exactly like `npm run seed:verify`. Audit and transaction logs are wiped.
// ============================================================================
import dotenv from 'dotenv';
import pg from 'pg';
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

async function main() {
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
