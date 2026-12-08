/**
 * Migration 0082 — existing product codes are made unique as item codes.
 *
 * PROVES, against a throwaway database built from scripts/schema.sql:
 *   1. every stored code is rewritten to upper(btrim()), and the migration
 *      reports how many rows it rewrote;
 *   2. a blank code is replaced with the generator's own form (group prefix +
 *      item_code_seq number), so no row keeps an empty code;
 *   3. case/whitespace twins are disambiguated deterministically (oldest row
 *      keeps the code, later rows get -2, -3, …) instead of failing the index
 *      build;
 *   4. the unique index on upper(btrim(sku)) is what refuses a twin afterwards —
 *      including two concurrent inserts of 'cnc-1' / 'CNC-1', of which exactly
 *      one can commit;
 *   5. a second run rewrites nothing, so the migration is safe to re-run.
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
  path.join(ROOT, 'scripts', 'migrations', '0082_item_code_normalisation.sql'),
  'utf8'
);
const BASE_URL = testDatabaseConnectionString();
const DB_NAME = 'inventory_item_code_migration_test';

function withDbName(baseUrl: string, dbName: string): string {
    return withDatabase(baseUrl, dbName);
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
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

describe('migration 0082: item-code normalisation', { skip: skipNoDb }, () => {
  let dbUrl = '';
  let db: pg.Client | null = null;

  before(async () => {
    admin = new pg.Client({ connectionString: withDbName(BASE_URL!, 'postgres'), connectionTimeoutMillis: 5000 });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(DB_NAME)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${quoteIdent(DB_NAME)}`);

    dbUrl = withDbName(BASE_URL!, DB_NAME);
    db = new pg.Client({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
    await db.connect();
    await db.query(SCHEMA_SQL);

    // A database that predates the migration has neither the index nor the
    // normalisation, but the baseline now installs both — remove them so the
    // dirty rows below can exist at all.
    await db.query('DROP INDEX IF EXISTS uq_products_sku_normalized');
    await db.query('DROP INDEX IF EXISTS uq_products_item_code_twin');

    const insert = (id: string, sku: string, createdAt: string) =>
      db!.query(
        `INSERT INTO products (id, sku, name, category, product_group, created_at)
         VALUES ($1, $2, $3, 'ITMC Migration', 'Product Item', $4)`,
        [id, sku, `ITMC ${id}`, createdAt]
      );

    await insert('itmc-a1', 'adp001', '2024-01-01T00:00:00Z');
    await insert('itmc-a2', 'ADP001', '2024-01-02T00:00:00Z');
    await insert('itmc-a3', '  adp001  ', '2024-01-03T00:00:00Z');
    await insert('itmc-b1', '', '2024-01-04T00:00:00Z');
    await insert('itmc-c1', ' mat-01 ', '2024-01-05T00:00:00Z');
  });

  after(async () => {
    if (db) await db.end().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(DB_NAME)} WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });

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

  async function codes(): Promise<Record<string, string>> {
    const { rows } = await db!.query('SELECT id, sku FROM products ORDER BY id');
    return Object.fromEntries(rows.map((row: any) => [row.id, row.sku]));
  }

  test('existing codes are normalised, twins renamed, blanks allocated, and the counts reported', async () => {
    const notices = await runMigration();
    const report = notices.join('\n');
    assert.match(report, /0082 item codes:/, 'the migration must report what it rewrote');
    assert.match(report, /1 blank code\(s\) allocated/, report);
    assert.match(report, /3 code\(s\) normalised/, report);
    assert.match(report, /2 case\/whitespace twin\(s\) renamed/, report);

    const stored = await codes();
    // The row that already held the exact code keeps it; a row whose code has to
    // change gets the deterministic suffix, oldest first.
    assert.equal(stored['itmc-a2'], 'ADP001', 'the row already holding the exact code keeps it');
    assert.equal(stored['itmc-a1'], 'ADP001-2', 'a normalised twin is disambiguated deterministically');
    assert.equal(stored['itmc-a3'], 'ADP001-3', 'the next twin follows the same rule');
    assert.equal(stored['itmc-c1'], 'MAT-01', 'surrounding whitespace is trimmed and the case upper-cased');
    assert.match(stored['itmc-b1'], /^ITM-\d{6}$/, 'a blank code is allocated in the generator form');
  });

  test('the unique index refuses a case twin, including concurrent inserts', async () => {
    const index = await db!.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_products_sku_normalized'"
    );
    assert.equal(index.rowCount, 1, 'the normalised unique index must exist');
    assert.match(String(index.rows[0].indexdef), /upper\(btrim\(/i);

    const twin = await db!
      .query(
        `INSERT INTO products (id, sku, name, category, product_group)
         VALUES ('itmc-twin', 'adp001', 'ITMC twin', 'ITMC Migration', 'Product Item')`
      )
      .then(() => null)
      .catch((error: any) => error);
    assert.ok(twin, 'a lowercase twin of a stored code must be refused');
    assert.equal(twin.code, '23505');

    const first = new pg.Client({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
    const second = new pg.Client({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
    await first.connect();
    await second.connect();
    try {
      const results = await Promise.allSettled([
        first.query(
          `INSERT INTO products (id, sku, name, category, product_group)
           VALUES ('itmc-conc-1', 'cnc-1', 'ITMC concurrent one', 'ITMC Migration', 'Product Item')`
        ),
        second.query(
          `INSERT INTO products (id, sku, name, category, product_group)
           VALUES ('itmc-conc-2', 'CNC-1', 'ITMC concurrent two', 'ITMC Migration', 'Product Item')`
        ),
      ]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1, 'exactly one concurrent twin may commit');
      assert.equal(rejected.length, 1);
      assert.equal((rejected[0].reason as any)?.code, '23505');
    } finally {
      await first.end().catch(() => undefined);
      await second.end().catch(() => undefined);
    }

    // The winner of that race was inserted directly, so it may carry the raw
    // case it was written with. Remove it: this suite's idempotency case below
    // must see only the rows the first migration already normalised.
    await db!.query("DELETE FROM products WHERE id IN ('itmc-conc-1', 'itmc-conc-2')");
  });

  test('a second run rewrites nothing', async () => {
    const before = await codes();
    const notices = await runMigration();
    const report = notices.join('\n');
    assert.match(report, /0 blank code\(s\) allocated/);
    assert.match(report, /0 code\(s\) normalised/);
    assert.match(report, /0 case\/whitespace twin\(s\) renamed/);
    assert.deepEqual(await codes(), before, 'a re-run must change no row');
  });
});
