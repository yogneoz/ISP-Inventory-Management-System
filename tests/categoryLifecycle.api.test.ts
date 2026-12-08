/**
 * Category lifecycle — live HTTP against real PostgreSQL.
 *
 * Categories are the one master table whose link to a product is a plain
 * string, so every lifecycle rule has to be enforced by the controller. These
 * tests drive the real routes because the three failures they guard against are
 * invisible in a code reading:
 *
 *   1. DUPLICATES — categories.name and categories.code are UNIQUE. Before this
 *      change a duplicate surfaced as a 23505 ("Database error"), and a create
 *      whose name matched an existing category silently replaced that row.
 *      Both are now a 400 that names the offending field.
 *   2. RENAME — products.category is not a foreign key, so a rename that only
 *      touched the categories table left every product on the old label: the
 *      category screen dropped to "0 Products" and the Dashboard's
 *      special-tracked tabs lost their rows.
 *   3. DELETE — deleting an in-use category used to succeed and orphan those
 *      product labels. It is now a 409, like the product-group rule.
 *
 * It also pins the product-save guards that share this surface: an unknown
 * category is refused (no more auto-created master rows from a CSV typo) and a
 * duplicate SKU is a field-level 400, not a 500.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setCategories, setUomList } from '../server/src/state/runtimeState';
import { ensureReferenceData } from './fixtures/referenceData';
import { purgeAuditLogs } from './support/purgeAuditLogs';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 2, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const ALPHA = { id: 'catlife-alpha', name: 'CATLIFE Alpha', code: 'CATLIFE-A' };
const UOM = { id: 'catlife-uom', name: 'CATLIFE Pieces', symbol: 'CATLIFE-PCS' };
const BETA = { id: 'catlife-beta', name: 'CATLIFE Beta', code: 'CATLIFE-B' };
const RENAMED = 'CATLIFE Alpha Prime';
const PRODUCT_SKU = 'CATLIFE-P1';
const GHOST_SKU = 'CATLIFE-GHOST';

const SUPER = {
  id: 'catlife-super',
  email: 'catlife-super@example.com',
  name: 'CATLIFE Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const token = issueAuthToken(SUPER as any);

describe('category lifecycle (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;

  before(async () => {
    await ensureReferenceData(pool!);
    await pool!.query(
      "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'CATLIFE-%')"
    );
    await pool!.query("DELETE FROM products WHERE sku LIKE 'CATLIFE-%'");
    await pool!.query("DELETE FROM categories WHERE id = ANY($1) OR code LIKE 'CATLIFE%'", [
      [ALPHA.id, BETA.id],
    ]);
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%CATLIFE%'");

    for (const category of [ALPHA, BETA]) {
      await pool!.query(
        'INSERT INTO categories (id, name, code, description, is_special_tracked) VALUES ($1, $2, $3, $4, FALSE)',
        [category.id, category.name, category.code, 'catlife fixture']
      );
    }
    setCategories(
      [ALPHA, BETA].map((c) => ({ ...c, description: 'catlife fixture', isSpecialTracked: false })) as any
    );

    // The unit resolver reads the runtime UoM cache, which a bare
    // registerAllRoutes() does not populate. This suite owns its own symbol: a
    // shared "Pcs" row would race another suite when test files run in
    // parallel, and a schema-only CI database has no uom rows at all.
    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query(
      "INSERT INTO uom (id, name, symbol, type, is_base_unit) VALUES ($1, $2, $3, 'Count', TRUE)",
      [UOM.id, UOM.name, UOM.symbol]
    );
    setUomList([{ ...UOM, type: 'Count', isBaseUnit: true }] as any);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });
  });

  after(async () => {
    if (close) await close();
    setCategories([]);
    if (pool) {
      await pool.query(
        "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'CATLIFE-%')"
      );
      await pool.query("DELETE FROM products WHERE sku LIKE 'CATLIFE-%'");
      await pool.query("DELETE FROM categories WHERE id = ANY($1) OR code LIKE 'CATLIFE%'", [
        [ALPHA.id, BETA.id],
      ]);
      await pool.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
      await purgeAuditLogs(pool, "DELETE FROM audit_logs WHERE details LIKE '%CATLIFE%'");
      await pool.end();
    }
  });

  async function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* a non-JSON body is itself a finding */
    }
    return { status: res.status, json };
  }

  const productBody = (sku: string, category: string) => ({
    name: 'CATLIFE Product ' + sku,
    sku,
    category,
    unit: UOM.symbol,
    productGroup: 'Product Item',
    costPrice: 100,
    sellingPrice: 150,
    taxRate: 13,
    minReorderLevel: 2,
  });

  async function storedProduct(sku: string) {
    const { rows } = await pool!.query('SELECT id, sku, category FROM products WHERE sku = $1', [sku]);
    return rows[0];
  }

  test('a duplicate category name is a 400 naming the name field', async () => {
    const res = await request('POST', '/api/categories', { name: ALPHA.name, code: 'CATLIFE-X' });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.field, 'name');
    assert.match(res.json.message, /already exists/);

    const { rows } = await pool!.query('SELECT count(*)::int AS n FROM categories WHERE code = $1', ['CATLIFE-X']);
    assert.equal(rows[0].n, 0, 'a refused duplicate must not create anything');
  });

  test('a duplicate category code is a 400 naming the code field', async () => {
    const res = await request('POST', '/api/categories', { name: 'CATLIFE Gamma', code: BETA.code });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.field, 'code');
    assert.match(res.json.message, /already used/);

    const { rows } = await pool!.query('SELECT count(*)::int AS n FROM categories WHERE name = $1', [
      'CATLIFE Gamma',
    ]);
    assert.equal(rows[0].n, 0);
  });

  test('a product save referencing an unknown category is refused, not invented', async () => {
    const res = await request('POST', '/api/products', productBody(GHOST_SKU, 'CATLIFE Ghost'));
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.field, 'category');
    assert.match(res.json.message, /not a category/);

    assert.equal(await storedProduct(GHOST_SKU), undefined, 'the rejected save must not create a product');
    const { rows } = await pool!.query('SELECT count(*)::int AS n FROM categories WHERE name = $1', [
      'CATLIFE Ghost',
    ]);
    assert.equal(rows[0].n, 0, 'a typo must never become master data');
  });

  test('creating a product in an existing category succeeds', async () => {
    const res = await request('POST', '/api/products', productBody(PRODUCT_SKU, ALPHA.name));
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.category, ALPHA.name);
  });

  test('a duplicate SKU is a 400 naming the sku field, not a Database error', async () => {
    const res = await request('POST', '/api/products', productBody(PRODUCT_SKU, ALPHA.name));
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.field, 'sku');
    assert.match(res.json.message, /already exists/);
  });

  test('renaming a category moves every linked product to the new name', async () => {
    const res = await request('PUT', '/api/categories/' + ALPHA.id, { name: RENAMED });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.name, RENAMED);
    assert.equal(res.json.code, ALPHA.code, 'a rename keeps the code');

    const stored = await storedProduct(PRODUCT_SKU);
    assert.equal(stored.category, RENAMED, 'the string on the product has to follow the rename');

    // The list endpoint is what the edit modal and the product filters read.
    const listed = await request('GET', '/api/products');
    const row = listed.json.find((p: any) => p.sku === PRODUCT_SKU);
    assert.equal(row.category, RENAMED);

    const categories = await request('GET', '/api/categories');
    assert.ok(
      categories.json.some((c: any) => c.name === RENAMED),
      'the category list must show the new name'
    );
  });

  test('a rename that collides with another category is a 400 naming the name field', async () => {
    const res = await request('PUT', '/api/categories/' + ALPHA.id, { name: BETA.name });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.field, 'name');
    assert.equal((await storedProduct(PRODUCT_SKU)).category, RENAMED, 'nothing moves on a refused rename');
  });

  test('deleting an in-use category is refused with 409 and the product count', async () => {
    const res = await request('DELETE', '/api/categories/' + ALPHA.id);
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.match(res.json.message, /used by 1 product/);
    assert.match(res.json.message, /another category/);

    const { rows } = await pool!.query('SELECT count(*)::int AS n FROM categories WHERE id = $1', [ALPHA.id]);
    assert.equal(rows[0].n, 1, 'the category must still exist after a refused delete');
  });

  test('deleting an unused category succeeds', async () => {
    const res = await request('DELETE', '/api/categories/' + BETA.id);
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const { rows } = await pool!.query('SELECT count(*)::int AS n FROM categories WHERE id = $1', [BETA.id]);
    assert.equal(rows[0].n, 0);
  });
});
