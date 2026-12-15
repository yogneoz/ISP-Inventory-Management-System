/**
 * Physical Stock Audit — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each return EXACTLY the
 *     rows and audits of their AD twin;
 *   - the book quantity is AS OF the window end: the authoritative stock
 *     baseline minus every movement after the window's last day;
 *   - the counted quantity comes from the latest PENDING/APPROVED audit
 *     submission INSIDE the window, and an uncounted pair matches its book;
 *   - a rejected or cancelled submission inside the window never moves the
 *     count, and an audit on a product with no stock row still appears;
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

const TEST_DB = 'inventory_stock_audit_window_test';
const BR_A = 'SABRA';
const BR_B = 'SABRB';
const P1 = 'sa-prod-1';
const P2 = 'sa-prod-2';
const P3 = 'sa-prod-3';
const P4 = 'sa-prod-4';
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
  super: { id: 'sa-super', email: 'sa-super@example.com', name: 'SA Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  storeA: { id: 'sa-store-a', email: 'sa-store-a@example.com', name: 'SA Store A', role: 'INVENTORY_MANAGER', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('stock audit register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;
  let ensureBs: (db: any, dates: string[]) => Promise<Map<string, string>>;

  const read = (query: string, token?: string) => {
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : {};
    return fetch(`http://127.0.0.1:${port}/api/stock-audit/register${query ? `?${query}` : ''}`, { headers })
      .then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) as any }));
  };

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Audit Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Audit Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('sa-fy', 'SAFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price, selling_price, min_reorder_level)
       VALUES ($1, 'SA-SKU-1', 'SA Router', 'CPE', 'Product Item', 'Pcs', 100, 150, 5),
              ($2, 'SA-SKU-2', 'SA ONU', 'CPE', 'Product Item', 'Pcs', 50, 80, 5),
              ($3, 'SA-SKU-3', 'SA Cable', 'Cable', 'Product Item', 'Mtr', 10, 20, 5),
              ($4, 'SA-SKU-4', 'SA Splitter', 'CPE', 'Product Item', 'Pcs', 20, 30, 5)`,
      [P1, P2, P3, P4]
    );
    await db.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty)
       VALUES ('sa-stock-a1', $1, $3, 120, 0),
              ('sa-stock-a2', $2, $3, 47, 0),
              ('sa-stock-b1', $1, $4, 10, 0),
              ('sa-stock-a3', $5, $3, 5, 0)`,
      [P1, P2, BR_A, BR_B, P3]
    );
    const movement = async (id: string, dateAD: string, branch: string, product: string, changeType: string, changed: number) => {
      await db.query(
        `INSERT INTO transaction_logs
           (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type,
            quantity_before, quantity_changed, quantity_after, unit_cost, timestamp_ad, timestamp_bs)
         VALUES ($1, $1, $2, 'SA-SKU', 'SA Item', $3, $4, 0, $5, $5, 100, $6::timestamptz, $7)`,
        [id, product, branch, changeType, changed, `${dateAD}T09:00:00Z`, `${dateAD} BS`]
      );
    };
    // A receipt inside the anchored month, a damage inside it, and a dispatch
    // that lands AFTER the quarter has closed (inside the fiscal year only).
    await movement('sa-m1', '2026-08-05', BR_A, P1, 'INBOUND_PO', 30);
    await movement('sa-m2', '2026-10-20', BR_A, P1, 'SALES_INVOICE', -5);
    await movement('sa-m3', '2026-08-12', BR_A, P2, 'DAMAGE', -2);

    const audit = async (
      id: string,
      branch: string,
      requestedAtAD: string,
      status: string,
      ref: string,
      items: Array<{ productId: string; countedQty: number }>
    ) => {
      const auditData = {
        auditRefNumber: ref,
        branchId: branch,
        discrepancyCount: items.length,
        varianceItems: items,
      };
      await db.query(
        `INSERT INTO approval_requests
           (id, request_number, type, branch_id, branch_name, reason, status, requested_at_ad,
            requested_at_bs, requested_by_email, requested_by_name, requested_by_role, audit_data, is_demo)
         VALUES ($1, $1, 'STOCK_AUDIT_RECONCILIATION', $2, $3, 'fixture audit', $4, $5::timestamptz,
                 $6, 'fixture@example.com', 'Fixture Auditor', 'INVENTORY_MANAGER', $7::jsonb, FALSE)`,
        [id, branch, `Branch ${branch}`, status, `${requestedAtAD}T09:00:00Z`, `${requestedAtAD} BS`, JSON.stringify(auditData)]
      );
    };
    // Inside the anchored month (branch A).
    await audit('sa-req-1', BR_A, '2026-08-10', 'PENDING', 'AUD-1', [
      { productId: P1, countedQty: 120 },
      { productId: P2, countedQty: 50 },
    ]);
    // Inside the quarter, after the month closed.
    await audit('sa-req-2', BR_A, '2026-09-05', 'APPROVED', 'AUD-2', [{ productId: P1, countedQty: 130 }]);
    // Rejected inside the month: never moves the count.
    await audit('sa-req-3', BR_B, '2026-08-11', 'REJECTED', 'AUD-3', [{ productId: P1, countedQty: 99 }]);
    // Inside the fiscal year only, on a product with NO stock row.
    await audit('sa-req-4', BR_B, '2026-11-20', 'APPROVED', 'AUD-4', [{ productId: P4, countedQty: 4 }]);
    // Late in the fiscal year (1 Feb 2027, inside the FY that ends 16 Jul): it
    // becomes the latest count for P3.
    await audit('sa-req-5', BR_A, '2027-02-01', 'APPROVED', 'AUD-5', [{ productId: P3, countedQty: 1 }]);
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

  test('reports the audit matrix of a BS month, quarter and fiscal year as the AD twin of its bounds', async () => {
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture audit dates');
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
      bookQty: row.bookQty,
      countedQty: row.countedQty,
      varianceQty: row.varianceQty,
      audited: row.audited,
      requestCount: row.requestCount,
    });
    const auditIds = (body: any) => (body.audits || []).map((a: any) => a.id).sort();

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
    assert.deepEqual(byMonth.json.audits, adMonth.json.audits, 'the BS month must list the same audit submissions');

    // The month that contains 10 Aug is Shrawan (17 Jul - 16 Aug): the October
    // dispatch has not happened yet, so the book is 120 - (-5) = 125.
    assert.deepEqual(
      shape(pairOf(byMonth.json, P1, BR_A)),
      { bookQty: 125, countedQty: 120, varianceQty: -5, audited: true, requestCount: 1 },
      'the month reports the book at its last day against the audit inside it'
    );
    assert.equal(pairOf(byMonth.json, P1, BR_A).lastRequestedAtAd, '2026-08-10');
    // The August damage (12 Aug) is INSIDE the month, so the book already
    // carries it: 47, not 49.
    assert.deepEqual(
      shape(pairOf(byMonth.json, P2, BR_A)),
      { bookQty: 47, countedQty: 50, varianceQty: 3, audited: true, requestCount: 1 }
    );
    // A branch with no counted submission inside the window matches its book;
    // the REJECTED submission inside the month never moves the count.
    assert.deepEqual(
      shape(pairOf(byMonth.json, P1, BR_B)),
      { bookQty: 10, countedQty: 10, varianceQty: 0, audited: false, requestCount: 0 }
    );
    assert.deepEqual(
      shape(pairOf(byMonth.json, P3, BR_A)),
      { bookQty: 5, countedQty: 5, varianceQty: 0, audited: false, requestCount: 1 }
    );
    assert.equal(pairOf(byMonth.json, P4, BR_B), undefined, 'a later audit must not appear in an earlier window');
    assert.equal(byMonth.json.rows.length, 4);
    assert.deepEqual(auditIds(byMonth.json), ['sa-req-1']);

    // 2. BS QUARTER — wider than the month, still its AD twin.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}`, tokens.super);
    assert.deepEqual(byQuarter.json.rows, adQuarter.json.rows, 'the BS quarter must report exactly its AD twin');
    assert.deepEqual(auditIds(byQuarter.json), ['sa-req-1', 'sa-req-2']);
    // The September audit is now the latest count for P1; P2 keeps the August one.
    assert.deepEqual(
      shape(pairOf(byQuarter.json, P1, BR_A)),
      { bookQty: 125, countedQty: 130, varianceQty: 5, audited: true, requestCount: 2 }
    );
    assert.equal(pairOf(byQuarter.json, P1, BR_A).lastRequestedAtAd, '2026-09-05');
    assert.deepEqual(
      shape(pairOf(byQuarter.json, P2, BR_A)),
      { bookQty: 47, countedQty: 50, varianceQty: 3, audited: true, requestCount: 2 }
    );
    assert.equal(byQuarter.json.rows.length, 4);

    // 3. BS FISCAL YEAR — the October dispatch is now outside the book window,
    // so the book is today's 120, and the November audit on a stock-less
    // product appears.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}`, tokens.super);
    assert.deepEqual(byYear.json.rows, adYear.json.rows, 'the BS fiscal year must report exactly its AD twin');
    assert.deepEqual(auditIds(byYear.json), ['sa-req-1', 'sa-req-2', 'sa-req-4', 'sa-req-5']);
    assert.deepEqual(
      shape(pairOf(byYear.json, P1, BR_A)),
      { bookQty: 120, countedQty: 130, varianceQty: 10, audited: true, requestCount: 3 },
      'the fiscal year books the stock as of its last day against the latest audit inside it'
    );
    assert.deepEqual(
      shape(pairOf(byYear.json, P2, BR_A)),
      { bookQty: 47, countedQty: 50, varianceQty: 3, audited: true, requestCount: 3 }
    );
    // The February 2027 audit counts P3 at 1 against its book of 5.
    assert.deepEqual(
      shape(pairOf(byYear.json, P3, BR_A)),
      { bookQty: 5, countedQty: 1, varianceQty: -4, audited: true, requestCount: 3 }
    );
    // Branch B's November audit: P1 is uncounted there, P4 has no stock row.
    assert.deepEqual(
      shape(pairOf(byYear.json, P1, BR_B)),
      { bookQty: 10, countedQty: 10, varianceQty: 0, audited: false, requestCount: 1 }
    );
    assert.equal(pairOf(byYear.json, P1, BR_B).lastRequestedAtAd, '2026-11-20');
    assert.deepEqual(
      shape(pairOf(byYear.json, P4, BR_B)),
      { bookQty: 0, countedQty: 4, varianceQty: 4, audited: true, requestCount: 1 }
    );
    assert.equal(byYear.json.rows.length, 5);

    // The three windows really resolve to different days.
    const bounds = [byMonth, byQuarter, byYear].map((body) => `${body.json.window.fromAd}|${body.json.window.toAd}`);
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. Branch isolation: a branch account sees only its own branch.
    const own = await read(`calendar=BS&bsMonth=${month}`, tokens.storeA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual((own.json.rows || []).map((row: any) => row.branchId), [BR_A, BR_A, BR_A]);
    assert.deepEqual(auditIds(own.json), ['sa-req-1']);
    const forbidden = await read(`calendar=BS&bsMonth=${month}&branchId=${BR_B}`, tokens.storeA);
    assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));

    // 5. A window nobody audited in still books the stock as of its last day.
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
      (quiet.json.rows || []).map((row: any) => [row.productId, row.branchId, row.bookQty, row.countedQty, row.audited]),
      [
        [P1, BR_A, 120, 120, false],
        [P1, BR_B, 10, 10, false],
        [P2, BR_A, 47, 47, false],
        [P3, BR_A, 5, 5, false],
      ],
      'a quiet window books every pair and counts it as its book'
    );
    assert.deepEqual(quiet.json.audits, [], 'a quiet window lists no audit submission');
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

    const anonymous = await fetch(`http://127.0.0.1:${port}/api/stock-audit/register?from=2026-08-01&to=2026-08-31`);
    assert.equal(anonymous.status, 401);
  });
});
