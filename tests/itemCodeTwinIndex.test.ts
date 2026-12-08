/**
 * Migration 0083 — the database owns the padded item-code identity too.
 *
 * PROVES, against a throwaway database built from scripts/schema.sql:
 *   1. the functional unique index (`uq_products_item_code_twin`) refuses a
 *      direct INSERT and a direct UPDATE that would put `CON-1` beside
 *      `CON-000001` — no HTTP path involved — while legacy codes (`ADP-SC`,
 *      `SWT-008`, `INV-2024-001`) keep their own identity and stay editable;
 *   2. running 0083 over data that already holds such a twin aborts with the
 *      colliding codes in the message and builds no index (it never renames or
 *      deletes a catalogue row);
 *   3. running 0083 over clean data creates the index, reports the scan, and a
 *      second run is a no-op.
 *
 * The throwaway database is dropped afterwards; the application and test
 * databases are never touched.
 */
import { testDatabaseConnectionString, withDatabase } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const ROOT = path.resolve('.');
const SCHEMA_SQL = fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8');
const MIGRATION_SQL = fs.readFileSync(
  path.join(ROOT, 'scripts', 'migrations', '0083_item_code_twin_index.sql'),
  'utf8'
);
const BASE_URL = testDatabaseConnectionString();
const DB_NAME = 'inventory_item_code_twin_test';

