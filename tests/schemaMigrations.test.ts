/**
 * Phase 0A: the schema migration runner must establish a baseline exactly once,
 * adopt an already-current database without re-running every DDL statement, and
 * apply numbered files in order. These tests own throwaway databases and never
 * touch the application database.
 *
 * The third case is the replay a schema-only install gets: CI applies
 * `scripts/schema.sql` with psql, seeds, and the booted server adopts the shape
 * and replays every migration the ledger has never seen. 0011 and 0019
 * re-declared `gl_accounts_posting_role_check` with the role lists that were
 * current when they were written, so that replay died with
 *
 *   check constraint "gl_accounts_posting_role_check" of relation "gl_accounts"
 *   is violated by some row        (SQLSTATE 23514)
 *
 * as soon as the chart held a `LOAN_PAYABLE` or `SALES_RETURNS` account — roles
 * later migrations added. Both files now install their historical lists
 * `NOT VALID`, and 0028 replaces the posting-role constraint with the full list,
 * validated. Every value seeded here is read from the constraints the baseline
 * itself installs, so a role or subledger type added to `schema.sql` later lands
 * in the seed and a narrowing migration fails here before it reaches an install.
 */
import { testDatabaseConnectionString, withDatabase } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';
import { BASELINE_VERSION, runSchemaMigrations } from '../server/src/boot/migrations';

dotenv.config();

const ROOT = path.resolve('.');
const SCHEMA_SQL = fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8');
const BASE_URL = testDatabaseConnectionString();
const TEST_DB = 'inventory_schema_migrations_test';
const ADOPT_DB = 'inventory_schema_migrations_adopt_test';
const REPLAY_DB = 'inventory_schema_migrations_replay_test';
const MIGRATIONS_DIR = path.join(ROOT, 'tests', `.tmp-migrations-${process.pid}`);
const REAL_MIGRATIONS_DIR = path.join(ROOT, 'scripts', 'migrations');

function withDbName(baseUrl: string, dbName: string): string {
    return withDatabase(baseUrl, dbName);
}

interface ConstraintShape {
  definition: string;
  validated: boolean;
}

async function readConstraint(
  client: pg.Client | pg.Pool,
  name: string
): Promise<ConstraintShape> {
  const result = await client.query(
    `SELECT pg_get_constraintdef(c.oid) AS definition, c.convalidated AS validated
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.conname = $1
        AND n.nspname = current_schema()`,
    [name]
  );
  assert.equal(result.rowCount, 1, `${name} must exist on the baseline schema`);
  return {
    definition: String(result.rows[0].definition),
    validated: Boolean(result.rows[0].validated),
  };
}

