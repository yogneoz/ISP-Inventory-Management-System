/**
 * Damaged Stock — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each return EXACTLY the
 *     rows of their AD twin, including the usable and damaged quantities the
 *     screen prints;
 *   - usable and damaged are AS OF the window end: the authoritative stock
 *     baseline minus every later movement, so a finished month reports the
 *     damage that existed then, not today's;
 *   - the units identified and disposed are the window's own damage records;
 *   - a pair with no stock row still appears in the window its damage record
 *     falls in, and a later record stays out of an earlier window;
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

const TEST_DB = 'inventory_damaged_stock_window_test';
const BR_A = 'DSBRA';
const BR_B = 'DSBRB';
const P1 = 'ds-prod-1';
const P2 = 'ds-prod-2';
const P3 = 'ds-prod-3';
const P4 = 'ds-prod-4';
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
  super: { id: 'ds-super', email: 'ds-super@example.com', name: 'DS Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  storeA: { id: 'ds-store-a', email: 'ds-store-a@example.com', name: 'DS Store A', role: 'INVENTORY_MANAGER', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('damaged stock register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;
  let ensureBs: (db: any, dates: string[]) => Promise<Map<string, string>>;

  const read = (query: string, token?: string) => {
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : {};
    return fetch(`http://127.0.0.1:${port}/api/damaged-stock/register${query ? `?${query}` : ''}`, { headers })
      .then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) as any }));
  };

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Damage Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Damage Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('ds-fy', 'DSFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price, selling_price, min_reorder_level)
       VALUES ($1, 'DS-SKU-1', 'DS Router', 'CPE', 'Product Item', 'Pcs', 100, 150, 5),
              ($2, 'DS-SKU-2', 'DS ONU', 'CPE', 'Product Item', 'Pcs', 50, 80, 5),
              ($3, 'DS-SKU-3', 'DS Cable', 'Cable', 'Product Item', 'Mtr', 10, 20, 5),
              ($4, 'DS-SKU-4', 'DS Splitter', 'CPE', 'Product Item', 'Pcs', 20, 30, 5)`,
      [P1, P2, P3, P4]
    );
    await db.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty)
       VALUES ('ds-stock-a1', $1, $3, 120, 2),
              ('ds-stock-a2', $2, $3, 47, 0),
              ('ds-stock-b1', $1, $4, 10, 0),
              ('ds-stock-a3', $5, $3, 5, 0)`,
      [P1, P2, BR_A, BR_B, P3]
    );
    const movement = async (id: string, dateAD: string, branch: string, product: string, changeType: string, changed: number) => {
      await db.query(
        `INSERT INTO transaction_logs
           (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type,
            quantity_before, quantity_changed, quantity_after, unit_cost, timestamp_ad, timestamp_bs)
         VALUES ($1, $1, $2, 'DS-SKU', 'DS Item', $3, $4, 0, $5, $5, 100, $6::timestamptz, $7)`,
        [id, product, branch, changeType, changed, `${dateAD}T09:00:00Z`, `${dateAD} BS`]
      );
    };
    // A receipt inside the anchored month, and the damage that leaves 2 damaged
    // on hand only AFTER that month has closed.
    await movement('ds-m1', '2026-08-05', BR_A, P1, 'INBOUND_PO', 30);
    await movement('ds-m2', '2026-11-20', BR_A, P1, 'DAMAGE', -2);

    const damage = async (
      id: string,
      product: string,
      branch: string,
      qty: number,
      dateAD: string,
      status: string
    ) => {
      await db.query(
        `INSERT INTO damage_records
           (id, damage_reference, product_id, branch_id, quantity_damaged, unit_cost, total_cost,
            damage_date_ad, damage_date_bs, damage_reason, status, salvage_value, gl_account_code,
            write_off_loss, approved_by, notes, is_demo, created_by)
         VALUES ($1, $1, $2, $3, $4, 100, $5, $6::date, $7, 'PHYSICAL_DAMAGE', $8, 0,
                 'GL-5120 (Loss on Inventory Scrap & Write-off)', 0, 'DS Auditor', 'fixture', FALSE, 'fixture')`,
        [id, product, branch, qty, qty * 100, dateAD, `${dateAD} BS`, status]
      );
    };
    // Inside the anchored month.
    await damage('ds-d1', P1, BR_A, 3, '2026-08-05', 'IDENTIFIED');
    await damage('ds-d3', P2, BR_A, 1, '2026-08-12', 'UNDER_REVIEW');
    await damage('ds-d5', P1, BR_B, 4, '2026-08-11', 'IDENTIFIED');
    // Inside the quarter but after the month.
    await damage('ds-d4', P2, BR_A, 2, '2026-09-01', 'DISPOSED');
    // A product with NO stock row, damaged inside the quarter.
    await damage('ds-d6', P4, BR_A, 1, '2026-08-20', 'IDENTIFIED');
    // Inside the fiscal year but after the quarter.
    await damage('ds-d2', P1, BR_A, 2, '2026-11-20', 'DISPOSED');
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

  test('reports the damaged matrix of a BS month, quarter and fiscal year as the AD twin of its bounds', async () => {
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture damage dates');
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
    const shape = (row: any) => ({
      usableQty: row.usableQty,
      damagedOnHandQty: row.damagedOnHandQty,
      identifiedQty: row.identifiedQty,
      disposedQty: row.disposedQty,
    });

    // 1. BS MONTH.
    const byMonth = await read(`calendar=BS&bsMonth=${month}`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.capped, false);

    const adMonth = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.deepEqual(byMonth.json.rows, adMonth.json.rows, 'the BS month must report exactly its AD twin');

    // The month that contains 10 Aug is Shrawan (17 Jul - 16 Aug): the November
    // damage has not happened yet, so the pair is undamaged at the month end.
    assert.deepEqual(
      shape(pairOf(byMonth.json, P1, BR_A)),
      { usableQty: 122, damagedOnHandQty: 0, identifiedQty: 3, disposedQty: 0 },
      'the month reports the damage that existed on its last day, not today\'s'
    );
    assert.deepEqual(
      shape(pairOf(byMonth.json, P2, BR_A)),
      { usableQty: 47, damagedOnHandQty: 0, identifiedQty: 1, disposedQty: 0 }
    );
    assert.deepEqual(
      shape(pairOf(byMonth.json, P1, BR_B)),
      { usableQty: 10, damagedOnHandQty: 0, identifiedQty: 4, disposedQty: 0 },
      'branch isolation is visible in the row itself'
    );
    // A pair that holds stock but no damage is still listed, so the screen can
    // show a zero-damage SKU on request.
    assert.deepEqual(shape(pairOf(byMonth.json, P3, BR_A)), { usableQty: 5, damagedOnHandQty: 0, identifiedQty: 0, disposedQty: 0 });
    // A later damage record must not appear in an earlier window.
    assert.equal(pairOf(byMonth.json, P4, BR_A), undefined, 'a later damage record must not appear in an earlier window');
    assert.equal(byMonth.json.rows.length, 4);

    // 2. BS QUARTER — wider than the month, still its AD twin.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}`, tokens.super);
    assert.deepEqual(byQuarter.json.rows, adQuarter.json.rows, 'the BS quarter must report exactly its AD twin');
    assert.deepEqual(
      shape(pairOf(byQuarter.json, P2, BR_A)),
      { usableQty: 47, damagedOnHandQty: 0, identifiedQty: 1, disposedQty: 2 },
      'the quarter adds the disposal that happened after the month closed'
    );
    // The stock-less product appears in the window its damage record falls in.
    assert.deepEqual(
      shape(pairOf(byQuarter.json, P4, BR_A)),
      { usableQty: 0, damagedOnHandQty: 0, identifiedQty: 1, disposedQty: 0 }
    );
    assert.equal(byQuarter.json.rows.length, 5);

    // 3. BS FISCAL YEAR — every fixture record and movement is inside it, so the
    // pair carries the damaged stock it holds today.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}`, tokens.super);
    assert.deepEqual(byYear.json.rows, adYear.json.rows, 'the BS fiscal year must report exactly its AD twin');
    assert.deepEqual(
      shape(pairOf(byYear.json, P1, BR_A)),
      { usableQty: 120, damagedOnHandQty: 2, identifiedQty: 3, disposedQty: 2 }
    );
    assert.deepEqual(
      shape(pairOf(byYear.json, P2, BR_A)),
      { usableQty: 47, damagedOnHandQty: 0, identifiedQty: 1, disposedQty: 2 }
    );

    // The three windows really resolve to different days.
    const bounds = [byMonth, byQuarter, byYear].map((body) => `${body.json.window.fromAd}|${body.json.window.toAd}`);
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. Branch isolation: a branch account sees only its own branch.
    const own = await read(`calendar=BS&bsMonth=${month}`, tokens.storeA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual((own.json.rows || []).map((row: any) => row.branchId), [BR_A, BR_A, BR_A]);
    assert.equal(pairOf(own.json, P1, BR_A).identifiedQty, 3);
    const forbidden = await read(`calendar=BS&bsMonth=${month}&branchId=${BR_B}`, tokens.storeA);
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));

    // 5. A window nobody damaged in still reports the stock as of its last day.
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
      (quiet.json.rows || []).map((row: any) => [row.productId, row.branchId, row.usableQty, row.damagedOnHandQty, row.identifiedQty]),
      [[P1, BR_A, 120, 2, 0], [P1, BR_B, 10, 0, 0], [P2, BR_A, 47, 0, 0], [P3, BR_A, 5, 0, 0]],
      'a quiet window reports every pair at the quantity it held, with no damage activity'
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

    const anonymous = await fetch(`http://127.0.0.1:${port}/api/damaged-stock/register?from=2026-08-01&to=2026-08-31`);
    assert.equal(anonymous.status, 401);
  });
});