function withDbName(baseUrl: string, dbName: string): string {
    return withDatabase(baseUrl, dbName);
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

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

describe('migration 0083: the padded item-code twin key', { skip: skipNoDb }, () => {
  let admin: pg.Client | null = null;
  let db: pg.Client | null = null;
  let seq = 0;

  before(async () => {
    admin = new pg.Client({ connectionString: withDbName(BASE_URL!, 'postgres'), connectionTimeoutMillis: 5000 });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(DB_NAME)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${quoteIdent(DB_NAME)}`);

    db = new pg.Client({ connectionString: withDbName(BASE_URL!, DB_NAME), connectionTimeoutMillis: 5000 });
    await db.connect();
    await db.query(SCHEMA_SQL);
  });

  after(async () => {
    if (db) await db.end().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(DB_NAME)} WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });

  const newId = () => `itc-twin-${++seq}`;

  async function insert(code: string): Promise<string> {
    const id = newId();
    await db!.query(
      `INSERT INTO products (id, sku, name, category, product_group)
       VALUES ($1, $2, $3, 'ITC Twin', 'Product Item')`,
      [id, code, `ITC ${code}`]
    );
    return id;
  }

  async function expectUniqueViolation(sql: string, params: unknown[]): Promise<any> {
    try {
      await db!.query(sql, params);
    } catch (err: any) {
      assert.equal(err.code, '23505', `expected a unique violation, got ${err.code}: ${err.message}`);
      assert.equal(
        err.constraint,
        'uq_products_item_code_twin',
        `expected the twin index to be the one that refused, got ${err.constraint}`
      );
      return err;
    }
    throw new Error('the database accepted a row it should have refused');
  }

  async function indexExists(): Promise<boolean> {
    const { rowCount } = await db!.query(
      "SELECT 1 FROM pg_class WHERE relname = 'uq_products_item_code_twin' AND relkind = 'i'"
    );
    return (rowCount ?? 0) > 0;
  }

  async function runMigration(): Promise<string[]> {
    const notices: string[] = [];
    const listener = (notice: any) => notices.push(String(notice?.message ?? ''));
    db!.on('notice', listener);
    try {
      await db!.query(MIGRATION_SQL);
    } finally {
      db!.removeListener('notice', listener);
    }
    return notices;
  }

  test('a direct INSERT and UPDATE cannot create a padded twin, and legacy codes keep their identity', async () => {
    assert.equal(await indexExists(), true, 'schema.sql must install the twin index');

    const paddedId = await insert('CON-000001');
    await expectUniqueViolation(
      `INSERT INTO products (id, sku, name, category, product_group) VALUES ($1, $2, $3, 'ITC Twin', 'Product Item')`,
      [newId(), 'CON-1', 'ITC CON-1']
    );
    await expectUniqueViolation(
      `INSERT INTO products (id, sku, name, category, product_group) VALUES ($1, $2, $3, 'ITC Twin', 'Product Item')`,
      [newId(), '  con-1  ', 'ITC spaced twin']
    );

    const unpaddedId = await insert('CON-77');
    await expectUniqueViolation(`UPDATE products SET sku = $2 WHERE id = $1`, [unpaddedId, 'CON-1']);
    // …and the refused update changed nothing.
    const { rows: kept } = await db!.query('SELECT sku FROM products WHERE id = $1', [unpaddedId]);
    assert.equal(kept[0].sku, 'CON-77');

    // Legacy codes are their own identity: a non-numeric tail is never padded,
    // and a tail that already carries six digits is already canonical.
    const legacy = ['ADP-SC', 'SWT-008', 'INV-2024-001', 'SVC/ROUTER'];
    for (const code of legacy) await insert(code);
    const { rows: renamed } = await db!.query(`UPDATE products SET sku = 'SWT-009' WHERE sku = 'SWT-008' RETURNING sku`);
    assert.equal(renamed[0].sku, 'SWT-009', 'a legacy code stays editable');
    // 'SWT-9' is the same code as 'SWT-009' — the same rule, applied to a legacy form.
    await expectUniqueViolation(
      `INSERT INTO products (id, sku, name, category, product_group) VALUES ($1, $2, $3, 'ITC Twin', 'Product Item')`,
      [newId(), 'SWT-9', 'ITC SWT-9']
    );

    await db!.query('DELETE FROM products WHERE category = $1', ['IPC Twin']);
    await db!.query("DELETE FROM products WHERE id = $1", [paddedId]);
    await db!.query("DELETE FROM products WHERE category = 'ITC Twin'");
  });

  test('the migration aborts, listing the codes, when the data already holds a twin', async () => {
    await db!.query('DROP INDEX IF EXISTS uq_products_item_code_twin');
    assert.equal(await indexExists(), false);

    await insert('CPE-000005');
    await insert('CPE-5');

    await assert.rejects(
      () => runMigration(),
      (err: any) => {
        const text = `${err.message}\n${err.hint ?? ''}`;
        assert.match(text, /CPE-000005/);
        assert.match(text, /CPE-5/);
        assert.match(text, /uq_products_item_code_twin/);
        return true;
      },
      'a pre-existing twin must stop the migration with the codes named'
    );
    assert.equal(await indexExists(), false, 'the aborted migration must not build an index');

    // Clean up one side by hand — the decision the migration refuses to make.
    await db!.query(`DELETE FROM products WHERE sku = 'CPE-5'`);
  });

  test('the migration builds the index over clean data and a second run is a no-op', async () => {
    const notices = await runMigration();
    assert.equal(await indexExists(), true);
    assert.ok(
      notices.some((n) => n.includes('0083 item-code twin key') && n.includes('0 collision')),
      `expected the scan notice, got ${notices.join(' | ')}`
    );

    const second = await runMigration();
    assert.equal(await indexExists(), true, 'IF NOT EXISTS keeps a re-run harmless');
    assert.ok(
      second.some((n) => n.includes('0083 item-code twin key')),
      `a re-run must still report its scan, got ${second.join(' | ')}`
    );

    // The exact-match UNIQUE(sku) would also refuse a byte-identical repeat, so
    // use the padded spelling: only the twin index can see it.
    await expectUniqueViolation(
      `INSERT INTO products (id, sku, name, category, product_group) VALUES ($1, $2, $3, 'ITC Twin', 'Product Item')`,
      [newId(), 'CPE-5', 'ITC CPE-5 again']
    );
  });
});
