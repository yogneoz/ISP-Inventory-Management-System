/**
 * Reset the schema and record the migration ledger, in ONE transaction.
 *
 * `npm run setup:pg` runs this after the destructive guard and before the
 * seeder:
 *
 *   tsx scripts/record_schema_migrations.ts            # wipe + schema + ledger
 *   tsx scripts/record_schema_migrations.ts --keep-data # keep rows, still record
 *
 * Why the whole reset is one transaction: this script used to record the ledger
 * in a second process, after the wipe and schema.sql had already committed. When
 * the recorder stopped partway — 0011's role CHECK rejecting a seeded
 * LOAN_PAYABLE account is the case that broke this workstation — the database
 * kept the wipe and the schema but not the ledger, so the next boot or seed ran
 * migrations against rows that made them fail again.
 *
 * Why it must run before any row is inserted: boot adopts the current shape and
 * then applies every unrecorded migration. Seeding first (as `seed:verify` used
 * to) leaves rows that an older migration's CHECK rejects, which is exactly the
 * unbootable state this script exists to prevent.
 *
 * The target comes from scripts/dbTarget.mjs — the ONE resolver — and the
 * connection is checked against the server with `current_database()` before any
 * destructive statement. This file used to rank DATABASE_URL above POSTGRES_DB,
 * so a reset aimed at a throwaway wiped `inventory_db` instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';
import { resetSchema } from './seed/resetSchema';
import { assertCurrentDatabase, describeTarget, resolveDbTarget } from './dbTarget.mjs';

dotenv.config({ quiet: true });

const target = resolveDbTarget();
const keepData = process.argv.includes('--keep-data');

const pool = new pg.Pool({ connectionString: target.connectionString, max: 1 });
try {
  const client = await pool.connect();
  try {
    // Pre-drop assertion: the environment says what was asked for, this query
    // says what the connection reached. Nothing destructive runs until they
    // agree, so a mis-pointed target exits 1 with the database untouched.
    const reached = await assertCurrentDatabase(client, target, { label: 'schema reset target' });
    console.log(`schema-reset: ${describeTarget(target)} — server reports ${reached.reached}`);

    const result = await resetSchema(client, {
      baselineSql: fs.readFileSync(path.resolve('scripts/schema.sql'), 'utf8'),
      migrationsDir: path.resolve('scripts/migrations'),
      wipe: !keepData,
    });
    console.log(
      `schema-reset: wiped ${keepData ? 'none (--keep-data)' : `${result.wipedTables.length} tables`}; ` +
        `baseline ${result.baselineSource || 'already recorded'}; ` +
        `applied ${result.applied.length ? result.applied.join(', ') : 'none'}; ` +
        `current ${result.currentVersion || 'none'}`
    );
  } finally {
    client.release();
  }
} catch (err) {
  console.error(
    'schema-reset: rolled back — the database still holds the rows, schema and ledger it had before this command.'
  );
  console.error((err as Error)?.message || err);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => undefined);
}
