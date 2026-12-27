/**
 * Stock Movement Ledger — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each return EXACTLY the
 *     rows, the opening balances and the window totals of their AD twin;
 *   - opening balances come from the server for the WHOLE window (stock on hand
 *     minus every later movement), so a keyset page cannot move them;
 *   - a branch account sees only its own branch's rows and balances;
 *   - a window with no movements lists nothing;
 *   - a bare, unseeded, conflicting or malformed period is a coded 400, never an
 *     unbounded read.
 *
 * Real Express app + real PostgreSQL: the database is built from the project
 * schema, so the shared resolver reads the same `bs_months` rows production has.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_movement_register_window_test';
const BR_A = 'SMRBRA';
const BR_B = 'SMRBRB';
const P1 = 'smr-prod-1';
const P2 = 'smr-prod-2';
/** The month the fixture movements sit in, and a later quarter's last day. */
const ANCHOR = '2026-08-10';
const QUARTER_END = '2026-10-17';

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
  super: { id: 'smr-super', email: 'smr-super@example.com', name: 'SMR Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  storeA: { id: 'smr-store-a', email: 'smr-store-a@example.com', name: 'SMR Store A', role: 'INVENTORY_MANAGER', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('stock movement register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;
  let ensureBs: (db: any, dates: string[]) => Promise<Map<string, string>>;

  async function request(pathName: string, token?: string) {
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : {};
    const res = await fetch('http://127.0.0.1:' + port + pathName, { headers });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  const read = (query: string, token?: string) =>
    request(`/api/stock-movements/register${query ? `?${query}` : ''}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Movement Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Movement Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('smr-fy', 'SMRFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price)
       VALUES ($1, 'SMR-SKU-1', 'SMR Router', 'CPE', 'Product Item', 'Pcs', 100),
              ($2, 'SMR-SKU-2', 'SMR ONU', 'CPE', 'Product Item', 'Pcs', 50)`,
      [P1, P2]
    );
    // The authoritative baseline the ledger reconciles to.
    await db.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand)
       VALUES ('smr-stock-a1', $1, $3, 120),
              ('smr-stock-a2', $2, $3, 47),
              ('smr-stock-b1', $1, $4, 10)`,
      [P1, P2, BR_A, BR_B]
    );
    const movement = async (
      id: string, dateAD: string, branch: string, product: string, changeType: string, changed: number
    ) => {
      await db.query(
        `INSERT INTO transaction_logs
           (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type,
            quantity_before, quantity_changed, quantity_after, unit_cost, timestamp_ad, timestamp_bs)
         VALUES ($1, $1, $2, 'SMR-SKU', 'SMR Item', $3, $4, 0, $5, $5, 100, $6::timestamptz, $7)`,
        [id, product, branch, changeType, changed, `${dateAD}T09:00:00Z`, `${dateAD} BS`]
      );
    };
    // Branch A: the anchored month's receipts, a later dispatch, the quarter's
    // last day, and one far month so the anchored month is not the whole year.
    await movement('smr-m1', ANCHOR, BR_A, P1, 'INBOUND_PO', 20);
    await movement('smr-m2', '2026-08-12', BR_A, P2, 'DAMAGE', -3);
    await movement('smr-m3', '2026-09-05', BR_A, P1, 'SALES_INVOICE', -5);
    await movement('smr-m4', QUARTER_END, BR_A, P1, 'INBOUND_PO', 15);
    await movement('smr-m5', '2027-02-10', BR_A, P1, 'SALES_INVOICE', -10);
    // Branch B: one receipt in the same month, so branch isolation is provable.
    await movement('smr-m6', '2026-08-11', BR_B, P1, 'INBOUND_PO', 4);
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

  test('reads a BS month, quarter and fiscal year as the AD twin of its resolved bounds', async () => {
    const dates: string[] = [];
    for (let day = new Date('2026-07-17T00:00:00Z'); day <= new Date('2027-07-16T00:00:00Z'); day.setUTCDate(day.getUTCDate() + 1)) {
      dates.push(day.toISOString().slice(0, 10));
    }
    const db = throwaway!.pool;
    await ensureBs(db, dates);
    await db.query('SELECT rebuild_bs_months()');

    const monthRow = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth", quarter,
                fiscal_year AS "fiscalYear", ad_date::text AS "adFrom",
                ad_end_date::text AS "adTo"
           FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        [ANCHOR]
      )
    ).rows[0];
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture movements');
    const month = `${monthRow.bsYear}-${String(monthRow.bsMonth).padStart(2, '0')}`;

    const quarterFirstYear = (
      await db.query(
        `SELECT MIN(bs_year)::int AS year FROM bs_months WHERE fiscal_year = $1 AND quarter = $2`,
        [monthRow.fiscalYear, monthRow.quarter]
      )
    ).rows[0].year;
    const quarter = `${quarterFirstYear}-${monthRow.quarter}`;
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

    const ids = (body: any) => (body.items || []).map((row: any) => row.id).sort();
    const openingOf = (body: any, productId: string) =>
      (body.opening || []).filter((row: any) => row.productId === productId)
        .reduce((sum: number, row: any) => sum + Number(row.openingQty || 0), 0);
    const totalsOf = (body: any, productId: string) =>
      (body.totals || []).filter((row: any) => row.productId === productId)
        .reduce((acc: any, row: any) => ({
          received: acc.received + Number(row.receivedQty || 0),
          delivered: acc.delivered + Number(row.deliveredQty || 0),
          damaged: acc.damaged + Number(row.damagedQty || 0),
        }), { received: 0, delivered: 0, damaged: 0 });

    // 1. BS MONTH — its own bounds, its AD twin's rows, openings and totals.
    const byMonth = await read(`calendar=BS&bsMonth=${month}&limit=200`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.match(String(byMonth.json.window.label), /BS/);
    const adMonth = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}&limit=200`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.deepEqual(ids(byMonth.json), ids(adMonth.json), 'the BS month must list its AD twin rows');
    assert.deepEqual(ids(byMonth.json), ['smr-m1', 'smr-m2', 'smr-m6']);
    assert.deepEqual(byMonth.json.opening, adMonth.json.opening, 'opening balances must equal the AD twin\'s');
    assert.deepEqual(byMonth.json.totals, adMonth.json.totals, 'window totals must equal the AD twin\'s');
    // P1 opens on its authoritative stock minus everything after the month:
    // branch A 120 - 20 = 100, branch B 10 - 4 = 6 (an ALL-branch read sums both).
    assert.equal(openingOf(byMonth.json, P1), 106, 'the month opens on stock minus later movements');
    assert.equal(openingOf(byMonth.json, P2), 50, 'a damage in the month opens at its pre-damage quantity');
    // Both branches are in scope for a super-admin read: A +20 and B +4.
    assert.deepEqual(totalsOf(byMonth.json, P1), { received: 24, delivered: 0, damaged: 0 });
    assert.deepEqual(totalsOf(byMonth.json, P2), { received: 0, delivered: 0, damaged: 3 });
    assert.equal(byMonth.json.totalItems, 3);

    // 2. BS QUARTER — an AD twin again, wider than the month.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}&limit=200`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}&limit=200`, tokens.super);
    assert.deepEqual(ids(byQuarter.json), ids(adQuarter.json), 'the BS quarter must list its AD twin rows');
    assert.deepEqual(ids(byQuarter.json), ['smr-m1', 'smr-m2', 'smr-m3', 'smr-m4', 'smr-m6']);
    assert.deepEqual(byQuarter.json.opening, adQuarter.json.opening);
    assert.deepEqual(totalsOf(byQuarter.json, P1), { received: 39, delivered: 5, damaged: 0 });

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}&limit=200`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}&limit=200`, tokens.super);
    assert.deepEqual(ids(byYear.json), ids(adYear.json), 'the BS fiscal year must list its AD twin rows');
    assert.equal(byYear.json.totalItems, 6);
    assert.deepEqual(byYear.json.opening, adYear.json.opening);

    // The three windows really read different days.
    const bounds = [byMonth, byQuarter, byYear].map(
      (body) => `${body.json.window.fromAd}|${body.json.window.toAd}`
    );
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. PAGING NEVER MOVES AN OPENING BALANCE: two one-row pages carry the
    //    same whole-window opening and totals as the unpaged read.
    const pageOne = await read(`calendar=BS&bsMonth=${month}&limit=1`, tokens.super);
    assert.equal(pageOne.status, 200, JSON.stringify(pageOne.json));
    assert.equal((pageOne.json.items || []).length, 1);
    assert.ok(pageOne.json.nextCursor, 'a one-row page must name the next cursor');
    const pageTwo = await read(
      `calendar=BS&bsMonth=${month}&limit=1&cursor=${encodeURIComponent(pageOne.json.nextCursor)}`,
      tokens.super
    );
    assert.equal(pageTwo.status, 200, JSON.stringify(pageTwo.json));
    assert.deepEqual(pageOne.json.opening, byMonth.json.opening, 'page 1 must not move an opening balance');
    assert.deepEqual(pageTwo.json.opening, byMonth.json.opening, 'page 2 must not move an opening balance');
    assert.deepEqual(pageOne.json.totals, byMonth.json.totals, 'page 1 totals are the window\'s, not the page\'s');

    // 5. CSV WALK — `all=1` reads the same window.
    const csvMonth = await read(`calendar=BS&bsMonth=${month}&all=1`, tokens.super);
    assert.equal(csvMonth.status, 200, JSON.stringify(csvMonth.json));
    assert.deepEqual(ids(csvMonth.json), ids(byMonth.json), 'the export walks the same window as the list');
    assert.deepEqual(csvMonth.json.opening, byMonth.json.opening);

    // 6. A window with no movements lists no rows and no totals.
    const emptyMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        ['2026-12-15']
      )
    ).rows[0];
    const away = await read(
      `calendar=BS&bsMonth=${emptyMonth.bsYear}-${String(emptyMonth.bsMonth).padStart(2, '0')}&limit=200`,
      tokens.super
    );
    assert.equal(away.status, 200, JSON.stringify(away.json));
    assert.deepEqual(away.json.items, []);
    assert.deepEqual(away.json.totals, []);
    assert.equal(away.json.totalItems, 0);

    // 7. A branch account sees only its own branch's rows and balances.
    const own = await read(`calendar=BS&bsMonth=${month}&limit=200`, tokens.storeA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual(ids(own.json), ['smr-m1', 'smr-m2']);
    assert.equal(openingOf(own.json, P1), 100, 'a branch account opens on its own branch only');
  });

  test('refuses a bare, unseeded, conflicting or malformed period with the coded error', async () => {
    const bare = await read('limit=25', tokens.super);
    assert.equal(bare.status, 400, JSON.stringify(bare.json));
    assert.equal(bare.json.code, 'EMPTY_WINDOW');

    const noParams = await read('', tokens.super);
    assert.equal(noParams.status, 400, JSON.stringify(noParams.json));
    assert.equal(noParams.json.code, 'EMPTY_WINDOW');

    const unseeded = await read('calendar=BS&bsMonth=2050-01&limit=25', tokens.super);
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
    const conflicting = await read(`calendar=BS&bsMonth=${month}&to=${monthRow.adTo}&limit=25`, tokens.super);
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const malformed = await read('calendar=BS&bsMonth=2083-13&limit=25', tokens.super);
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');

    const badCursor = await read(
      `from=2026-08-01&to=2026-08-31&limit=25&cursor=not-a-cursor`,
      tokens.super
    );
    assert.equal(badCursor.status, 400, JSON.stringify(badCursor.json));
    assert.equal(badCursor.json.code, 'INVALID_CURSOR');

    assert.equal((await read('from=2026-08-01&to=2026-08-31&limit=25')).status, 401);
  });

  test('a renamed item code shows the current master code in the ledger', async () => {
    const db = throwaway!.pool;
    await db.query("UPDATE products SET sku = 'SMR-RENAMED-1' WHERE id = $1", [P1]);

    const renamed = await read('from=2026-08-10&to=2026-08-12&limit=200', tokens.super);
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    const p1Rows = (renamed.json.items || []).filter((row: any) => row.productId === P1);
    assert.equal(p1Rows.length, 2, 'both P1 movements are in the read');
    for (const row of p1Rows) {
      assert.equal(row.productSku, 'SMR-RENAMED-1', 'a ledger row must show the current item code');
    }
    const p2Row = (renamed.json.items || []).find((row: any) => row.productId === P2);
    assert.equal(p2Row?.productSku, 'SMR-SKU-2', 'the current master code wins over the posting snapshot');
  });
});
