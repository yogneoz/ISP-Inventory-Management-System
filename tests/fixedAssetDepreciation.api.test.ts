/**
 * Monthly NFRS depreciation run — live HTTP + PostgreSQL.
 *
 * The run is exercised through the real route so the posting-lock row, the
 * journal, the cached register columns and the period guard are all proven
 * together, not just the pure day math (which has its own suite).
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

const BRANCH = 'p2-branch';
const CATEGORY = 'P2 Asset';
const CATEGORY_ID = 'p2-cat';
const UOM = { id: 'p2-uom', name: 'P2 Pieces', symbol: 'P2-PCS' };
const PRODUCT = 'p2-prod';
const PRODUCT_SALVAGE = 'p2-prod-salvage';
const today = new Date().toISOString().split('T')[0];

const SUPER = {
  id: 'p2-super',
  email: 'p2-super@example.com',
  name: 'P2 Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const token = issueAuthToken(SUPER as any);

describe('monthly fixed-asset depreciation (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const originalProducts = [...products];
  const originalCategories = [...categories];
  const originalBranches = [...branches];

  async function cleanup() {
    await replayOnContention('Fixed-asset depreciation fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query('DELETE FROM gl_journals WHERE branch_id = $1', [BRANCH]);
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%P2-%' OR details LIKE '%p2-%'");
    await pool!.query("DELETE FROM fixed_assets WHERE id LIKE 'p2-%'");
    await pool!.query(
      "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'P2-%')"
    );
    await pool!.query("DELETE FROM products WHERE sku LIKE 'P2-%'");
    await pool!.query('DELETE FROM categories WHERE id = $1', [CATEGORY_ID]);
    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
  }

  before(async () => {
    await ensureReferenceData(pool!, today);
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'P2B', 'P2 Asset Branch', 'T')`,
      [BRANCH]
    );
    setBranches([...originalBranches, { id: BRANCH, code: 'P2B', name: 'P2 Asset Branch', location: 'T' } as any]);
    await pool!.query(
      'INSERT INTO categories (id, name, code, description, is_special_tracked) VALUES ($1, $2, $3, $4, FALSE)',
      [CATEGORY_ID, CATEGORY, 'P2', 'p2 fixture']
    );
    setCategories([
      ...originalCategories,
      { id: CATEGORY_ID, name: CATEGORY, code: 'P2', description: 'p2 fixture', isSpecialTracked: false } as any,
    ]);
    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query(
      "INSERT INTO uom (id, name, symbol, type, is_base_unit) VALUES ($1, $2, $3, 'Count', TRUE)",
      [UOM.id, UOM.name, UOM.symbol]
    );
    setUomList([{ ...UOM, type: 'Count', isBaseUnit: true }] as any);

    await pool!.query(
      `INSERT INTO products
        (id, name, sku, category, product_group, unit, cost_price, selling_price,
         requires_serial_tracking, tracking_type, min_reorder_level,
         depreciation_method, depreciation_rate, useful_life_years, salvage_value_percent)
       VALUES ($1, 'P2 Straight Router', 'P2-STRAIGHT', $2, 'Fixed Asset', $3, 0, 0,
               FALSE, 'QUANTITY_ONLY', 0, 'STRAIGHT_LINE', 100, 1, 0),
              ($4, 'P2 Salvage Router', 'P2-SALVAGE', $2, 'Fixed Asset', $3, 0, 0,
               FALSE, 'QUANTITY_ONLY', 0, 'STRAIGHT_LINE', 100, 1, 10)`,
      [PRODUCT, CATEGORY, UOM.symbol, PRODUCT_SALVAGE]
    );
    const productRow = (id: string, name: string, sku: string, salvage: number): Product =>
      ({
        id,
        sku,
        barcode: sku,
        name,
        category: CATEGORY,
        productGroup: 'Fixed Asset',
        unit: UOM.symbol,
        costPrice: 0,
        sellingPrice: 0,
        taxRate: 0,
        minReorderLevel: 0,
        requiresSerialTracking: false,
        trackingType: 'QUANTITY_ONLY',
        depreciationMethod: 'STRAIGHT_LINE',
        depreciationRate: 100,
        usefulLifeYears: 1,
        salvageValuePercent: salvage,
      }) as Product;
    setProducts([
      ...originalProducts,
      productRow(PRODUCT, 'P2 Straight Router', 'P2-STRAIGHT', 0),
      productRow(PRODUCT_SALVAGE, 'P2 Salvage Router', 'P2-SALVAGE', 10),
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

  const assetBody = (tag: string, cost: number, acquisitionDateAD: string, extra: Record<string, any> = {}) => ({
    id: `p2-${tag.toLowerCase()}`,
    tagNumber: tag,
    name: 'P2 Asset ' + tag,
    category: 'IT Equipment',
    branchId: BRANCH,
    acquisitionDateAD,
    acquisitionCost: cost,
    productId: PRODUCT,
    ...extra,
  });

  async function createAsset(tag: string, cost: number, acquisitionDateAD: string, extra: Record<string, any> = {}) {
    const created = await request('POST', '/api/assets', assetBody(tag, cost, acquisitionDateAD, extra));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return created.json.id as string;
  }

  async function run(periodKey: string, extra: Record<string, any> = {}) {
    return request('POST', '/api/fixed-assets/depreciation', { branchId: BRANCH, periodKey, ...extra });
  }

  function amountFor(json: any, assetId: string): number {
    const row = (json.posted || []).find((entry: any) => entry.assetId === assetId);
    return row ? Number(row.amount) : 0;
  }

  async function assetRow(assetId: string) {
    return (await pool!.query('SELECT * FROM fixed_assets WHERE id = $1', [assetId])).rows[0];
  }

  test('a mid-month capitalization charges only its days in service', async () => {
    const assetId = await createAsset('P2-MID', 36_500, '2026-01-15');
    const january = await run('2026-01');
    assert.equal(january.status, 201, JSON.stringify(january.json));
    assert.equal(amountFor(january.json, assetId), 1700, '17 days × 100/day');
  });

  test('a month boundary and 30/31-day months charge their own days', async () => {
    const assetId = await createAsset('P2-BOUNDARY', 36_500, '2026-01-01');
    const january = await run('2026-01');
    const february = await run('2026-02');
    const march = await run('2026-03');
    const april = await run('2026-04');
    assert.equal(amountFor(january.json, assetId), 3100, '31 × 100');
    assert.equal(amountFor(february.json, assetId), 2800, '28 × 100');
    assert.equal(amountFor(march.json, assetId), 3100, '31 × 100');
    assert.equal(amountFor(april.json, assetId), 3000, '30 × 100');
  });

  test('rerunning a period posts nothing new and creates no duplicate journal', async () => {
    const assetId = await createAsset('P2-IDEMPOTENT', 36_500, '2026-01-01');
    const first = await run('2026-05');
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const firstAmount = amountFor(first.json, assetId);
    assert.equal(firstAmount, 15_100, 'catch-up Jan 1..May 31 = 151 days × 100/day');

    const second = await run('2026-05');
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(amountFor(second.json, assetId), 0);
    assert.ok(
      (second.json.alreadyPosted || []).some((entry: any) => entry.assetId === assetId),
      'the rerun reports the asset as already posted'
    );

    const journals = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM gl_journals WHERE source_type = 'FIXED_ASSET_DEPRECIATION' AND source_id = $1",
      [`${assetId}:2026-05`]
    );
    assert.equal(Number(journals.rows[0].count), 1, 'exactly one journal for the period');
    const postings = await pool!.query(
      'SELECT COUNT(*)::int AS count FROM fixed_asset_depreciation_postings WHERE asset_id = $1 AND gl_period_key = $2',
      [assetId, '2026-05']
    );
    assert.equal(Number(postings.rows[0].count), 1, 'exactly one posting-lock row');
  });

  test('a bulk-run asset can no longer be voided (Phase 1 guard still holds)', async () => {
    const assetId = await createAsset('P2-MIX-VOID', 36_500, '2026-01-01');
    const first = await run('2026-06');
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(amountFor(first.json, assetId) > 0, true);

    const blocked = await request('POST', `/api/fixed-assets/${assetId}/void`, {
      reason: 'late correction',
    });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.match(String(blocked.json.message), /posted depreciation/i);
  });

  test('salvage is never depreciated and the final period lands exactly on the base', async () => {
    const assetId = await createAsset('P2-SALVAGE', 10_000, '2026-01-01', { productId: PRODUCT_SALVAGE });
    for (let month = 1; month <= 12; month += 1) {
      const periodKey = `2026-${String(month).padStart(2, '0')}`;
      const response = await run(periodKey);
      assert.equal(response.status, 201, JSON.stringify(response.json));
      const row = await assetRow(assetId);
      assert.ok(Number(row.accumulated_depreciation) <= 9000, 'never past cost minus salvage');
      assert.ok(Number(row.net_book_value) >= 1000, 'NBV never below salvage');
    }
    const row = await assetRow(assetId);
    assert.equal(Number(row.accumulated_depreciation), 9000, 'lands exactly on the base');
    assert.equal(Number(row.net_book_value), 1000, 'NBV is the salvage value');
  });

  test('a disposed asset stops on its disposal day', async () => {
    const assetId = await createAsset('P2-DISPOSED', 36_500, '2026-01-01');
    await pool!.query(
      "UPDATE fixed_assets SET status = 'DISPOSED', disposed_date_ad = '2026-01-15' WHERE id = $1",
      [assetId]
    );
    const january = await run('2026-01');
    assert.equal(amountFor(january.json, assetId), 1500, '15 days × 100');
    const february = await run('2026-02');
    assert.equal(amountFor(february.json, assetId), 0, 'no depreciation after disposal');
  });

  test('a voided asset is not depreciated (Phase 1 still holds)', async () => {
    const assetId = await createAsset('P2-VOIDED', 36_500, '2026-01-01');
    const voided = await request('POST', `/api/fixed-assets/${assetId}/void`, { reason: 'wrong SKU' });
    assert.equal(voided.status, 200, JSON.stringify(voided.json));
    const january = await run('2026-06');
    assert.equal(amountFor(january.json, assetId), 0, 'a voided asset never depreciates');
    const postings = await pool!.query(
      'SELECT COUNT(*)::int AS count FROM fixed_asset_depreciation_postings WHERE asset_id = $1',
      [assetId]
    );
    assert.equal(Number(postings.rows[0].count), 0);
  });

  test('a closed period is rejected with a clear error', async () => {
    await run('2026-07');
    await pool!.query("UPDATE gl_periods SET status = 'CLOSED' WHERE period_key = '2026-07'");
    try {
      const closed = await run('2026-07');
      assert.equal(closed.status, 409, JSON.stringify(closed.json));
      assert.match(String(closed.json.message), /closed/i);
    } finally {
      await pool!.query("UPDATE gl_periods SET status = 'OPEN' WHERE period_key = '2026-07'");
    }
  });

  test('the aggregate total equals the per-asset sum and the journal lines', async () => {
    const july = await run('2027-01');
    assert.equal(july.status, 201, JSON.stringify(july.json));
    const sum = (july.json.posted || []).reduce((total: number, entry: any) => total + Number(entry.amount), 0);
    assert.equal(Number(july.json.total), Math.round(sum * 100) / 100);
    assert.equal(Number(july.json.journalTotal), Number(july.json.total));

    const ledger = await pool!.query(
      `SELECT COALESCE(SUM(l.debit), 0)::numeric AS total
         FROM gl_journal_lines l
         JOIN gl_journals j ON j.id = l.journal_id
        WHERE j.source_type = 'FIXED_ASSET_DEPRECIATION'
          AND j.source_id LIKE 'p2-%:2027-01'`
    );
    assert.equal(Number(ledger.rows[0].total), Number(july.json.total));
  });
});
