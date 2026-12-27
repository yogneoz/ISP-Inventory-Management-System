/**
 * Phase 3 — acquisition/lifecycle workflows against the exact-day engine.
 *
 * Proves the three flows that feed `postFixedAssetDepreciation`:
 *   1. a whole GRN capitalizes atomically and depreciates from its own date,
 *   2. a disposal records its AD/BS date, caps depreciation there, and a
 *      reversal restores the asset,
 *   3. a branch transfer keeps accumulated depreciation/postings and moves
 *      later periods to the new branch.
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

const BRANCH_A = 'p3-branch-a';
const BRANCH_B = 'p3-branch-b';
const CATEGORY_ID = 'p3-cat';
const UOM = { id: 'p3-uom', name: 'P3 Pieces', symbol: 'P3-PCS' };
const PRODUCT = 'p3-prod';
const PRODUCT_SALVAGE = 'p3-prod-salvage';
const GRN = 'p3-grn-1';

const SUPER = {
  id: 'p3-super',
  email: 'p3-super@example.com',
  name: 'P3 Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const token = issueAuthToken(SUPER as any);

describe('fixed-asset acquisition and lifecycle (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const originalProducts = [...products];
  const originalCategories = [...categories];
  const originalBranches = [...branches];

  async function cleanup() {
    await replayOnContention('Fixed-asset lifecycle fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query('DELETE FROM gl_journals WHERE branch_id = ANY($1::text[])', [[BRANCH_A, BRANCH_B]]);
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%P3-%' OR details LIKE '%p3-%'");
    await pool!.query(
      "DELETE FROM fixed_asset_depreciation_postings WHERE asset_id IN (SELECT id FROM fixed_assets WHERE branch_id = ANY($1::text[]))",
      [[BRANCH_A, BRANCH_B]]
    );
    await pool!.query('DELETE FROM fixed_assets WHERE branch_id = ANY($1::text[])', [[BRANCH_A, BRANCH_B]]);
    await pool!.query(
      "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE sku LIKE 'P3-%')"
    );
    await pool!.query("DELETE FROM products WHERE sku LIKE 'P3-%'");
    await pool!.query('DELETE FROM categories WHERE id = $1', [CATEGORY_ID]);
    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH_A, BRANCH_B]]);
  }

  before(async () => {
    await ensureReferenceData(pool!, '2026-01-01');
    await cleanup();
    await pool!.query(
      "INSERT INTO branches (id, code, name, location) VALUES ($1, 'P3A', 'P3 Asset Branch A', 'T'), ($2, 'P3B', 'P3 Asset Branch B', 'T')",
      [BRANCH_A, BRANCH_B]
    );
    setBranches([
      ...originalBranches,
      { id: BRANCH_A, code: 'P3A', name: 'P3 Asset Branch A', location: 'T' } as any,
      { id: BRANCH_B, code: 'P3B', name: 'P3 Asset Branch B', location: 'T' } as any,
    ]);
    await pool!.query(
      'INSERT INTO categories (id, name, code, description, is_special_tracked) VALUES ($1, $2, $3, $4, FALSE)',
      [CATEGORY_ID, 'P3 Asset', 'P3', 'p3 fixture']
    );
    setCategories([
      ...originalCategories,
      { id: CATEGORY_ID, name: 'P3 Asset', code: 'P3', description: 'p3 fixture', isSpecialTracked: false } as any,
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
       VALUES ($1, 'P3 Line Router', 'P3-LINE', $2, 'Fixed Asset', $3, 36500, 0,
               FALSE, 'QUANTITY_ONLY', 0, 'STRAIGHT_LINE', 100, 1, 0),
              ($4, 'P3 Salvage Router', 'P3-SALVAGE', $2, 'Fixed Asset', $3, 10000, 0,
               TRUE, 'QUANTITY_ONLY', 0, 'STRAIGHT_LINE', 100, 1, 10)`,
      [PRODUCT, 'P3 Asset', UOM.symbol, PRODUCT_SALVAGE]
    );
    const productRow = (id: string, name: string, sku: string, salvage: number, serial: boolean): Product =>
      ({
        id,
        sku,
        barcode: sku,
        name,
        category: 'P3 Asset',
        productGroup: 'Fixed Asset',
        unit: UOM.symbol,
        costPrice: salvage ? 10000 : 36500,
        sellingPrice: 0,
        taxRate: 0,
        minReorderLevel: 0,
        requiresSerialTracking: serial,
        trackingType: 'QUANTITY_ONLY',
        depreciationMethod: 'STRAIGHT_LINE',
        depreciationRate: 100,
        usefulLifeYears: 1,
        salvageValuePercent: salvage,
      }) as Product;
    setProducts([
      ...originalProducts,
      productRow(PRODUCT, 'P3 Line Router', 'P3-LINE', 0, false),
      productRow(PRODUCT_SALVAGE, 'P3 Salvage Router', 'P3-SALVAGE', 10, true),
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

  async function request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) {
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

  async function run(branchId: string, periodKey: string) {
    return request('POST', '/api/fixed-assets/depreciation', { branchId, periodKey });
  }

  function amountFor(json: any, assetId: string): number {
    const row = (json.posted || []).find((entry: any) => entry.assetId === assetId);
    return row ? Number(row.amount) : 0;
  }

  async function assetRow(assetId: string) {
    return (await pool!.query('SELECT * FROM fixed_assets WHERE id = $1', [assetId])).rows[0];
  }

  async function createAsset(tag: string, branchId: string, cost: number, acquisitionDateAD: string, extra: Record<string, any> = {}) {
    const created = await request('POST', '/api/assets', {
      id: `p3-${tag.toLowerCase()}`,
      tagNumber: tag,
      name: 'P3 Asset ' + tag,
      category: 'IT Equipment',
      branchId,
      acquisitionDateAD,
      acquisitionCost: cost,
      productId: PRODUCT,
      ...extra,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return created.json.id as string;
  }

  test('a whole GRN capitalizes several assets in one call and they depreciate from their own date', async () => {
    const capitalized = await request('POST', '/api/fixed-assets/capitalize-grn', {
      grnId: GRN,
      branchId: BRANCH_A,
      capitalizationDateAD: '2026-01-01',
      supplierName: 'P3 Supplier',
      lines: [
        { lineId: 'R1', productId: PRODUCT, quantity: 2, unitCost: 36_500 },
        { lineId: 'R2', productId: PRODUCT_SALVAGE, serials: ['P3-SER-1'], unitCost: 10_000 },
      ],
    });
    assert.equal(capitalized.status, 201, JSON.stringify(capitalized.json));
    assert.equal(capitalized.json.createdCount, 3, 'two quantity units and one serial unit');
    assert.equal(capitalized.json.skippedCount, 0);

    const rows = await pool!.query(
      "SELECT * FROM fixed_assets WHERE capitalization_source_type = 'GRN' AND capitalization_source_id LIKE $1 ORDER BY tag_number",
      [`GRN:${GRN}:%`]
    );
    assert.equal(rows.rows.length, 3);
    const lineUnits = rows.rows.filter((row) => Number(row.acquisition_cost) === 36_500);
    const serialUnit = rows.rows.find((row) => row.device_serial === 'P3-SER-1');
    assert.equal(lineUnits.length, 2);
    assert.ok(serialUnit, 'the serial from the GRN line reached the asset row');
    for (const row of rows.rows) {
      assert.equal(String(row.capitalization_date_ad).slice(0, 10), '2026-01-01');
      assert.ok(String(row.capitalization_date_bs || '').trim(), 'the BS date was derived');
      assert.equal(Number(row.useful_life_years), 1, 'life came from the product master');
      assert.equal(Number(row.depreciation_rate_percent), 100);
    }
    assert.equal(Number(lineUnits[0].salvage_value_percent), 0);
    assert.equal(Number(serialUnit!.salvage_value_percent), 10);

    const acquisitions = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM gl_journals WHERE source_type = 'FIXED_ASSET_ACQUISITION' AND branch_id = $1 AND source_id = ANY($2::text[])",
      [BRANCH_A, rows.rows.map((row) => row.id)]
    );
    assert.equal(Number(acquisitions.rows[0].count), 3, 'one acquisition journal per unit');

    const january = await run(BRANCH_A, '2026-01');
    assert.equal(january.status, 201, JSON.stringify(january.json));
    const quantityUnitId = String(lineUnits[0].id);
    assert.equal(amountFor(january.json, quantityUnitId), 3100, '31 days × 100/day from 1 Jan');
    const salvageId = String(serialUnit!.id);
    // 10,000 less 10% salvage = 9,000 over 365 days, 31 days in January.
    assert.equal(amountFor(january.json, salvageId), 764.38);

    // A retried delivery of the same receipt creates nothing new.
    const retried = await request('POST', '/api/fixed-assets/capitalize-grn', {
      grnId: GRN,
      branchId: BRANCH_A,
      capitalizationDateAD: '2026-01-01',
      lines: [
        { lineId: 'R1', productId: PRODUCT, quantity: 2, unitCost: 36_500 },
        { lineId: 'R2', productId: PRODUCT_SALVAGE, serials: ['P3-SER-1'], unitCost: 10_000 },
      ],
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    assert.equal(retried.json.createdCount, 0);
    assert.equal(retried.json.skippedCount, 3);
    const stillThree = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM fixed_assets WHERE capitalization_source_type = 'GRN' AND capitalization_source_id LIKE $1",
      [`GRN:${GRN}:%`]
    );
    assert.equal(Number(stillThree.rows[0].count), 3);
  });

  test('a disposal records its AD/BS date, caps depreciation there and stops later runs', async () => {
    const assetId = await createAsset('P3-DISPOSED', BRANCH_A, 36_500, '2026-01-01');
    const disposed = await request('PATCH', `/api/assets/${assetId}/status`, {
      status: 'DISPOSED',
      disposalDateAD: '2026-01-15',
      disposalProceeds: 0,
    });
    assert.equal(disposed.status, 200, JSON.stringify(disposed.json));

    const row = await assetRow(assetId);
    assert.equal(String(row.disposed_date_ad).slice(0, 10), '2026-01-15');
    assert.ok(String(row.disposed_date_bs || '').trim(), 'the disposal BS date is paired');
    assert.equal(Number(row.accumulated_depreciation), 1500, '15 days × 100/day');
    assert.equal(Number(row.net_book_value), 35_000);

    const january = await run(BRANCH_A, '2026-01');
    assert.equal(amountFor(january.json, assetId), 0, 'the disposal already charged the month to its date');
    assert.ok(
      (january.json.alreadyPosted || []).some((entry: any) => entry.assetId === assetId),
      'the run sees the disposal period as posted'
    );
    const february = await run(BRANCH_A, '2026-02');
    assert.equal(amountFor(february.json, assetId), 0, 'no depreciation after disposal');

    const journal = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM gl_journals WHERE source_type = 'FIXED_ASSET_DISPOSAL' AND source_id = $1",
      [assetId]
    );
    assert.equal(Number(journal.rows[0].count), 1);
  });

  test('reversing the disposal restores the asset, its date and its depreciation', async () => {
    const assetId = await createAsset('P3-REVERSED', BRANCH_A, 36_500, '2026-01-01');
    const disposed = await request('PATCH', `/api/assets/${assetId}/status`, {
      status: 'DISPOSED',
      disposalDateAD: '2026-01-15',
      disposalProceeds: 0,
    });
    assert.equal(disposed.status, 200, JSON.stringify(disposed.json));

    const reversed = await request('PATCH', `/api/assets/${assetId}/status`, {
      status: 'ACTIVE',
      reversalDateAD: '2026-02-01',
      reversalReason: 'disposal cancelled',
    });
    assert.equal(reversed.status, 200, JSON.stringify(reversed.json));

    const row = await assetRow(assetId);
    assert.equal(row.status, 'ACTIVE');
    assert.equal(row.disposed_date_ad, null, 'the disposal date is removed');
    assert.equal(row.disposed_date_bs, null);
    assert.equal(Number(row.accumulated_depreciation), 1500, 'depreciation already used is kept');

    const contra = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM gl_journals WHERE source_type = 'FIXED_ASSET_DISPOSAL_REVERSAL' AND source_id = $1",
      [assetId]
    );
    assert.equal(Number(contra.rows[0].count), 1, 'the disposal journal was mirrored');

    const february = await run(BRANCH_A, '2026-02');
    assert.equal(february.status, 201, JSON.stringify(february.json));
    assert.ok(amountFor(february.json, assetId) > 0, 'the live asset depreciates again');
    const after = await assetRow(assetId);
    assert.ok(Number(after.accumulated_depreciation) > 1500);
  });

  test('a branch transfer keeps accumulated depreciation and moves later periods', async () => {
    const assetId = await createAsset('P3-TRANSFER', BRANCH_A, 36_500, '2026-01-01');
    const january = await run(BRANCH_A, '2026-01');
    assert.equal(amountFor(january.json, assetId), 3100);

    const transferred = await request('POST', `/api/fixed-assets/${assetId}/transfer`, {
      branchId: BRANCH_B,
      note: 'moved to branch B',
    });
    assert.equal(transferred.status, 200, JSON.stringify(transferred.json));
    assert.equal(transferred.json.branchId, BRANCH_B);
    assert.equal(transferred.json.moved, true);

    const row = await assetRow(assetId);
    assert.equal(row.branch_id, BRANCH_B);
    assert.equal(Number(row.accumulated_depreciation), 3100, 'history is not re-credited');
    const postings = await pool!.query(
      'SELECT COUNT(*)::int AS count FROM fixed_asset_depreciation_postings WHERE asset_id = $1',
      [assetId]
    );
    assert.equal(Number(postings.rows[0].count), 1, 'the posting row moved with the asset');

    const stillA = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM fixed_assets WHERE id = $1 AND branch_id = $2",
      [assetId, BRANCH_A]
    );
    assert.equal(Number(stillA.rows[0].count), 0);

    const februaryA = await run(BRANCH_A, '2026-02');
    assert.equal(amountFor(februaryA.json, assetId), 0, 'the old branch no longer runs it');
    const februaryB = await run(BRANCH_B, '2026-02');
    assert.equal(februaryB.status, 201, JSON.stringify(februaryB.json));
    assert.equal(amountFor(februaryB.json, assetId), 2800, '28 days × 100 in the new branch');

    const journal = await pool!.query(
      "SELECT branch_id FROM gl_journals WHERE source_type = 'FIXED_ASSET_DEPRECIATION' AND source_id = $1",
      [`${assetId}:2026-02`]
    );
    assert.equal(journal.rows.length, 1);
    assert.equal(journal.rows[0].branch_id, BRANCH_B, 'the period is attributed to the new branch');

    // Repeating the transfer is a no-op.
    const again = await request('POST', `/api/fixed-assets/${assetId}/transfer`, { branchId: BRANCH_B });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.moved, false);
  });
});
