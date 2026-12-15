/**
 * Warranty coverage register — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each list EXACTLY the rows
 *     of their AD twin, with the filtered total and the three state counts (the
 *     register's KPI cards) computed over the same days;
 *   - the window owns the SELECTION and the STATE: rows are the coverages whose
 *     warranty START falls inside the window, and the state pill
 *     (Valid / Expiring soon / Expired / Returned) plus `daysRemaining` are read
 *     AS OF the window's last day — one coverage is expiring at its month's end
 *     and expired at its quarter's end;
 *   - the three windows really have different bounds, so a preset cannot
 *     resolve to a default and still pass;
 *   - the `all=1` CSV walk reads the same window, counts included;
 *   - a window no coverage started in lists nothing and counts nothing;
 *   - the status / coverage-type filters stay server filters INSIDE the window;
 *   - a branch account sees only its own coverages and a forged branch is 403;
 *   - a bare, unseeded, conflicting or malformed period is a coded 400, never
 *     an unbounded register.
 *
 * Real Express app + real PostgreSQL: the throwaway database is built from the
 * project schema, so the shared resolver reads the same `bs_months` rows a live
 * install has.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_warranty_register_window_test';
const BR_A = 'WRBRA';
const BR_B = 'WRBRB';
/** The month the fixture coverages start in. */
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
  super: { id: 'wr-super', email: 'wr-super@example.com', name: 'WR Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  frontdeskA: { id: 'wr-frontdesk-a', email: 'wr-frontdesk-a@example.com', name: 'WR Front Desk A', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  accountant: { id: 'wr-accountant', email: 'wr-accountant@example.com', name: 'WR Accountant', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('warranty register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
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

  const read = (coverageType: string, query: string, token?: string) =>
    request(`/api/warranties/register?coverageType=${coverageType}${query ? `&${query}` : ''}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Warranty Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Warranty Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('wr-fy', 'WRFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    const coverage = async (f: {
      id: string;
      serial: string;
      start: string;
      end: string;
      branch: string;
      type?: 'VENDOR' | 'SELLER';
      current?: boolean;
      retiredReason?: string | null;
      retiredRef?: string | null;
    }) => {
      await db.query(
        `INSERT INTO warranty_coverages
           (id, coverage_type, item_category, product_name, serial_number, branch_id, party_name,
            source_type, source_id, source_number, start_date_ad, start_date_bs, end_date_ad, end_date_bs,
            term_months, start_basis, is_current, retired_reason, retired_ref, is_demo)
         VALUES ($1, $2, 'CPE', 'ONU Device', $3, $4, 'WR Party', 'PURCHASE', $5, $6,
                 ($7::text)::date, $7::text, ($8::text)::date, $8::text, 0, 'MANUAL', $9, $10, $11, FALSE)`,
        [
          f.id,
          f.type || 'VENDOR',
          f.serial,
          f.branch,
          `src-${f.id}`,
          `DOC-${f.id}`,
          f.start,
          f.end,
          f.current !== false,
          f.retiredReason || null,
          f.retiredRef || null,
        ]
      );
    };
    // The anchored month (BS 2083-04): two coverages, two different states at
    // that month's end (16 Aug 2026).
    await coverage({ id: 'wr-v1', serial: 'WR-SN-1', start: ANCHOR, end: '2027-08-10', branch: BR_A });
    // Ends 1 Sep 2026: EXPIRING_SOON at the month's end, EXPIRED at the
    // quarter's end and at the fiscal year's end.
    await coverage({ id: 'wr-v2', serial: 'WR-SN-2', start: '2026-08-12', end: '2026-09-01', branch: BR_A });
    // Still inside BS Q1, in the other branch, expired by the quarter's end.
    await coverage({ id: 'wr-v3', serial: 'WR-SN-3', start: '2026-09-05', end: '2026-09-20', branch: BR_B });
    // Starts ON the quarter's last day (17 Oct 2026): the window end is inclusive.
    await coverage({ id: 'wr-v4', serial: 'WR-SN-4', start: '2026-10-17', end: '2027-10-17', branch: BR_A });
    // A later month: inside the fiscal year only.
    await coverage({ id: 'wr-v5', serial: 'WR-SN-5', start: '2027-02-10', end: '2028-02-10', branch: BR_A });
    // Started before the fiscal year: never listed in these windows.
    await coverage({ id: 'wr-v6', serial: 'WR-SN-6', start: '2025-01-15', end: '2026-01-15', branch: BR_A });
    // Retired: shown only under the Returned filter, never in the current list.
    await coverage({
      id: 'wr-r1',
      serial: 'WR-SN-7',
      start: '2026-08-11',
      end: '2027-08-11',
      branch: BR_A,
      current: false,
      retiredReason: 'PURCHASE_RETURN',
      retiredRef: 'PR-1',
    });
    // The seller side: same start, other coverage type.
    await coverage({ id: 'wr-s1', serial: 'WR-SN-10', start: ANCHOR, end: '2027-08-10', branch: BR_A, type: 'SELLER' });
    // Every vendor fixture shares ONE created_at with a sub-millisecond part,
    // so the cursor walk pages through a tie the millisecond text cursor cannot
    // separate on its own: a plain created_at compare would drop rows between
    // the pages (the lost-row failure seen on a fast CI runner).
    await db.query(
      `UPDATE warranty_coverages SET created_at = '2026-08-01T00:00:00.123456Z' WHERE id LIKE 'wr-v%'`
    );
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

    const matrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    matrix['warranty-view'] = { ...matrix['warranty-view'], ACCOUNTANT: false };
    setPermissionMatrix(matrix);

    tokens = Object.fromEntries(
      Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
    ) as Record<keyof typeof USERS, string>;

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
    // Seed the bundled BS calendar for the fixture's fiscal year, so the month
    // dimension is a complete Shrawan-to-Ashad set rather than a few days.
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture coverages');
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

    const rowsOf = (body: any) => (body.items || []).map((row: any) => row.serialNumber).sort();
    const rowOf = (body: any, serial: string) => (body.items || []).find((row: any) => row.serialNumber === serial);
    const countsOf = (body: any) => ({
      total: body.counts.total,
      valid: body.counts.valid,
      expiring: body.counts.expiring,
      expired: body.counts.expired,
    });

    // 1. BS MONTH — the month's own bounds, its AD twin's rows, and counts
    //    that belong to the same window.
    const byMonth = await read('VENDOR', `calendar=BS&bsMonth=${month}&limit=50`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.window.bsMonth, monthRow.bsMonth);
    assert.match(String(byMonth.json.window.label), /BS/);
    const adMonth = await read('VENDOR', `from=${monthRow.adFrom}&to=${monthRow.adTo}&limit=50`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.equal(adMonth.json.window.calendar, 'AD');
    assert.deepEqual(byMonth.json.items, adMonth.json.items, 'the BS month must list its AD twin rows, state included');
    assert.deepEqual(byMonth.json.counts, adMonth.json.counts);
    assert.equal(byMonth.json.totalItems, adMonth.json.totalItems);
    // The August coverage, state read AT the month's end (16 Aug 2026):
    // ends 1 Sep => within 30 days => expiring soon.
    assert.deepEqual(rowsOf(byMonth.json), ['WR-SN-1', 'WR-SN-2']);
    assert.equal(rowOf(byMonth.json, 'WR-SN-1').warrantyState, 'VALID');
    assert.equal(rowOf(byMonth.json, 'WR-SN-2').warrantyState, 'EXPIRING_SOON');
    assert.equal(rowOf(byMonth.json, 'WR-SN-2').daysRemaining, 16);
    assert.deepEqual(countsOf(byMonth.json), { total: 2, valid: 1, expiring: 1, expired: 0 });
    assert.equal(byMonth.json.totalItems, 2);

    // 2. BS QUARTER — an AD twin again, wider than the month, and the state
    //    moves with the window: WR-SN-2 and WR-SN-3 are expired by 17 Oct.
    const byQuarter = await read('VENDOR', `calendar=BS&bsQuarter=${quarter}&limit=50`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read('VENDOR', `from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}&limit=50`, tokens.super);
    assert.deepEqual(byQuarter.json.items, adQuarter.json.items, 'the BS quarter must list its AD twin rows, state included');
    assert.deepEqual(byQuarter.json.counts, adQuarter.json.counts);
    assert.deepEqual(rowsOf(byQuarter.json), ['WR-SN-1', 'WR-SN-2', 'WR-SN-3', 'WR-SN-4']);
    assert.equal(rowOf(byQuarter.json, 'WR-SN-2').warrantyState, 'EXPIRED');
    assert.equal(rowOf(byQuarter.json, 'WR-SN-3').warrantyState, 'EXPIRED');
    assert.equal(rowOf(byQuarter.json, 'WR-SN-1').warrantyState, 'VALID');
    assert.equal(rowOf(byQuarter.json, 'WR-SN-4').warrantyState, 'VALID');
    assert.deepEqual(countsOf(byQuarter.json), { total: 4, valid: 2, expiring: 0, expired: 2 });

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read('VENDOR', `calendar=BS&bsFiscalYear=${monthRow.fiscalYear}&limit=50`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read('VENDOR', `from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}&limit=50`, tokens.super);
    assert.deepEqual(byYear.json.items, adYear.json.items, 'the BS fiscal year must list its AD twin rows, state included');
    assert.deepEqual(byYear.json.counts, adYear.json.counts);
    assert.deepEqual(rowsOf(byYear.json), ['WR-SN-1', 'WR-SN-2', 'WR-SN-3', 'WR-SN-4', 'WR-SN-5']);
    // At 16 Jul 2027: WR-SN-1 ends 10 Aug => within 30 days => expiring soon.
    assert.equal(rowOf(byYear.json, 'WR-SN-1').warrantyState, 'EXPIRING_SOON');
    assert.equal(rowOf(byYear.json, 'WR-SN-5').warrantyState, 'VALID');
    assert.deepEqual(countsOf(byYear.json), { total: 5, valid: 2, expiring: 1, expired: 2 });
    // The retired row and the seller row are not in the current vendor list.
    assert.equal(rowOf(byYear.json, 'WR-SN-7'), undefined, 'a retired coverage stays out of the current list');
    assert.equal(rowOf(byYear.json, 'WR-SN-10'), undefined, 'the seller side is a different coverage type');
    assert.equal(rowOf(byYear.json, 'WR-SN-6'), undefined, 'a coverage started before the window is not listed');

    // The three windows really read different days, so a preset cannot resolve
    // to a default and still pass.
    const bounds = [byMonth, byQuarter, byYear].map(
      (body) => `${body.json.window.fromAd}|${body.json.window.toAd}`
    );
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. CSV WALK — `all=1` reads the same window, rows, counts and window.
    const csvMonth = await read('VENDOR', `calendar=BS&bsMonth=${month}&all=1`, tokens.super);
    assert.equal(csvMonth.status, 200, JSON.stringify(csvMonth.json));
    assert.deepEqual(
      (csvMonth.json.data || []).map((row: any) => row.serialNumber).sort(),
      rowsOf(byMonth.json),
      'the export walks the same window as the list'
    );
    assert.deepEqual(csvMonth.json.counts, byMonth.json.counts);
    assert.equal(csvMonth.json.totalItems, byMonth.json.totalItems);
    assert.equal(csvMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(csvMonth.json.window.toAd, monthRow.adTo);

    // 5. A window no coverage started in lists nothing and counts nothing.
    const emptyMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        ['2026-12-15']
      )
    ).rows[0];
    const away = await read(
      'VENDOR',
      `calendar=BS&bsMonth=${emptyMonth.bsYear}-${String(emptyMonth.bsMonth).padStart(2, '0')}&limit=50`,
      tokens.super
    );
    assert.equal(away.status, 200, JSON.stringify(away.json));
    assert.deepEqual(away.json.items, []);
    assert.equal(away.json.totalItems, 0);
    assert.deepEqual(countsOf(away.json), { total: 0, valid: 0, expiring: 0, expired: 0 });

    // 6. The status filter stays a server filter INSIDE the window: the list
    //    narrows, the KPI counts still describe the whole window.
    const expiredQuarter = await read('VENDOR', `calendar=BS&bsQuarter=${quarter}&status=EXPIRED&limit=50`, tokens.super);
    assert.equal(expiredQuarter.status, 200, JSON.stringify(expiredQuarter.json));
    assert.deepEqual(rowsOf(expiredQuarter.json), ['WR-SN-2', 'WR-SN-3']);
    assert.equal(expiredQuarter.json.totalItems, 2);
    assert.deepEqual(countsOf(expiredQuarter.json), { total: 4, valid: 2, expiring: 0, expired: 2 });

    // 7. The Returned filter reads the retired population inside the window.
    const returnedMonth = await read('VENDOR', `calendar=BS&bsMonth=${month}&status=RETURNED&limit=50`, tokens.super);
    assert.equal(returnedMonth.status, 200, JSON.stringify(returnedMonth.json));
    assert.deepEqual(rowsOf(returnedMonth.json), ['WR-SN-7']);
    assert.equal(rowOf(returnedMonth.json, 'WR-SN-7').warrantyState, 'RETURNED');
    assert.equal(countsOf(returnedMonth.json).total, 1);
    assert.equal(countsOf(returnedMonth.json).valid, 0, 'a retired row is never counted as valid');

    // 8. The seller side is its own coverage type over the same window.
    const sellerMonth = await read('SELLER', `calendar=BS&bsMonth=${month}&limit=50`, tokens.super);
    assert.equal(sellerMonth.status, 200, JSON.stringify(sellerMonth.json));
    assert.deepEqual(rowsOf(sellerMonth.json), ['WR-SN-10']);
    assert.deepEqual(countsOf(sellerMonth.json), { total: 1, valid: 1, expiring: 0, expired: 0 });

    // 9. The cursor walk stays inside the window and loses no row.
    const firstPage = await read('VENDOR', `calendar=BS&bsQuarter=${quarter}&limit=2`, tokens.super);
    assert.equal(firstPage.status, 200, JSON.stringify(firstPage.json));
    assert.equal(firstPage.json.items.length, 2);
    assert.equal(firstPage.json.hasMore, true);
    assert.ok(firstPage.json.nextCursor, 'a truncated page must carry the next cursor');
    const secondPage = await read(
      'VENDOR',
      `calendar=BS&bsQuarter=${quarter}&limit=2&cursor=${encodeURIComponent(firstPage.json.nextCursor)}`,
      tokens.super
    );
    assert.equal(secondPage.status, 200, JSON.stringify(secondPage.json));
    assert.equal(secondPage.json.hasMore, false);
    assert.deepEqual(
      [...firstPage.json.items, ...secondPage.json.items].map((row: any) => row.serialNumber).sort(),
      rowsOf(byQuarter.json),
      'both cursor pages together are the quarter list'
    );
    assert.equal(secondPage.json.totalItems, 4);

    // 10. A branch account sees its own rows inside the same window.
    const own = await read('VENDOR', `calendar=BS&bsQuarter=${quarter}&limit=50`, tokens.frontdeskA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual(rowsOf(own.json), ['WR-SN-1', 'WR-SN-2', 'WR-SN-4']);
    assert.deepEqual(countsOf(own.json), { total: 3, valid: 2, expiring: 0, expired: 1 });

    const forged = await read('VENDOR', `calendar=BS&bsQuarter=${quarter}&branchId=${BR_B}&limit=50`, tokens.frontdeskA);
    assert.equal(forged.status, 403, JSON.stringify(forged.json));
  });

  test('refuses a bare, unseeded, conflicting or malformed period with the coded error', async () => {
    const bare = await read('VENDOR', 'limit=25', tokens.super);
    assert.equal(bare.status, 400, JSON.stringify(bare.json));
    assert.equal(bare.json.code, 'EMPTY_WINDOW');

    const noParams = await read('VENDOR', '', tokens.super);
    assert.equal(noParams.status, 400, JSON.stringify(noParams.json));
    assert.equal(noParams.json.code, 'EMPTY_WINDOW');

    const noType = await request('/api/warranties/register?calendar=BS&bsMonth=2083-04&limit=25', tokens.super);
    assert.equal(noType.status, 400, JSON.stringify(noType.json));
    assert.equal(noType.json.code, 'INVALID_COVERAGE_TYPE');

    const badType = await read('BOGUS', 'calendar=BS&bsMonth=2083-04&limit=25', tokens.super);
    assert.equal(badType.status, 400, JSON.stringify(badType.json));
    assert.equal(badType.json.code, 'INVALID_COVERAGE_TYPE');

    const unseeded = await read('VENDOR', 'calendar=BS&bsMonth=2050-01&limit=25', tokens.super);
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const unseededQuarter = await read('VENDOR', 'calendar=BS&bsQuarter=2050-Q2&limit=25', tokens.super);
    assert.equal(unseededQuarter.status, 400, JSON.stringify(unseededQuarter.json));
    assert.equal(unseededQuarter.json.code, 'BS_PERIOD_NOT_SEEDED');

    const monthRow = (
      await throwaway!.pool.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth", ad_end_date::text AS "adTo"
           FROM bs_months WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        [ANCHOR]
      )
    ).rows[0];
    const month = `${monthRow.bsYear}-${String(monthRow.bsMonth).padStart(2, '0')}`;
    const conflicting = await read('VENDOR', `calendar=BS&bsMonth=${month}&to=${monthRow.adTo}&limit=25`, tokens.super);
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const malformed = await read('VENDOR', 'calendar=BS&bsMonth=2083-13&limit=25', tokens.super);
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');

    const badCursor = await read(
      'VENDOR',
      `from=${monthRow.adTo.slice(0, 8)}01&to=${monthRow.adTo}&limit=25&cursor=not-a-cursor`,
      tokens.super
    );
    assert.equal(badCursor.status, 400, JSON.stringify(badCursor.json));
    assert.equal(badCursor.json.code, 'INVALID_CURSOR');

    assert.equal((await read('VENDOR', 'from=2026-08-01&to=2026-08-31&limit=25')).status, 401);

    // The permission matrix: a role without `warranty-view` is refused.
    const noView = await read('VENDOR', `from=2026-08-01&to=2026-08-31&limit=25`, tokens.accountant);
    assert.equal(noView.status, 403, JSON.stringify(noView.json));
  });
});
