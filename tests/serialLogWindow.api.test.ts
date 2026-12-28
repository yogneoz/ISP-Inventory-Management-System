/**
 * Serial Log Register — one resolved period window.
 *
 * What this pins (docs/dual-date-reporting-plan.md §8):
 *
 *   - a BS month, a BS quarter and a BS fiscal year each list EXACTLY the rows
 *     of their AD twin, with the per-status counts (the register's KPI totals)
 *     computed over the same days;
 *   - the three windows really have different bounds, so a preset cannot
 *     resolve to a default and still pass;
 *   - the `all=1` CSV walk reads the same window as the list;
 *   - a window the serials are not in lists nothing and counts nothing;
 *   - a bare, unseeded, conflicting or malformed period is a coded 400, never an
 *     unbounded register.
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

const TEST_DB = 'inventory_serial_register_window_test';
const BR_A = 'SRBRA';
const BR_B = 'SRBRB';
/** The month the fixture serials sit in, and their latest-activity days. */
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
  super: { id: 'sr-super', email: 'sr-super@example.com', name: 'SR Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  frontdeskA: { id: 'sr-frontdesk-a', email: 'sr-frontdesk-a@example.com', name: 'SR Front Desk A', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('serial log register window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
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
    request(`/api/serial-log/register${query ? `?${query}` : ''}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Serial Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Serial Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('sr-fy', 'SRFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    const serial = async (id: string, deviceSerial: string, activityAD: string, branch: string, status: string) => {
      await db.query(
        `INSERT INTO serial_log
           (id, device_serial, pon_serial, product_name, branch_id, status, source_type,
            history_json, created_at, updated_at)
         VALUES ($1, $2, $6, 'ONU Device', $3, $4, 'PURCHASE',
                 '[]', $5::timestamptz, $5::timestamptz)`,
        [id, deviceSerial, branch, status, `${activityAD}T09:00:00Z`, `${deviceSerial}-PON`]
      );
    };
    // The anchored month (BS 2083-04): two units, two statuses.
    await serial('sr-a1', 'SR-SN-1', ANCHOR, BR_A, 'IN_STOCK');
    await serial('sr-a2', 'SR-SN-2', '2026-08-12', BR_A, 'SOLD');
    // Still inside BS Q1, in the other branch.
    await serial('sr-b1', 'SR-SN-3', '2026-09-05', BR_B, 'CUSTOMER_ASSIGNED');
    // The next BS quarter.
    await serial('sr-a3', 'SR-SN-4', QUARTER_END, BR_A, 'IN_STOCK');
    // A later month, so the anchored month is not the whole year.
    await serial('sr-a4', 'SR-SN-5', '2027-02-10', BR_A, 'DAMAGED');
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture serials');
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

    const rowsOf = (body: any) => (body.items || []).map((row: any) => row.deviceSerial).sort();
    /** The register's KPI totals: the per-status counts of the SAME query. */
    const counted = (body: any) =>
      Object.values(body.statusCounts || {}).reduce((sum: number, n: any) => sum + Number(n || 0), 0);

    // 1. BS MONTH — the month's own bounds, its AD twin's rows, and counts that
    //    belong to the same window.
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
    assert.deepEqual(rowsOf(byMonth.json), rowsOf(adMonth.json), 'the BS month must list its AD twin rows');
    assert.deepEqual(rowsOf(byMonth.json), ['SR-SN-1', 'SR-SN-2']);
    assert.equal(
      byMonth.json.items.find((row: any) => row.deviceSerial === 'SR-SN-1')?.branchName,
      'Serial Branch A',
      'register rows carry the branch name beside the raw branch id'
    );
    assert.deepEqual(byMonth.json.statusCounts, { IN_STOCK: 1, SOLD: 1 }, 'the KPI counts are that month\'s own');
    assert.equal(counted(byMonth.json), 2);

    // 2. BS QUARTER — an AD twin again, wider than the month.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}&limit=50`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}&limit=50`, tokens.super);
    assert.deepEqual(rowsOf(byQuarter.json), rowsOf(adQuarter.json), 'the BS quarter must list its AD twin rows');
    assert.deepEqual(rowsOf(byQuarter.json), ['SR-SN-1', 'SR-SN-2', 'SR-SN-3', 'SR-SN-4']);
    assert.equal(counted(byQuarter.json), 4);

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}&limit=50`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}&limit=50`, tokens.super);
    assert.deepEqual(rowsOf(byYear.json), rowsOf(adYear.json), 'the BS fiscal year must list its AD twin rows');
    assert.equal(counted(byYear.json), 5);

    // The three windows really read different days, so a preset cannot resolve
    // to a default and still pass.
    const bounds = [byMonth, byQuarter, byYear].map(
      (body) => `${body.json.window.fromAd}|${body.json.window.toAd}`
    );
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. CSV WALK — `all=1` reads the same window and the same counts.
    const csvMonth = await read(`calendar=BS&bsMonth=${month}&all=1`, tokens.super);
    assert.equal(csvMonth.status, 200, JSON.stringify(csvMonth.json));
    assert.deepEqual(
      (csvMonth.json.data || []).map((row: any) => row.deviceSerial).sort(),
      rowsOf(byMonth.json),
      'the export walks the same window as the list'
    );
    assert.deepEqual(csvMonth.json.statusCounts, byMonth.json.statusCounts);
    assert.equal(csvMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(
      (csvMonth.json.data || []).find((row: any) => row.deviceSerial === 'SR-SN-1')?.branchName,
      'Serial Branch A',
      'the export rows carry the same branch name as the list'
    );

    // 5. A window the serials are not in lists nothing and counts nothing.
    const emptyMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        ['2026-12-15']
      )
    ).rows[0];
    const away = await read(
      `calendar=BS&bsMonth=${emptyMonth.bsYear}-${String(emptyMonth.bsMonth).padStart(2, '0')}&limit=50`,
      tokens.super
    );
    assert.equal(away.status, 200, JSON.stringify(away.json));
    assert.deepEqual(away.json.items, []);
    assert.deepEqual(away.json.statusCounts, {});

    // 6. The status switch stays a server filter INSIDE the window.
    const inStock = await read(`calendar=BS&bsMonth=${month}&status=IN_STOCK&limit=50`, tokens.super);
    assert.deepEqual(rowsOf(inStock.json), ['SR-SN-1']);
    assert.deepEqual(inStock.json.statusCounts, { IN_STOCK: 1 });

    // 7. A branch account sees its own rows inside the same window.
    const own = await read(`calendar=BS&bsQuarter=${quarter}&limit=50`, tokens.frontdeskA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual(rowsOf(own.json), ['SR-SN-1', 'SR-SN-2', 'SR-SN-4']);

    // 8. The search box's "branch" promise filters by branch name and code.
    const byBranchName = await read(
      `calendar=BS&bsQuarter=${quarter}&query=${encodeURIComponent('Serial Branch B')}&limit=50`,
      tokens.super
    );
    assert.equal(byBranchName.status, 200, JSON.stringify(byBranchName.json));
    assert.deepEqual(rowsOf(byBranchName.json), ['SR-SN-3']);
    assert.equal(byBranchName.json.items[0].branchName, 'Serial Branch B');
    const byBranchCode = await read(
      `calendar=BS&bsQuarter=${quarter}&query=srbrb&limit=50`,
      tokens.super
    );
    assert.equal(byBranchCode.status, 200, JSON.stringify(byBranchCode.json));
    assert.deepEqual(rowsOf(byBranchCode.json), ['SR-SN-3']);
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

    assert.equal((await read(`from=2026-08-01&to=2026-08-31&limit=25`)).status, 401);
  });
});
