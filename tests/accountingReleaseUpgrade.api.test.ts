/**
 * Release upgrade rehearsal — PR #97 migrations 0107–0110.
 *
 * The starting database is built from the schema and migrations at the commit
 * immediately before PR #97 (`dd61f23`, migrations stop at 0106), then filled
 * with the data the new migrations touch:
 *   - post-0108 cheque rows exist only after upgrade (the column is new), so
 *     the fixture seeds cheques by source name and invoice links for 0110;
 *   - opening-balance slots tied to a journal of one fiscal year;
 *   - an orphan opening slot (registry row, no journal) that 0108 deletes;
 *   - purchase invoices that gain status POSTED from 0109;
 *   - a closed fiscal year that gains snapshot_row_count from 0107.
 *
 * The current migration runner then upgrades the copy. Assertions cover applied
 * versions, row cleanup, the new schema shape, schema parity with a fresh
 * install, and a replay that applies nothing. The upgrade duration is printed
 * for the rollout note, not asserted.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';
import { runSchemaMigrations } from '../server/src/boot/migrations';

dotenv.config();

/** The main commit immediately before PR #97; its migrations stop at 0106. */
const PRIOR_RELEASE_COMMIT = 'f0aaeb4';
const UPGRADED_DB = 'inventory_accounting_upgrade_test';
const FRESH_DB = 'inventory_accounting_upgrade_fresh_test';

let dbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({ connectionString: testDatabaseConnectionString() ?? undefined, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    dbReachable = true;
  } catch {
    dbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const schemaSql = fs.readFileSync(path.join(process.cwd(), 'scripts', 'schema.sql'), 'utf8');
const migrationsDir = path.join(process.cwd(), 'scripts', 'migrations');

function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

async function schemaSignature(pool: pg.Pool): Promise<Record<string, string[]>> {
  const tables = (
    await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`
    )
  ).rows.map((row) => row.table_name);
  const columns = (
    await pool.query(
      `SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable
         FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1`
    )
  ).rows.map((row) => Object.values(row)[0] as string);
  const constraints = (
    await pool.query(
      `SELECT c.relname || '.' || con.conname || ':' || con.contype::text
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
        WHERE c.relnamespace = 'public'::regnamespace
        ORDER BY 1`
    )
  ).rows.map((row) => Object.values(row)[0] as string);
  const indexes = (
    await pool.query(`SELECT indexname || ':' || indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1`)
  ).rows.map((row) => Object.values(row)[0] as string);
  const triggers = (
    await pool.query(
      `SELECT c.relname || '.' || t.tgname
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
        ORDER BY 1`
    )
  ).rows.map((row) => Object.values(row)[0] as string);
  const provisionedChild = /_\d{6}(?:[._:]|$)/;
  const schemaOnly = (entries: string[]) => entries.filter((entry) => !provisionedChild.test(entry));
  return {
    tables: schemaOnly(tables),
    columns: schemaOnly(columns),
    constraints: schemaOnly(constraints),
    indexes: schemaOnly(indexes),
    triggers: schemaOnly(triggers),
  };
}

describe('PR #97 release upgrade rehearsal (0107–0110)', { skip: skipNoDb }, () => {
  let upgraded: ThrowawayDatabase | null = null;
  let fresh: ThrowawayDatabase | null = null;
  let priorMigrationsDir = '';

  before(async () => {
    const base = testDatabaseConnectionString()!;
    upgraded = await createThrowawayDatabase(base, UPGRADED_DB);
    fresh = await createThrowawayDatabase(base, FRESH_DB);
  });

  after(async () => {
    if (priorMigrationsDir) fs.rmSync(priorMigrationsDir, { recursive: true, force: true });
    if (upgraded) await dropThrowawayDatabase(upgraded.adminPool, UPGRADED_DB);
    if (fresh) await dropThrowawayDatabase(fresh.adminPool, FRESH_DB);
  });

  test('upgrades a populated prior-release copy to the fresh-install end state', async () => {
    const priorSchema = git(['show', `${PRIOR_RELEASE_COMMIT}:scripts/schema.sql`]);
    assert.ok(priorSchema.length > 100_000, 'the prior schema must come from git history');

    priorMigrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-migrations-'));
    const priorMigrationNames = git(['ls-tree', '--name-only', `${PRIOR_RELEASE_COMMIT}:scripts/migrations`])
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter((name) => /^\d{4}_[A-Za-z0-9_.-]+\.sql$/.test(name))
      .sort();
    assert.ok(
      priorMigrationNames.includes('0106_drop_redundant_subledger_index.sql'),
      'the prior release fixture must include its last migration'
    );
    assert.ok(
      !priorMigrationNames.some((name) => name.startsWith('0107_')),
      'the prior release must not already carry PR #97 migrations'
    );
    for (const name of priorMigrationNames) {
      fs.writeFileSync(
        path.join(priorMigrationsDir, name),
        git(['show', `${PRIOR_RELEASE_COMMIT}:scripts/migrations/${name}`])
      );
    }

    await upgraded!.pool.query('DROP SCHEMA public CASCADE');
    await upgraded!.pool.query('CREATE SCHEMA public');
    await upgraded!.pool.query(priorSchema);

    const client = await upgraded!.pool.connect();
    let installApplied: string[] = [];
    let upgradeApplied: string[] = [];
    try {
      const install = await runSchemaMigrations(client as any, {
        baselineSql: priorSchema,
        migrationsDir: priorMigrationsDir,
      });
      installApplied = install.applied;
      assert.ok(installApplied.includes('0106_drop_redundant_subledger_index'));
      assert.ok(!installApplied.some((version) => version >= '0107_'), 'the prior install stops before PR #97');

      await client.query(`
        INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
        VALUES ('BR-UPG', 'UPG', 'Upgrade Branch', 'Kathmandu', TRUE, TRUE, TRUE, FALSE);

        INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
        VALUES ('fy-upg-old', '2082-83', '2025-07-17', '2026-07-16', '2082-04-01', '2083-03-31', FALSE, TRUE),
               ('fy-upg-new', '2083-84', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE);

        INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
        VALUES ('period-upg', 'fy-upg-new', '2026-10', '2026-10-01', '2083-06-15 BS', '2026-10-31', '2083-07-14 BS', 'OPEN');

        INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
        VALUES ('grp-upg-asset', '1900', 'Upgrade Assets', 'ASSET', 'CURRENT_ASSET', 'DEBIT');

        INSERT INTO gl_accounts (id, code, name, group_id)
        VALUES ('gla-upg-cash', '1990', 'Upgrade Cash', 'grp-upg-asset');

        INSERT INTO fiscal_year_balances (fiscal_year_id, branch_id, account_id, account_code, account_name, account_type)
        VALUES ('fy-upg-old', 'BR-UPG', 'gla-upg-cash', '1990', 'Upgrade Cash', 'ASSET');

        INSERT INTO gl_journals_registry (id, journal_no, journal_date_ad)
        VALUES ('jreg-upg-orphan', 'UPG-OPEN-ORPHAN', '2026-10-01');

        INSERT INTO gl_journals (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id, source_type, source_id, memo, status, posted_by)
        VALUES ('j-upg-keep', 'UPG-OPEN-1', '2026-10-01', '2083-06-15 BS', 'fy-upg-new', 'period-upg', 'BR-UPG',
                'OPENING_BALANCE', 'gl-opening:fy-upg-new', 'Upgrade opening journal', 'POSTED', 'upgrade-test');

        INSERT INTO gl_opening_balance_slots (branch_id, source_key, journal_id)
        VALUES ('BR-UPG', 'gl', 'j-upg-keep'),
               ('BR-UPG', 'customer', 'jreg-upg-orphan');

        INSERT INTO purchase_invoices (id, invoice_number, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, grand_total)
        VALUES ('pi-upg-1', 'UPG-BILL-1', 'Upgrade Supplier', 'BR-UPG', '2026-10-10', '2083-06-24', 1130);

        INSERT INTO suppliers (id, supplier_code, name, status)
        VALUES ('sup-upg-1', 'UPG-SUP-1', 'Upgrade Supplier', 'ACTIVE');

        INSERT INTO purchase_invoices (id, invoice_number, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, grand_total)
        SELECT 'pi-bulk-' || g, 'BULK-BILL-' || g, 'Bulk Supplier', 'BR-UPG', ('2026-10-' || LPAD(((g % 28) + 1)::text, 2, '0'))::date, '2083-06-24', 100
          FROM generate_series(1, 2000) g;

        INSERT INTO cheque_instruments (id, branch_id, cheque_no, cheque_date_ad, cheque_date_bs, direction, party, amount, status)
        SELECT 'bulk-chq-' || g, 'BR-UPG', 'BULK-CN-' || g, '2026-10-10', '2083-06-24', 'RECEIVED', 'Bulk Party', 100, 'UNCLEARED'
          FROM generate_series(1, 2000) g;
      `);

      const started = process.hrtime.bigint();
      const upgrade = await runSchemaMigrations(client as any, {
        baselineSql: schemaSql,
        migrationsDir,
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      upgradeApplied = upgrade.applied;
      console.log(`[upgrade-rehearsal] migrations 0107–0110 applied in ${elapsedMs.toFixed(1)} ms`);
    } finally {
      client.release();
    }

    for (const expected of [
      '0107_read_model_coverage',
      '0108_accounting_audit_remediation',
      '0109_purchase_invoice_status',
      '0110_cheque_party_backfill',
    ]) {
      assert.ok(
        upgradeApplied.some((version) => version.startsWith(expected)),
        `the upgrade must apply ${expected}: ${upgradeApplied.join(', ')}`
      );
    }

    const fy = (await upgraded!.pool.query(
      `SELECT snapshot_row_count AS "snapshotRowCount" FROM fiscal_years WHERE id = 'fy-upg-old'`
    )).rows[0];
    assert.equal(fy.snapshotRowCount, 1, '0107 backfills the closed-year snapshot row count');

    const slots = (await upgraded!.pool.query(
      `SELECT source_key AS "sourceKey", fiscal_year_id AS "fiscalYearId"
         FROM gl_opening_balance_slots WHERE branch_id = 'BR-UPG' ORDER BY source_key`
    )).rows;
    assert.deepEqual(
      slots,
      [{ sourceKey: 'gl', fiscalYearId: 'fy-upg-new' }],
      '0108 attaches the slot to its journal fiscal year and deletes the orphan slot'
    );
    const pk = (await upgraded!.pool.query(
      `SELECT array_agg(a.attname ORDER BY array_position(i.indkey, a.attnum)) AS cols
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'gl_opening_balance_slots'::regclass AND i.indisprimary`
    )).rows[0];
    assert.equal(pk.cols, '{branch_id,source_key,fiscal_year_id}');

    const bill = (await upgraded!.pool.query(
      `SELECT status FROM purchase_invoices WHERE id = 'pi-upg-1'`
    )).rows[0];
    assert.equal(bill.status, 'POSTED', '0109 gives existing purchase invoices status POSTED');

    const chequeCol = (await upgraded!.pool.query(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'cheque_instruments' AND column_name = 'party_id'`
    )).rows;
    assert.equal(chequeCol.length, 1, '0108 adds cheque_instruments.party_id');

    const freshClient = await fresh!.pool.connect();
    try {
      const freshInstall = await runSchemaMigrations(freshClient as any, {
        baselineSql: schemaSql,
        migrationsDir,
      });
    } finally {
      freshClient.release();
    }
    const upgradedSig = await schemaSignature(upgraded!.pool);
    const freshSig = await schemaSignature(fresh!.pool);
    const diff: Record<string, { onlyUpgraded: string[]; onlyFresh: string[] }> = {};
    for (const key of Object.keys(freshSig) as (keyof typeof freshSig)[]) {
      const upgradedSet = new Set(upgradedSig[key]);
      const freshSet = new Set(freshSig[key]);
      const onlyUpgraded = upgradedSig[key].filter((entry) => !freshSet.has(entry));
      const onlyFresh = freshSig[key].filter((entry) => !upgradedSet.has(entry));
      if (onlyUpgraded.length || onlyFresh.length) diff[key] = { onlyUpgraded, onlyFresh };
    }
    assert.deepEqual(diff, {}, 'the upgraded schema must match a fresh install');

    const replayClient = await upgraded!.pool.connect();
    try {
      const replay = await runSchemaMigrations(replayClient as any, {
        baselineSql: schemaSql,
        migrationsDir,
      });
      assert.deepEqual(replay.applied, [], 'a replay after the upgrade must apply nothing');
    } finally {
      replayClient.release();
    }
  });
});
