/**
 * Product depreciation + reorder level — live HTTP against real PostgreSQL.
 *
 * The SKU form collected four depreciation fields and one reorder level, and
 * the save path silently rewrote both:
 *
 *   1. DEPRECIATION — `masterdata.repo` never selected or wrote
 *      depreciation_method / depreciation_rate / useful_life_years, and the
 *      products table had no salvage column at all. The operator typed 22.5%
 *      over 7 years with 25% salvage, and the next open of the edit modal showed
 *      15/5/10 because the fields it read back were the hard-coded defaults.
 *   2. REORDER 0 — `Number(value) || 5` turned an explicit 0 (what a fixed
 *      asset is configured with) into 5, so an asset that must never alert
 *      started appearing in low-stock lists.
 *
 * These tests use the real routes and read the stored columns back, because a
 * round trip that only looks right in the response body would pass while the
 * database kept something else.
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

const UOM = { id: 'catdep-uom', name: 'CATDEP Pieces', symbol: 'CATDEP-PCS' };
const CATEGORY = 'CATDEP Asset';
const CATEGORY_ID = 'catdep-cat';
const ASSET_SKU = 'CATDEP-001';
const DEFAULT_SKU = 'CATDEP-DEF';

const SUPER = {
  id: 'catdep-super',
  email: 'catdep-super@example.com',
  name: 'CATDEP Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const token = issueAuthToken(SUPER as any);

describe('product depreciation and reorder level (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  let assetId = '';

  before(async () => {
    await ensureReferenceData(pool!);
    await pool!.query(
      "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'CATDEP-%')"
    );
    await pool!.query("DELETE FROM products WHERE sku LIKE 'CATDEP-%'");
    await pool!.query("DELETE FROM categories WHERE id = $1 OR code LIKE 'CATDEP%'", [CATEGORY_ID]);
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%CATDEP%'");

    await pool!.query(
      'INSERT INTO categories (id, name, code, description, is_special_tracked) VALUES ($1, $2, $3, $4, FALSE)',
      [CATEGORY_ID, CATEGORY, 'CATDEP', 'catdep fixture']
    );
    setCategories([
      { id: CATEGORY_ID, name: CATEGORY, code: 'CATDEP', description: 'catdep fixture', isSpecialTracked: false },
    ] as any);

    // Same reason as the category suite: the unit resolver reads the runtime
    // UoM cache, so seed a unit this suite owns (unique symbol, so parallel
    // test files can never collide on a shared master row).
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
        "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'CATDEP-%')"
      );
      await pool.query("DELETE FROM products WHERE sku LIKE 'CATDEP-%'");
      await pool.query("DELETE FROM categories WHERE id = $1 OR code LIKE 'CATDEP%'", [CATEGORY_ID]);
      await pool.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
      await purgeAuditLogs(pool, "DELETE FROM audit_logs WHERE details LIKE '%CATDEP%'");
      await pool.end();
    }
  });

  async function request(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) {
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

  const assetBody = (sku: string) => ({
    name: 'CATDEP Fixed Asset ' + sku,
    sku,
    category: CATEGORY,
    unit: UOM.symbol,
    productGroup: 'Fixed Asset',
    costPrice: 5000,
    sellingPrice: 0,
    taxRate: 13,
    minReorderLevel: 0,
    requiresSerialTracking: true,
    trackingType: 'SERIAL_MAC_PON',
    depreciationMethod: 'DECLINING_BALANCE',
    depreciationRate: 22.5,
    usefulLifeYears: 7,
    salvageValuePercent: 25,
  });

  async function stored(sku: string) {
    const { rows } = await pool!.query(
      `SELECT id, name, product_group AS "productGroup",
              depreciation_method AS "depreciationMethod",
              depreciation_rate AS "depreciationRate",
              useful_life_years AS "usefulLifeYears",
              salvage_value_percent AS "salvageValuePercent",
              min_reorder_level AS "minReorderLevel"
         FROM products WHERE sku = $1`,
      [sku]
    );
    return rows[0];
  }

  test('a fixed asset stores every depreciation value the form collects', async () => {
    const res = await request('POST', '/api/products', assetBody(ASSET_SKU));
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assetId = res.json.id;

    const row = await stored(ASSET_SKU);
    assert.equal(row.depreciationMethod, 'DECLINING_BALANCE');
    assert.equal(Number(row.depreciationRate), 22.5);
    assert.equal(Number(row.usefulLifeYears), 7);
    assert.equal(Number(row.salvageValuePercent), 25);
    assert.equal(Number(row.minReorderLevel), 0, 'an explicit 0 must not become 5');
  });

  test('the catalog read the edit modal uses returns those exact values', async () => {
    const listed = await request('GET', '/api/products');
    const row = listed.json.find((p: any) => p.sku === ASSET_SKU);
    assert.ok(row, 'the product must be listed');
    assert.equal(row.depreciationMethod, 'DECLINING_BALANCE');
    assert.equal(Number(row.depreciationRate), 22.5);
    assert.equal(Number(row.usefulLifeYears), 7);
    assert.equal(Number(row.salvageValuePercent), 25);
    assert.equal(Number(row.minReorderLevel), 0);
  });

  test('the reorder level written to the per-branch stock rows is 0, never 5', async () => {
    const { rows } = await pool!.query(
      'SELECT min_reorder_level AS "minReorderLevel" FROM inventory_stock WHERE product_id = $1',
      [assetId]
    );
    // One row per branch when this database has a branch master; every row it
    // does have must carry the 0, because that is the number low-stock alerts use.
    for (const row of rows) {
      assert.equal(Number(row.minReorderLevel), 0);
    }
  });

  test('an edit that omits depreciation keeps the stored values', async () => {
    const res = await request('PUT', '/api/products/' + assetId, { name: 'CATDEP Fixed Asset Renamed' });
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const row = await stored(ASSET_SKU);
    assert.equal(row.name, 'CATDEP Fixed Asset Renamed');
    assert.equal(row.depreciationMethod, 'DECLINING_BALANCE');
    assert.equal(Number(row.depreciationRate), 22.5);
    assert.equal(Number(row.usefulLifeYears), 7);
    assert.equal(Number(row.salvageValuePercent), 25);
  });

  test('changing one depreciation field keeps the other three', async () => {
    const res = await request('PUT', '/api/products/' + assetId, { depreciationRate: 30 });
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const row = await stored(ASSET_SKU);
    assert.equal(Number(row.depreciationRate), 30);
    assert.equal(row.depreciationMethod, 'DECLINING_BALANCE');
    assert.equal(Number(row.usefulLifeYears), 7);
    assert.equal(Number(row.salvageValuePercent), 25);
  });

  test('an explicit zero reorder level survives an edit', async () => {
    const res = await request('PUT', '/api/products/' + assetId, { minReorderLevel: 0 });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(Number((await stored(ASSET_SKU)).minReorderLevel), 0);
  });

  test('an out-of-range depreciation value is a 400 naming the field and changes nothing', async () => {
    const res = await request('PUT', '/api/products/' + assetId, { depreciationRate: 101 });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.field, 'depreciationRate');
    assert.match(res.json.message, /between 0 and 100/);
    assert.equal(Number((await stored(ASSET_SKU)).depreciationRate), 30);
  });

  test('moving the product out of a fixed-asset group clears the asset settings', async () => {
    const res = await request('PUT', '/api/products/' + assetId, { productGroup: 'Product Item' });
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const row = await stored(ASSET_SKU);
    assert.equal(row.productGroup, 'Product Item');
    assert.equal(row.depreciationMethod, null);
    assert.equal(row.depreciationRate, null);
    assert.equal(row.usefulLifeYears, null);
    assert.equal(row.salvageValuePercent, null);
    assert.equal(Number(row.minReorderLevel), 0, 'the reorder level is not an asset setting');
  });

  test('a fixed asset created without depreciation stores the documented defaults', async () => {
    const body = assetBody(DEFAULT_SKU);
    delete (body as any).depreciationMethod;
    delete (body as any).depreciationRate;
    delete (body as any).usefulLifeYears;
    delete (body as any).salvageValuePercent;

    const res = await request('POST', '/api/products', body);
    assert.equal(res.status, 201, JSON.stringify(res.json));

    const row = await stored(DEFAULT_SKU);
    assert.equal(row.depreciationMethod, 'STRAIGHT_LINE');
    assert.equal(Number(row.depreciationRate), 15);
    assert.equal(Number(row.usefulLifeYears), 5);
    assert.equal(Number(row.salvageValuePercent), 10);
  });
});
