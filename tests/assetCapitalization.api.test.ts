/**
 * Capitalisation carries the product's depreciation profile — live HTTP
 * against real PostgreSQL.
 *
 * The Assign Fixed Asset panel used to post `STRAIGHT_LINE` and a bare rate, so
 * a SKU configured DECLINING_BALANCE / 33% / 8 years / 40% salvage produced an
 * asset that depreciated on the wrong rule and could never answer what its
 * life or salvage was. These tests capitalise through the real route and read
 * the fixed_assets row back through the register API, because a response body
 * that looks right would pass while the stored row kept something else.
 *
 * Also here: deleting a product that has inventory_stock rows. The dashboard
 * deletes products that were received into stock, so a 500 from the FK would be
 * a real regression rather than an edge case.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes, products, setProducts } from '../server/src/app';
import type { Product } from '../client/src/types';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setCategories, setUomList, setBranches, categories, branches } from '../server/src/state/runtimeState';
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

const BRANCH = 'cap9-branch';
const CATEGORY = 'CAP9 Asset';
const CATEGORY_ID = 'cap9-cat';
const UOM = { id: 'cap9-uom', name: 'CAP9 Pieces', symbol: 'CAP9-PCS' };

const CONFIGURED_SKU = 'CAP9-CFG';
const PLAIN_SKU = 'CAP9-PLN';
const DELETE_SKU = 'CAP9-DEL';

const today = new Date().toISOString().split('T')[0];

const SUPER = {
  id: 'cap9-super',
  email: 'cap9-super@example.com',
  name: 'CAP9 Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const token = issueAuthToken(SUPER as any);

describe('asset capitalisation inherits the product depreciation profile (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const originalProducts = [...products];
  const originalCategories = [...categories];
  const originalBranches = [...branches];
  let configuredProductId = '';
  let plainProductId = '';

  async function cleanup() {
    await replayOnContention('Asset capitalization fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query('DELETE FROM gl_journals WHERE branch_id = $1', [BRANCH]);
    await pool!.query("DELETE FROM warranty_coverages WHERE serial_number LIKE 'CAP9-TAG-%'");
    await pool!.query("DELETE FROM fixed_assets WHERE id LIKE 'cap9-asset-%'");
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%CAP9%'");
    await pool!.query(
      "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'CAP9-%')"
    );
    await pool!.query("DELETE FROM products WHERE sku LIKE 'CAP9-%'");
    await pool!.query('DELETE FROM categories WHERE id = $1 OR code LIKE $2', [CATEGORY_ID, 'CAP9%']);
    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
  }

  before(async () => {
    await ensureReferenceData(pool!, today);
    await cleanup();

    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'CAP9B', 'CAP9 Asset Branch', 'T')`,
      [BRANCH]
    );
    // Product creation seeds one zero-stock row per cached branch, so the
    // delete test needs its branch in the cache the route reads.
    setBranches([
      ...originalBranches,
      { id: BRANCH, code: 'CAP9B', name: 'CAP9 Asset Branch', location: 'T' } as any,
    ]);
    await pool!.query(
      'INSERT INTO categories (id, name, code, description, is_special_tracked) VALUES ($1, $2, $3, $4, FALSE)',
      [CATEGORY_ID, CATEGORY, 'CAP9', 'cap9 fixture']
    );
    setCategories([
      ...originalCategories,
      { id: CATEGORY_ID, name: CATEGORY, code: 'CAP9', description: 'cap9 fixture', isSpecialTracked: false } as any,
    ]);
    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query(
      "INSERT INTO uom (id, name, symbol, type, is_base_unit) VALUES ($1, $2, $3, 'Count', TRUE)",
      [UOM.id, UOM.name, UOM.symbol]
    );
    setUomList([{ ...UOM, type: 'Count', isBaseUnit: true }] as any);

    configuredProductId = 'cap9-prod-cfg';
    plainProductId = 'cap9-prod-pln';
    await pool!.query(
      `INSERT INTO products
        (id, name, sku, category, product_group, unit, cost_price, selling_price,
         requires_serial_tracking, tracking_type, min_reorder_level,
         depreciation_method, depreciation_rate, useful_life_years, salvage_value_percent)
       VALUES ($1, 'CAP9 Configured Router', $2, $3, 'Fixed Asset', $4, 5000, 0,
               FALSE, 'QUANTITY_ONLY', 0, 'DECLINING_BALANCE', 33.00, 8, 40.00),
              ($5, 'CAP9 Unconfigured Router', $6, $3, 'Fixed Asset', $4, 4000, 0,
               FALSE, 'QUANTITY_ONLY', 0, NULL, NULL, NULL, NULL)`,
      [configuredProductId, CONFIGURED_SKU, CATEGORY, UOM.symbol, plainProductId, PLAIN_SKU]
    );
    setProducts([
      ...originalProducts,
      {
        id: configuredProductId,
        sku: CONFIGURED_SKU,
        barcode: CONFIGURED_SKU,
        name: 'CAP9 Configured Router',
        category: CATEGORY,
        productGroup: 'Fixed Asset',
        unit: UOM.symbol,
        costPrice: 5000,
        sellingPrice: 0,
        taxRate: 0,
        minReorderLevel: 0,
        requiresSerialTracking: false,
        trackingType: 'QUANTITY_ONLY',
        depreciationMethod: 'DECLINING_BALANCE',
        depreciationRate: 33,
        usefulLifeYears: 8,
        salvageValuePercent: 40,
      } as Product,
      {
        id: plainProductId,
        sku: PLAIN_SKU,
        barcode: PLAIN_SKU,
        name: 'CAP9 Unconfigured Router',
        category: CATEGORY,
        productGroup: 'Fixed Asset',
        unit: UOM.symbol,
        costPrice: 4000,
        sellingPrice: 0,
        taxRate: 0,
        minReorderLevel: 0,
        requiresSerialTracking: false,
        trackingType: 'QUANTITY_ONLY',
      } as Product,
    ]);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });
  });

  after(async () => {
    if (close) await close();
    setProducts(originalProducts);
    setCategories(originalCategories);
    setBranches(originalBranches);
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  async function request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) {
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

  const assetBody = (tag: string, productId: string, extra: Record<string, any> = {}) => ({
    id: `cap9-asset-${tag.toLowerCase()}`,
    tagNumber: tag,
    name: 'CAP9 Asset ' + tag,
    category: 'IT Equipment',
    branchId: BRANCH,
    acquisitionDateAD: today,
    acquisitionCost: 5000,
    productId,
    ...extra,
  });

  /** The register read: what the API itself reports for a stored asset. */
  async function registered(tag: string) {
    const listed = await request('GET', `/api/fixed-assets/page?all=1&branchId=${BRANCH}`);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    const row = (listed.json.data || []).find((a: any) => a.tagNumber === tag);
    assert.ok(row, `the asset ${tag} must be listed by the register API`);
    return row;
  }

  test('a capitalised SKU carries all four product depreciation values', async () => {
    const created = await request('POST', '/api/assets', assetBody('CAP9-TAG-1', configuredProductId));
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const row = await registered('CAP9-TAG-1');
    assert.equal(row.depreciationMethod, 'DECLINING_BALANCE');
    assert.equal(Number(row.depreciationRatePercent), 33);
    assert.equal(Number(row.usefulLifeYears), 8);
    assert.equal(Number(row.salvageValuePercent), 40);
  });

  test('the product wins over depreciation fields a client sends', async () => {
    const created = await request(
      'POST',
      '/api/assets',
      assetBody('CAP9-TAG-2', configuredProductId, {
        depreciationMethod: 'STRAIGHT_LINE',
        depreciationRatePercent: 5,
        usefulLifeYears: 2,
        salvageValuePercent: 0,
      })
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const row = await registered('CAP9-TAG-2');
    assert.equal(row.depreciationMethod, 'DECLINING_BALANCE');
    assert.equal(Number(row.depreciationRatePercent), 33);
    assert.equal(Number(row.usefulLifeYears), 8);
    assert.equal(Number(row.salvageValuePercent), 40);
  });

  test('a product with no depreciation configuration falls back without error', async () => {
    const created = await request('POST', '/api/assets', assetBody('CAP9-TAG-3', plainProductId));
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const row = await registered('CAP9-TAG-3');
    assert.equal(row.depreciationMethod, 'STRAIGHT_LINE');
    assert.equal(Number(row.depreciationRatePercent), 15);
    assert.equal(row.usefulLifeYears, null);
    assert.equal(row.salvageValuePercent, null);
  });

  test('a manual asset keeps its typed values and drops out-of-range ones', async () => {
    const created = await request(
      'POST',
      '/api/assets',
      assetBody('CAP9-TAG-4', '', {
        productId: undefined,
        depreciationMethod: 'WRITTEN_DOWN_VALUE',
        depreciationRatePercent: 12.5,
        usefulLifeYears: 0,
        salvageValuePercent: 150,
      })
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const row = await registered('CAP9-TAG-4');
    assert.equal(row.depreciationMethod, 'WRITTEN_DOWN_VALUE');
    assert.equal(Number(row.depreciationRatePercent), 12.5);
    assert.equal(row.usefulLifeYears, null, '0 years is out of range and must not be stored');
    assert.equal(row.salvageValuePercent, null, '150% salvage is out of range and must not be stored');
  });

  test('deleting a product that has inventory_stock rows succeeds', async () => {
    const created = await request('POST', '/api/products', {
      name: 'CAP9 Stocked Product',
      sku: DELETE_SKU,
      category: CATEGORY,
      unit: UOM.symbol,
      productGroup: 'Product Item',
      costPrice: 120,
      sellingPrice: 180,
      taxRate: 0,
      minReorderLevel: 2,
      requiresSerialTracking: false,
      trackingType: 'QUANTITY_ONLY',
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const productId = created.json.id as string;

    const stocked = await pool!.query('SELECT COUNT(*)::int AS count FROM inventory_stock WHERE product_id = $1', [productId]);
    assert.ok(Number(stocked.rows[0].count) > 0, 'creating a product must seed its branch stock rows');

    const deleted = await request('DELETE', `/api/products/${productId}`);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));

    const product = await pool!.query('SELECT 1 FROM products WHERE id = $1', [productId]);
    assert.equal(product.rowCount, 0, 'the product row must be gone');
    const stock = await pool!.query('SELECT 1 FROM inventory_stock WHERE product_id = $1', [productId]);
    assert.equal(stock.rowCount, 0, 'its stock rows must be gone with it');
  });

  test('capitalizing the same idempotency key twice returns the existing asset', async () => {
    const body = assetBody('CAP9-TAG-IDEM', configuredProductId, { idempotencyKey: 'cap9-idem-1' });
    const first = await request('POST', '/api/assets', body);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const firstId = first.json.id as string;

    const second = await request('POST', '/api/assets', body);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.id, firstId, 'a retry must return the asset that already exists');

    const rows = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM fixed_assets WHERE capitalization_idempotency_key = $1",
      ['cap9-idem-1']
    );
    assert.equal(Number(rows.rows[0].count), 1, 'only one asset may exist for one idempotency key');
  });
  test('a void reverses the capitalization and is idempotent; posted depreciation blocks it', async () => {
    const created = await request('POST', '/api/assets', assetBody('CAP9-TAG-VOID', configuredProductId));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const assetId = created.json.id as string;

    const voided = await request('POST', `/api/fixed-assets/${assetId}/void`, { reason: 'wrong SKU' });
    assert.equal(voided.status, 200, JSON.stringify(voided.json));
    assert.equal(voided.json.asset.status, 'VOIDED');
    assert.ok(voided.json.journal, 'the acquisition reversal journal must be posted');

    const reversed = await pool!.query(
      "SELECT 1 FROM gl_journals WHERE source_type = 'FIXED_ASSET_VOID' AND source_id = $1",
      [assetId]
    );
    assert.equal(reversed.rowCount, 1, 'the ledger must hold the void journal');

    const again = await request('POST', `/api/fixed-assets/${assetId}/void`, { reason: 'wrong SKU' });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.alreadyVoided, true);

    const second = await request('POST', '/api/assets', assetBody('CAP9-TAG-VOID2', configuredProductId));
    assert.equal(second.status, 201, JSON.stringify(second.json));
    const secondId = second.json.id as string;
    await pool!.query(
      'INSERT INTO fixed_asset_depreciation_postings (asset_id, gl_period_key, posted_amount) VALUES ($1, $2, $3)',
      [secondId, '2026-11', 100]
    );
    const blocked = await request('POST', `/api/fixed-assets/${secondId}/void`, { reason: 'too late' });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  });
});