/** The quoted literals of a generated CHECK — its IN-list values. */
function allowedValues(definition: string): string[] {
  return [...definition.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

let admin: pg.Client | null = null;
let reachable = false;
if (BASE_URL) {
  const probe = new pg.Client({ connectionString: BASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !reachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

async function recreateDatabase(name: string): Promise<pg.Client> {
  assert.ok(admin);
  assert.ok(BASE_URL);
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [name]
  );
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  const client = new pg.Client({ connectionString: withDbName(BASE_URL, name) });
  await client.connect();
  return client;
}

describe('schema migration runner', { skip: skipNoDb }, () => {
  before(async () => {
    assert.ok(BASE_URL);
    admin = new pg.Client({ connectionString: withDbName(BASE_URL, 'postgres') });
    await admin.connect();
    fs.mkdirSync(MIGRATIONS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(MIGRATIONS_DIR, '0002_phase0a_probe.sql'),
      'CREATE TABLE phase0a_probe (id INTEGER PRIMARY KEY);\n'
    );
  });

  after(async () => {
    fs.rmSync(MIGRATIONS_DIR, { recursive: true, force: true });
    if (admin) {
      for (const name of [TEST_DB, ADOPT_DB, REPLAY_DB]) {
        await admin
          .query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [name]
          )
          .catch(() => undefined);
        await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => undefined);
      }
      await admin.end().catch(() => undefined);
    }
  });

  test('applies the baseline once and then each numbered migration exactly once', async () => {
    const client = await recreateDatabase(TEST_DB);
    try {
      const first = await runSchemaMigrations(client as any, {
        baselineSql: SCHEMA_SQL,
        migrationsDir: MIGRATIONS_DIR,
      });
      assert.equal(first.baselineSource, 'BASELINE');
      assert.deepEqual(first.applied, ['0002_phase0a_probe']);
      assert.equal(first.currentVersion, '0002_phase0a_probe');

      const probe = await client.query(`SELECT to_regclass('public.phase0a_probe') AS table_name`);
      assert.equal(probe.rows[0].table_name, 'phase0a_probe');

      const ledger = await client.query(
        'SELECT version, source FROM schema_migrations ORDER BY version'
      );
      assert.deepEqual(ledger.rows, [
        { version: BASELINE_VERSION, source: 'BASELINE' },
        { version: '0002_phase0a_probe', source: 'MIGRATION' },
      ]);

      const second = await runSchemaMigrations(client as any, {
        baselineSql: SCHEMA_SQL,
        migrationsDir: MIGRATIONS_DIR,
      });
      assert.equal(second.baselineSource, null);
      assert.deepEqual(second.applied, []);
      assert.equal(second.currentVersion, '0002_phase0a_probe');
    } finally {
      await client.end();
    }
  });

  test('adopts an existing current schema without applying the baseline DDL again', async () => {
    const client = await recreateDatabase(ADOPT_DB);
    try {
      await client.query(SCHEMA_SQL);
      const result = await runSchemaMigrations(client as any, {
        baselineSql: SCHEMA_SQL,
        migrationsDir: null,
      });

      assert.equal(result.baselineSource, 'ADOPTED');
      assert.deepEqual(result.applied, []);
      assert.equal(result.currentVersion, BASELINE_VERSION);

      const probe = await client.query(`SELECT to_regclass('public.phase0a_probe') AS table_name`);
      assert.equal(probe.rows[0].table_name, null, 'adoption must not run the numbered file');
      const row = await client.query(
        'SELECT source FROM schema_migrations WHERE version = $1',
        [BASELINE_VERSION]
      );
      assert.equal(row.rows[0].source, 'ADOPTED');
    } finally {
      await client.end();
    }
  });

  test('replays every numbered migration over a seeded schema.sql database without narrowing a CHECK', async () => {
    const client = await recreateDatabase(REPLAY_DB);
    try {
      await client.query(SCHEMA_SQL);

      const postingRoles = allowedValues(
        (await readConstraint(client, 'gl_accounts_posting_role_check')).definition
      );
      const subledgerTypes = allowedValues(
        (await readConstraint(client, 'gl_accounts_subledger_type_check')).definition
      ).filter((type) => type !== 'NONE');
      assert.equal(
        postingRoles.length,
        32,
        'scripts/schema.sql installs the 32 posting roles a fresh install starts from'
      );
      assert.ok(subledgerTypes.length > 0, 'the baseline must name its subledger types');

      await client.query(
        `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
         VALUES ('g-replay', 'REPLAY', 'Replay probe', 'ASSET', 'CURRENT_ASSET', 'DEBIT')`
      );
      await client.query(
        `INSERT INTO branches (id, code, name, location)
         VALUES ('b-replay', 'REPLAY', 'Replay probe', 'Kathmandu')`
      );

      // One account per posting role, the way a seeded chart holds them: 0011
      // and 0019 both re-declare the constraint every one of these rows must
      // satisfy. STOCK_LOSS is left out because 0081 is the migration that adds
      // it: a fresh install adopts the baseline empty and the chart is seeded
      // after the replay, so an account with that role cannot exist before it.
      // TSC_PAYABLE is left out for the same reason: 0085 adds it, and the 5290
      // chart account is seeded after the replay.
      // The role is inserted after the replay below, which is what proves 0081
      // widened the constraint rather than narrowed it.
      const rolesBeforeMigrations = postingRoles.filter(
        (role) =>
          role !== 'STOCK_LOSS' &&
          role !== 'TSC_PAYABLE' &&
          role !== 'PAYROLL_DEDUCTION_PAYABLE'
      );
      for (const [index, role] of rolesBeforeMigrations.entries()) {
        await client.query(
          `INSERT INTO gl_accounts
             (id, code, name, group_id, is_control, subledger_type, posting_role, normal_balance)
           VALUES ($1, $2, $3, 'g-replay', FALSE, 'NONE', $4, 'D')`,
          [`replay-role-${index}`, `R${index}`, `Replay role ${role}`, role]
        );
      }

      // A control account and a book per subledger type, plus one posted entry
      // each: the three other CHECKs 0019 re-declares. The date predates every
      // fiscal partition the migrations create, so the rows stay in the default
      // partition and cannot block a new one.
      await client.query(
        `INSERT INTO gl_journals_registry (id, journal_no, journal_date_ad)
         VALUES ('j-replay', 'REPLAY-1', DATE '2000-01-01')`
      );
      for (const [index, type] of subledgerTypes.entries()) {
        const accountId = `replay-control-${index}`;
        await client.query(
          `INSERT INTO gl_accounts
             (id, code, name, group_id, is_control, subledger_type, normal_balance)
           VALUES ($1, $2, $3, 'g-replay', TRUE, $4, 'D')`,
          [accountId, `C${index}`, `Replay control ${type}`, type]
        );
        await client.query(
          `INSERT INTO gl_subledgers (id, code, name, subledger_type, main_account_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [`book-${index}`, `B${index}`, `Replay book ${type}`, type, accountId]
        );
        const lineId = `line-${index}`;
        await client.query(
          `INSERT INTO gl_journal_line_registry (id, journal_id, line_no, journal_date_ad)
           VALUES ($1, 'j-replay', $2, DATE '2000-01-01')`,
          [lineId, index + 1]
        );
        await client.query(
          `INSERT INTO gl_subledger_entries
             (id, journal_id, journal_line_id, account_id, subledger_id, subledger_type,
              branch_id, entry_date_ad, entry_date_bs, debit, credit)
           VALUES ($1, 'j-replay', $2, $3, $4, $5, 'b-replay', DATE '2000-01-01', '2056-09-17', 1.00, 0)`,
          [`entry-${index}`, lineId, accountId, `book-${index}`, type]
        );
      }

      // A legacy pullout receipt row (TRANSFER_IN, no reference document) was
      // received on a later date than its PULLOUT dispatch. Migration 0118
      // must still match it and stamp the operation's dispatch cost.
      await client.query(
        `INSERT INTO products (id, sku, name, category, product_group)
         VALUES ('legacy-prod', 'LEGACY-SKU', 'Legacy Product', 'Equipment', 'Product Item')`
      );
      await client.query(
        `INSERT INTO stock_operations
           (id, reference_number, type, branch_id, destination_warehouse_id,
            date_ad, date_bs, status, reason, items)
         VALUES ('legacy-late-op', 'LEGACY-LATE-OP', 'PULLOUT', 'b-replay', 'b-replay',
                 DATE '2000-01-01', '2056-09-17', 'RECEIVED', 'Legacy late receipt fixture',
                 '[{"productId":"legacy-prod","quantity":1,"condition":"USABLE","unitCost":42}]'::jsonb)`
      );
      await client.query(
        `INSERT INTO transaction_logs
           (id, transaction_number, product_id, product_sku, product_name, branch_id,
            change_type, quantity_before, quantity_changed, quantity_after, unit_cost,
            reference_doc_id, timestamp_ad, timestamp_bs)
         VALUES ('txn-undefined-recv-legacy-prod', 'TXN-LEGACY-RCV', 'legacy-prod', '', 'Legacy Product',
                 'b-replay', 'TRANSFER_IN', 0, 1, 1, 0, NULL,
                 TIMESTAMPTZ '2000-01-06 00:00:00+00', '2056-09-22')`
      );

      const result = await runSchemaMigrations(client as any, {
        baselineSql: SCHEMA_SQL,
        migrationsDir: REAL_MIGRATIONS_DIR,
      });

      const versions = fs
        .readdirSync(REAL_MIGRATIONS_DIR)
        .filter((name) => /^\d{4}_[A-Za-z0-9_.-]+\.sql$/.test(name))
        .map((name) => name.replace(/\.sql$/, ''))
        .sort();
      assert.equal(result.baselineSource, 'ADOPTED', 'the seeded schema must be adopted, not rebuilt');
      assert.equal(result.applied.length, versions.length, 'every numbered file must replay');
      assert.equal(result.currentVersion, versions[versions.length - 1]);

      const finalCheck = await readConstraint(client, 'gl_accounts_posting_role_check');
      assert.equal(finalCheck.validated, true, '0028 must leave the posting-role CHECK validated');
      const finalRoles = allowedValues(finalCheck.definition);
      // A replay may WIDEN a CHECK — 0081 adds STOCK_LOSS, which the baseline
      // schema cannot carry because 0011/0019 re-declare their own list — but it
      // must never drop a role the baseline allowed, or a seeded account would
      // become invalid on upgrade.
      const dropped = postingRoles.filter((role) => !finalRoles.includes(role));
      assert.deepEqual(dropped, [], 'the replay must not narrow the posting roles the baseline allows');
      assert.ok(finalRoles.includes('STOCK_LOSS'), '0081 must add the stock-loss role on replay');
      assert.ok(finalRoles.includes('TSC_PAYABLE'), '0085 must add the TSC payable role on replay');
      assert.ok(
        finalRoles.includes('PAYROLL_DEDUCTION_PAYABLE'),
        '0088 must add the payroll deduction payable role on replay'
      );

      // The widened constraint accepts the account the boot seed writes on a
      // fresh install; before 0081 this insert is exactly what fails.
      await client.query(
        `INSERT INTO gl_accounts
           (id, code, name, group_id, is_control, subledger_type, posting_role, normal_balance)
         VALUES ('replay-role-7060', 'RSL', 'Replay stock loss', 'g-replay', FALSE, 'NONE', 'STOCK_LOSS', 'D')`
      );
      assert.ok(finalRoles.includes('LOAN_PAYABLE'), 'LOAN_PAYABLE must survive the replay');
      assert.ok(finalRoles.includes('SALES_RETURNS'), 'SALES_RETURNS must survive the replay');

      const backfilled = await client.query(
        `SELECT change_type, reference_doc_id AS "referenceDocId", unit_cost::numeric AS "unitCost"
           FROM transaction_logs WHERE id = 'txn-undefined-recv-legacy-prod'`
      );
      assert.equal(backfilled.rows[0]?.change_type, 'PULLOUT',
        'a legacy receipt received after the dispatch date becomes a PULLOUT row');
      assert.equal(backfilled.rows[0]?.referenceDocId, 'legacy-late-op',
        'the later receipt is linked to the matching PULLOUT operation');
      assert.equal(Number(backfilled.rows[0]?.unitCost), 42,
        'the backfilled receipt takes the dispatch cost from the operation');

      const seeded = await client.query(
        `SELECT count(*)::int AS accounts FROM gl_accounts WHERE id LIKE 'replay-%'`
      );
      assert.equal(
        seeded.rows[0].accounts,
        // TSC_PAYABLE is added by 0085 and its 5290 account is seeded after the
        // replay, exactly like STOCK_LOSS above.
        postingRoles.filter(
          (role) => role !== 'TSC_PAYABLE' && role !== 'PAYROLL_DEDUCTION_PAYABLE'
        ).length + subledgerTypes.length,
        'the replay must leave the seeded accounts in place'
      );
    } finally {
      await client.end();
    }
  });
});
