/**
 * Consumables issue register — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each list EXACTLY the rows
 *     of their AD twin, with the filtered total and the Logged / Reversed KPI
 *     counts computed over the same days;
 *   - the window owns the SELECTION and the STATUS: rows are the
 *     CONSUMABLE_ISSUE operations whose date falls inside the window, and the
 *     status pill (Logged / Reversed) is read AS OF the window's last day — an
 *     issue reversed after the month's end still reads Logged there and reads
 *     Reversed at the quarter's end;
 *   - the `.all=1` CSV walk reads the same window, counts and as-of status;
 *   - a window no issue was dated in lists nothing and counts nothing;
 *   - the status filter and search stay server filters INSIDE the window, and a
 *     non-consumable operation type is never listed;
 *   - a branch account sees only its own issues and a forged branch is 403;
 *   - the cursor walk loses no row even when every fixture shares one
 *     sub-millisecond created_at;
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
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_consumables_register_window_test';
const BR_A = 'CRBRA';
const BR_B = 'CRBRB';
/** The month the fixture issues are dated in. */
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
  super: { id: 'cr-super', email: 'cr-super@example.com', name: 'CR Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  frontdeskA: { id: 'cr-frontdesk-a', email: 'cr-frontdesk-a@example.com', name: 'CR Front Desk A', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('consumables register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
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
    request(`/api/consumables/register${query ? `?${query}` : ''}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Consumables Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Consumables Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('cr-fy', 'CRFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    const op = async (f: {
      id: string;
      date: string;
      branch: string;
      type?: string;
      status?: string;
      updatedAt?: string | null;
    }) => {
      await db.query(
        `INSERT INTO stock_operations
           (id, reference_number, type, branch_id, quantity_changed, reason, date_ad, date_bs,
            status, items, is_demo, updated_at)
         VALUES ($1, $2, $3, $4, -1, 'CR fixture', ($5::text)::date, '2083-04-25',
                 $6, '[]'::jsonb, FALSE, COALESCE(($7::text)::timestamptz, CURRENT_TIMESTAMP))`,
        [
          f.id,
          `CRP-${f.id}`,
          f.type || 'CONSUMABLE_ISSUE',
          f.branch,
          f.date,
          f.status || 'LOGGED',
          f.updatedAt || null,
        ]
      );
    };
    // Dated 10 Aug 2026, never reversed: Logged at every window end.
    await op({ id: 'cr-c1', date: ANCHOR, branch: BR_A });
    // Dated 12 Aug, reversed on 20 Aug (Kathmandu): still Logged at the BS
    // month's end (16 Aug), Reversed at the quarter's and the year's end.
    await op({ id: 'cr-c2', date: '2026-08-12', branch: BR_A, status: 'CANCELLED', updatedAt: '2026-08-20T10:00:07Z' });
    // Another branch, inside BS Q1 only.
    await op({ id: 'cr-c3', date: '2026-09-05', branch: BR_B });
    // Dated ON the quarter's last day (17 Oct 2026): the window end is inclusive.
    await op({ id: 'cr-c4', date: '2026-10-17', branch: BR_A });
    // A later month: inside the fiscal year only.
    await op({ id: 'cr-c5', date: '2027-02-10', branch: BR_A });
    // Dated before the fiscal year: never listed in these windows.
    await op({ id: 'cr-c6', date: '2025-01-15', branch: BR_A });
    // Reversed on 15 Aug, before the month's end: Reversed everywhere.
    await op({ id: 'cr-c7', date: '2026-08-11', branch: BR_A, status: 'CANCELLED', updatedAt: '2026-08-15T10:00:00Z' });
    // Another operation type on the same day: never part of this register.
    await op({ id: 'cr-d1', date: ANCHOR, branch: BR_A, type: 'DAMAGE' });
    // Every fixture shares ONE created_at with a sub-millisecond part, so the
    // cursor walk pages through a tie the millisecond text cursor cannot
    // separate on its own: a plain created_at compare would drop rows.
    await db.query(
      `UPDATE stock_operations SET created_at = '2026-08-01T00:00:00.123456Z' WHERE id LIKE 'cr-%'`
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
    tokens = Object.fromEntries(
      Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
    ) as Record<keyof typeof USERS, string>;

    await insertFixtures();

    const app = createApp();
    registerAllRoutes(app);
    const http = await import('node:http');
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture issues');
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

    const idsOf = (body: any, key: 'items' | 'data' = 'items') =>
      (body[key] || []).map((row: any) => row.id).sort();
    const rowOf = (body: any, id: string) => (body.items || []).find((row: any) => row.id === id);
    const countsOf = (body: any) => ({
      total: body.counts.total,
      logged: body.counts.logged,
      reversed: body.counts.reversed,
    });

    // 1. BS MONTH — its own bounds, its AD twin's rows, and counts that belong
    //    to the same window. cr-c2 is reversed AFTER 16 Aug, so it still reads
    //    Logged at the month's end.
    const byMonth = await read(`calendar=BS&bsMonth=${month}&limit=50`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.window.bsMonth, monthRow.bsMonth);
    assert.match(String(byMonth.json.window.label), /BS/);
    const adMonth = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}&limit=50`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.equal(adMonth.json.window.calendar, 'AD');
    assert.deepEqual(byMonth.json.items, adMonth.json.items, 'the BS month must list its AD twin rows, status included');
    assert.deepEqual(byMonth.json.counts, adMonth.json.counts);
    assert.equal(byMonth.json.totalItems, adMonth.json.totalItems);
    assert.deepEqual(idsOf(byMonth.json), ['cr-c1', 'cr-c2', 'cr-c7']);
    assert.equal(rowOf(byMonth.json, 'cr-c1').status, 'LOGGED');
    assert.equal(rowOf(byMonth.json, 'cr-c2').status, 'LOGGED', 'a reversal after the month end is not visible in the month');
    assert.equal(rowOf(byMonth.json, 'cr-c7').status, 'CANCELLED');
    assert.deepEqual(countsOf(byMonth.json), { total: 3, logged: 2, reversed: 1 });
    assert.equal(byMonth.json.totalItems, 3);
    assert.equal(rowOf(byMonth.json, 'cr-d1'), undefined, 'a DAMAGE operation is not a consumable issue');

    // 2. BS QUARTER — an AD twin again, wider than the month, and the status
    //    moves with the window: cr-c2 is Reversed by 17 Oct.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}&limit=50`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}&limit=50`, tokens.super);
    assert.deepEqual(byQuarter.json.items, adQuarter.json.items, 'the BS quarter must list its AD twin rows, status included');
    assert.deepEqual(byQuarter.json.counts, adQuarter.json.counts);
    assert.deepEqual(idsOf(byQuarter.json), ['cr-c1', 'cr-c2', 'cr-c3', 'cr-c4', 'cr-c7']);
    assert.equal(rowOf(byQuarter.json, 'cr-c2').status, 'CANCELLED');
    assert.equal(rowOf(byQuarter.json, 'cr-c4').status, 'LOGGED', 'the quarter end is inclusive');
    assert.deepEqual(countsOf(byQuarter.json), { total: 5, logged: 3, reversed: 2 });
    assert.equal(byQuarter.json.totalItems, 5);

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}&limit=50`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}&limit=50`, tokens.super);
    assert.deepEqual(byYear.json.items, adYear.json.items, 'the BS fiscal year must list its AD twin rows, status included');
    assert.deepEqual(byYear.json.counts, adYear.json.counts);
    assert.deepEqual(idsOf(byYear.json), ['cr-c1', 'cr-c2', 'cr-c3', 'cr-c4', 'cr-c5', 'cr-c7']);
    assert.equal(rowOf(byYear.json, 'cr-c5').status, 'LOGGED');
    assert.equal(rowOf(byYear.json, 'cr-c6'), undefined, 'an issue dated before the window is not listed');
    assert.deepEqual(countsOf(byYear.json), { total: 6, logged: 4, reversed: 2 });

    // The three windows really read different days, so a preset cannot resolve
    // to a default and still pass.
    assert.ok(
      new Set([monthRow.adTo, quarterBounds.adTo, fiscalYearBounds.adTo]).size >= 3 ||
        monthRow.adFrom !== quarterBounds.adFrom,
      'the month, quarter and year windows must have distinct bounds'
    );

    // 4. STATUS FILTER — a server filter INSIDE the window, over the AS-OF
    //    status (cr-c2 belongs to Logged at the quarter end? No: it is reversed
    //    there, so it is excluded from LOGGED and included in CANCELLED).
    const loggedQuarter = await read(`calendar=BS&bsQuarter=${quarter}&status=LOGGED&limit=50`, tokens.super);
    assert.equal(loggedQuarter.status, 200, JSON.stringify(loggedQuarter.json));
    assert.deepEqual(idsOf(loggedQuarter.json), ['cr-c1', 'cr-c3', 'cr-c4']);
    assert.equal(loggedQuarter.json.totalItems, 3);
    assert.deepEqual(
      countsOf(loggedQuarter.json),
      { total: 5, logged: 3, reversed: 2 },
      'the KPI counts describe the whole window, not the status slice'
    );
    const reversedQuarter = await read(`calendar=BS&bsQuarter=${quarter}&status=CANCELLED&limit=50`, tokens.super);
    assert.deepEqual(idsOf(reversedQuarter.json), ['cr-c2', 'cr-c7']);
    assert.equal(reversedQuarter.json.totalItems, 2);

    // The same status filter on the MONTH still puts cr-c2 under Logged,
    // because its reversal happens after the month's last day.
    const loggedMonth = await read(`calendar=BS&bsMonth=${month}&status=LOGGED&limit=50`, tokens.super);
    assert.deepEqual(idsOf(loggedMonth.json), ['cr-c1', 'cr-c2']);
    assert.equal(loggedMonth.json.totalItems, 2);
    const reversedMonth = await read(`calendar=BS&bsMonth=${month}&status=CANCELLED&limit=50`, tokens.super);
    assert.deepEqual(idsOf(reversedMonth.json), ['cr-c7']);

    // 5. SEARCH — a server filter inside the window.
    const searched = await read(`calendar=BS&bsQuarter=${quarter}&query=CRP-cr-c4&limit=50`, tokens.super);
    assert.equal(searched.status, 200, JSON.stringify(searched.json));
    assert.deepEqual(idsOf(searched.json), ['cr-c4']);
    assert.equal(searched.json.totalItems, 1);

    // 6. CSV WALK — `all=1` reads the same window, rows, counts and status.
    const csvMonth = await read(`calendar=BS&bsMonth=${month}&all=1`, tokens.super);
    assert.equal(csvMonth.status, 200, JSON.stringify(csvMonth.json));
    assert.deepEqual(csvMonth.json.window, byMonth.json.window);
    assert.deepEqual(idsOf(csvMonth.json, 'data'), idsOf(byMonth.json));
    assert.equal(csvMonth.json.totalItems, 3);
    assert.deepEqual(countsOf(csvMonth.json), { total: 3, logged: 2, reversed: 1 });
    const csvQuarter = await read(`calendar=BS&bsQuarter=${quarter}&all=1`, tokens.super);
    assert.deepEqual(idsOf(csvQuarter.json, 'data'), idsOf(byQuarter.json));
    assert.equal(csvQuarter.json.totalItems, 5);
    const csvRowC2 = csvQuarter.json.data.find((row: any) => row.id === 'cr-c2');
    assert.equal(csvRowC2.status, 'CANCELLED', 'the CSV carries the status read as of the quarter end');
    const csvMonthC2 = csvMonth.json.data.find((row: any) => row.id === 'cr-c2');
    assert.equal(csvMonthC2.status, 'LOGGED', 'and the month CSV reads it as it stood at the month end');

    // 7. QUIET WINDOW — a BS month with no issue: no rows, zero counts, and the
    //    resolved window still named.
    const emptyMonthRow = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth", ad_date::text AS "adFrom", ad_end_date::text AS "adTo"
           FROM bs_months WHERE fiscal_year = $1 AND ad_date > '2027-02-28'::date ORDER BY ad_date LIMIT 1`,
        [monthRow.fiscalYear]
      )
    ).rows[0];
    assert.ok(emptyMonthRow, 'the seeded calendar must offer a quiet month');
    const emptyMonth = `${emptyMonthRow.bsYear}-${String(emptyMonthRow.bsMonth).padStart(2, '0')}`;
    const quiet = await read(`calendar=BS&bsMonth=${emptyMonth}&limit=50`, tokens.super);
    assert.equal(quiet.status, 200, JSON.stringify(quiet.json));
    assert.deepEqual(quiet.json.items, []);
    assert.equal(quiet.json.totalItems, 0);
    assert.deepEqual(countsOf(quiet.json), { total: 0, logged: 0, reversed: 0 });
    assert.equal(quiet.json.window.fromAd, emptyMonthRow.adFrom);
    assert.equal(quiet.json.window.toAd, emptyMonthRow.adTo);

    // 8. CURSOR WALK — every fixture shares one sub-millisecond created_at, so
    //    the walk must page cleanly through the tie and lose no row.
    const quarterIds = idsOf(byQuarter.json);
    const walk: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const pageUrl = `calendar=BS&bsQuarter=${quarter}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await read(pageUrl, tokens.super);
      assert.equal(page.status, 200, JSON.stringify(page.json));
      walk.push(...idsOf(page.json));
      cursor = page.json.nextCursor || null;
      pages += 1;
      assert.equal(page.json.totalItems, 5);
      assert.equal(page.json.counts.total, 5);
    } while (cursor && pages < 10);
    assert.ok(pages >= 2, 'a 5-row quarter with limit=2 must page');
    assert.deepEqual(walk.sort(), quarterIds, 'both cursor pages together are the quarter list');

    // 9. BRANCH ISOLATION — a branch account reads only its own issues, and a
    //    forged branch is the coded 403.
    const own = await read(`calendar=BS&bsQuarter=${quarter}&limit=50`, tokens.frontdeskA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual(idsOf(own.json), ['cr-c1', 'cr-c2', 'cr-c4', 'cr-c7']);
    assert.equal(own.json.totalItems, 4);
    assert.deepEqual(countsOf(own.json), { total: 4, logged: 2, reversed: 2 });
    const forged = await read(`calendar=BS&bsQuarter=${quarter}&branchId=${BR_B}&limit=50`, tokens.frontdeskA);
    assert.equal(forged.status, 403, JSON.stringify(forged.json));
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

    const unseededQuarter = await read('calendar=BS&bsQuarter=2050-Q2&limit=25', tokens.super);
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
    const conflicting = await read(`calendar=BS&bsMonth=${month}&to=${monthRow.adTo}&limit=25`, tokens.super);
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const malformed = await read('calendar=BS&bsMonth=2083-13&limit=25', tokens.super);
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');

    const badCursor = await read(
      `from=${monthRow.adTo.slice(0, 8)}01&to=${monthRow.adTo}&limit=25&cursor=not-a-cursor`,
      tokens.super
    );
    assert.equal(badCursor.status, 400, JSON.stringify(badCursor.json));
    assert.equal(badCursor.json.code, 'INVALID_CURSOR');

    assert.equal((await read('from=2026-08-01&to=2026-08-31&limit=25')).status, 401);
  });
});
