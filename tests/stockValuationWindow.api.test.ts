/**
 * Stock Valuation — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each return EXACTLY the
 *     rows of their AD twin, including the opening and closing quantities the
 *     screen values;
 *   - opening and closing come from the authoritative stock baseline minus
 *     later movements, so a period that ends before a movement still values
 *     the stock that existed then;
 *   - the list is a period report: a pair appears only when it holds stock at
 *     the window end or moved inside it;
 *   - a branch account sees only its own branch;
 *   - a bare, unseeded, conflicting or malformed period is a coded 400.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_stock_valuation_window_test';
const BR_A = 'SVBRA';
const BR_B = 'SVBRB';
const P1 = 'sv-prod-1';
const P2 = 'sv-prod-2';
const P3 = 'sv-prod-3';
const ANCHOR = '2026-08-10';

let appDbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({ connectionString: testDatabaseConnectionString() ?? undefined, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    appDbReachable = true;
  } catch {
    appDbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !appDbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const USERS = {
  super: { id: 'sv-super', email: 'sv-super@example.com', name: 'SV Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  storeA: { id: 'sv-store-a', email: 'sv-store-a@example.com', name: 'SV Store A', role: 'INVENTORY_MANAGER', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('stock valuation register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;
  let ensureBs: (db: any, dates: string[]) => Promise<Map<string, string>>;

  const read = (query: string, token?: string) => {
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : {};
    return fetch(`http://127.0.0.1:${port}/api/stock-valuation/register${query ? `?${query}` : ''}`, { headers })
      .then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) as any }));
  };

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Valuation Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Valuation Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('sv-fy', 'SVFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price, selling_price, min_reorder_level)
       VALUES ($1, 'SV-SKU-1', 'SV Router', 'CPE', 'Product Item', 'Pcs', 100, 150, 5),
              ($2, 'SV-SKU-2', 'SV ONU', 'CPE', 'Product Item', 'Pcs', 50, 80, 5),
              ($3, 'SV-SKU-3', 'SV Cable', 'Cable', 'Product Item', 'Mtr', 10, 20, 5)`,
      [P1, P2, P3]
    );
    await db.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty)
       VALUES ('sv-stock-a1', $1, $3, 120, 2),
              ('sv-stock-a2', $2, $3, 47, 0),
              ('sv-stock-b1', $1, $4, 10, 0),
              -- A product that held nothing until one later receipt: it must
              -- stay out of the earlier window and appear in that later one.
              ('sv-stock-a3', $5, $3, 5, 0)`,
      [P1, P2, BR_A, BR_B, P3]
    );
    const movement = async (id: string, dateAD: string, branch: string, product: string, changeType: string, changed: number) => {
      await db.query(
        `INSERT INTO transaction_logs
           (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type,
            quantity_before, quantity_changed, quantity_after, unit_cost, timestamp_ad, timestamp_bs)
         VALUES ($1, $1, $2, 'SV-SKU', 'SV Item', $3, $4, 0, $5, $5, 100, $6::timestamptz, $7)`,
        [id, product, branch, changeType, changed, `${dateAD}T09:00:00Z`, `${dateAD} BS`]
      );
    };
    // Branch A: a receipt before the anchored month, the month's own receipt and
    // damage, later dispatches, and the damage that leaves 2 damaged on hand.
    await movement('sv-m1', '2026-08-05', BR_A, P1, 'INBOUND_PO', 30);
    await movement('sv-m2', ANCHOR, BR_A, P1, 'INBOUND_PO', 20);
    await movement('sv-m3', '2026-08-12', BR_A, P2, 'DAMAGE', -3);
    await movement('sv-m4', '2026-09-05', BR_A, P1, 'SALES_INVOICE', -5);
    await movement('sv-m5', '2026-10-17', BR_A, P1, 'INBOUND_PO', 15);
    await movement('sv-m6', '2026-11-20', BR_A, P1, 'DAMAGE', -2);
    await movement('sv-m7', '2027-02-10', BR_A, P1, 'SALES_INVOICE', -10);
    // Branch B: one receipt in the same month.
    await movement('sv-m8', '2026-08-11', BR_B, P1, 'INBOUND_PO', 4);
    // A product with NO stock row that moves once, later in the year.
    await movement('sv-m9', '2026-11-15', BR_A, P3, 'INBOUND_PO', 5);
  }

  before(async () => {
    const base = testDatabaseConnectionString();
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);
    pointDatabaseAt(throwaway.url);
    ensureBs = (await import('./fixtures/referenceData')).ensureBsDayRecords;
    const { createApp, registerAllRoutes } = await import('../server/src/app');
    const { realPoolInstance, ensurePostgresConnection } = await import('../server/db');
    realPoolInstance?.on?.('error', () => undefined);
    assert.equal(await ensurePostgresConnection(), true, 'the throwaway database must be reachable');

    const { issueAuthToken } = await import('../server/src/middleware/auth');
    const { setPermissionMatrix } = await import('../server/src/state/runtimeState');
    const { DEFAULT_PERMISSIONS_MATRIX } = await import('../client/src/utils/permissionMatrixData');

    await insertFixtures();

    tokens = Object.fromEntries(
      Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
    ) as Record<keyof typeof USERS, string>;
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    closeServer = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });
  });

  after(async () => {
    if (closeServer) await closeServer();
    try {
      const db = await import('../server/db');
      if (db.realPoolInstance) await db.realPoolInstance.end();
    } catch {
      /* best effort */
    }
    if (throwaway) {
      await throwaway.pool.end().catch(() => undefined);
      await dropThrowawayDatabase(throwaway.adminPool, TEST_DB);
    }
  });

  test('values a BS month, quarter and fiscal year as the AD twin of its resolved bounds', async () => {
    const db = throwaway!.pool;
    const dates: string[] = [];
    for (let day = new Date('2026-07-17T00:00:00Z'); day <= new Date('2027-07-16T00:00:00Z'); day.setUTCDate(day.getUTCDate() + 1)) {
      dates.push(day.toISOString().slice(0, 10));
    }
    await ensureBs(db, dates);
    await db.query('SELECT rebuild_bs_months()');

    const monthRow = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth", quarter,
                fiscal_year AS "fiscalYear", ad_date::text AS "adFrom", ad_end_date::text AS "adTo"
           FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        [ANCHOR]
      )
    ).rows[0];
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture movements');
    const month = `${monthRow.bsYear}-${String(monthRow.bsMonth).padStart(2, '0')}`;
    const quarterYear = (
      await db.query(
        `SELECT MIN(bs_year)::int AS year FROM bs_months WHERE fiscal_year = $1 AND quarter = $2`,
        [monthRow.fiscalYear, monthRow.quarter]
      )
    ).rows[0].year;
    const quarter = `${quarterYear}-${monthRow.quarter}`;
    const quarterBounds = (
      await db.query(
        `SELECT MIN(ad_date)::text AS "adFrom", MAX(ad_end_date)::text AS "adTo"
           FROM bs_months WHERE fiscal_year = $1 AND quarter = $2`,
        [monthRow.fiscalYear, monthRow.quarter]
      )
    ).rows[0];
    const fiscalYearBounds = (
      await db.query(
        `SELECT MIN(ad_date)::text AS "adFrom", MAX(ad_end_date)::text AS "adTo"
           FROM bs_months WHERE fiscal_year = $1`,
        [monthRow.fiscalYear]
      )
    ).rows[0];

    const pairOf = (body: any, productId: string, branchId: string) =>
      (body.rows || []).find((row: any) => row.productId === productId && row.branchId === branchId);

    // 1. BS MONTH.
    const byMonth = await read(`calendar=BS&bsMonth=${month}`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.capped, false);

    const adMonth = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.deepEqual(byMonth.json.rows, adMonth.json.rows, 'the BS month must value exactly its AD twin');

    // The BS month that CONTAINS 10 Aug is Shrawan (17 Jul - 16 Aug), so the
    // month's own receipt of 5 Aug is inside it: opening = 120 - (30 + 20 - 5 +
    // 15 - 2 - 10) = 72, closing = 120 - (-5 + 15 - 2 - 10) = 122.
    const p1a = pairOf(byMonth.json, P1, BR_A);
    assert.ok(p1a, 'the month lists the stock branch A still holds');
    assert.deepEqual(
      { openingQty: p1a.openingQty, receivedQty: p1a.receivedQty, deliveredQty: p1a.deliveredQty, damagedQty: p1a.damagedQty, closingQty: p1a.closingQty },
      { openingQty: 72, receivedQty: 50, deliveredQty: 0, damagedQty: 0, closingQty: 122 },
      'a finished month opens on the stock that existed then and closes on the stock it left'
    );
    // Damaged stock at the month end: the later damage had not happened yet.
    assert.equal(p1a.closingDamagedQty, 0);
    // P2/A: the month's damage is inside the window and opens the pair.
    const p2a = pairOf(byMonth.json, P2, BR_A);
    assert.deepEqual(
      { openingQty: p2a.openingQty, damagedQty: p2a.damagedQty, closingQty: p2a.closingQty, closingDamagedQty: p2a.closingDamagedQty },
      { openingQty: 50, damagedQty: 3, closingQty: 47, closingDamagedQty: 0 }
    );
    // P1/B: branch isolation is visible in the row itself.
    const p1b = pairOf(byMonth.json, P1, BR_B);
    assert.deepEqual({ openingQty: p1b.openingQty, receivedQty: p1b.receivedQty, closingQty: p1b.closingQty }, { openingQty: 6, receivedQty: 4, closingQty: 10 });
    // A pair with neither stock nor a movement inside the window is not a row.
    assert.equal(pairOf(byMonth.json, P3, BR_A), undefined, 'a later movement must not appear in an earlier window');
    assert.equal(byMonth.json.rows.length, 3);

    // 2. BS QUARTER — wider than the month, still its AD twin.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}`, tokens.super);
    assert.deepEqual(byQuarter.json.rows, adQuarter.json.rows, 'the BS quarter must value exactly its AD twin');
    const qP1a = pairOf(byQuarter.json, P1, BR_A);
    assert.deepEqual(
      { openingQty: qP1a.openingQty, receivedQty: qP1a.receivedQty, deliveredQty: qP1a.deliveredQty, closingQty: qP1a.closingQty },
      // The seeded quarter runs 17 Jul - 17 Oct, so its last day's receipt is
      // inside it: 72 + 65 - 5 = 132.
      { openingQty: 72, receivedQty: 65, deliveredQty: 5, closingQty: 132 },
      'the quarter opens where the year-to-date stock stood and closes after the whole quarter'
    );
    // closing damaged at the quarter end: the November damage is outside it.
    assert.equal(qP1a.closingDamagedQty, 0);

    // 3. BS FISCAL YEAR — the seeded year runs 17 Jul - 16 Jul, so it opens on
    // the stock before 17 Jul (72) and every fixture movement is inside it.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}`, tokens.super);
    assert.deepEqual(byYear.json.rows, adYear.json.rows, 'the BS fiscal year must value exactly its AD twin');
    const yP1a = pairOf(byYear.json, P1, BR_A);
    assert.deepEqual(
      { openingQty: yP1a.openingQty, receivedQty: yP1a.receivedQty, deliveredQty: yP1a.deliveredQty, damagedQty: yP1a.damagedQty, closingQty: yP1a.closingQty, closingDamagedQty: yP1a.closingDamagedQty },
      { openingQty: 72, receivedQty: 65, deliveredQty: 15, damagedQty: 2, closingQty: 120, closingDamagedQty: 2 }
    );
    // The stock-less product appears in the window it moved in.
    const yP3a = pairOf(byYear.json, P3, BR_A);
    assert.deepEqual({ openingQty: yP3a.openingQty, receivedQty: yP3a.receivedQty, closingQty: yP3a.closingQty }, { openingQty: 0, receivedQty: 5, closingQty: 5 });

    // The three windows really resolve to different days.
    const bounds = [byMonth, byQuarter, byYear].map((body) => `${body.json.window.fromAd}|${body.json.window.toAd}`);
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. Branch isolation: a branch account sees only its own branch.
    const own = await read(`calendar=BS&bsMonth=${month}`, tokens.storeA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual((own.json.rows || []).map((row: any) => row.branchId), [BR_A, BR_A]);
    assert.equal(pairOf(own.json, P1, BR_A).closingQty, 122);
    const forbidden = await read(`calendar=BS&bsMonth=${month}&branchId=${BR_B}`, tokens.storeA);
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));

    // 5. A window nobody moved in still values the stock as of its last day.
    const laterMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        ['2027-03-15']
      )
    ).rows[0];
    const quiet = await read(
      `calendar=BS&bsMonth=${laterMonth.bsYear}-${String(laterMonth.bsMonth).padStart(2, '0')}`,
      tokens.super
    );
    assert.equal(quiet.status, 200, JSON.stringify(quiet.json));
    assert.deepEqual(
      (quiet.json.rows || []).map((row: any) => [row.productId, row.branchId, row.openingQty, row.closingQty]),
      [[P1, BR_A, 120, 120], [P1, BR_B, 10, 10], [P2, BR_A, 47, 47], [P3, BR_A, 5, 5]],
      'a quiet window values every pair at the same quantity in and out'
    );
  });

  test('refuses a bare, unseeded, conflicting or malformed period with the coded error', async () => {
    const bare = await read('', tokens.super);
    assert.equal(bare.status, 400, JSON.stringify(bare.json));
    assert.equal(bare.json.code, 'EMPTY_WINDOW');

    const onlyBranch = await read(`branchId=${BR_A}`, tokens.super);
    assert.equal(onlyBranch.status, 400, JSON.stringify(onlyBranch.json));
    assert.equal(onlyBranch.json.code, 'EMPTY_WINDOW');

    const unseeded = await read('calendar=BS&bsMonth=2050-01', tokens.super);
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const monthRow = (
      await throwaway!.pool.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth", ad_end_date::text AS "adTo"
           FROM bs_months WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        [ANCHOR]
      )
    ).rows[0];
    const month = `${monthRow.bsYear}-${String(monthRow.bsMonth).padStart(2, '0')}`;
    const conflicting = await read(`calendar=BS&bsMonth=${month}&to=${monthRow.adTo}`, tokens.super);
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const malformed = await read('calendar=BS&bsMonth=2083-13', tokens.super);
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');

    const anonymous = await fetch(`http://127.0.0.1:${port}/api/stock-valuation/register?from=2026-08-01&to=2026-08-31`);
    assert.equal(anonymous.status, 401);
  });
});
