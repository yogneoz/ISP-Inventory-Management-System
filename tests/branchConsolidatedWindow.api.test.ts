/**
 * Branch-consolidated statements over the shared reporting window — real
 * Express app against a throwaway PostgreSQL.
 *
 * The screen's period picker emits ONE canonical selector (`calendar=BS` plus a
 * month, quarter or fiscal year), and the server must read exactly that window:
 * not a defaulted one, not a silently AD-only one. This suite proves that end
 * to end by comparing every BS preset with its AD twin — the same days named
 * directly — so a preset that resolved to the wrong window cannot pass.
 *
 * PROVES:
 *   1. BS MONTH — `calendar=BS&bsMonth=…` returns `window.calendar = 'BS'`, the
 *      month's own AD bounds, and the same figures as `from`/`to` on those days.
 *   2. BS QUARTER — the three seeded months it spans, same twin proof, and a
 *      revenue figure that differs from the month's (the window really moved).
 *   3. BS FISCAL YEAR — Shrawan to Ashad, same twin proof.
 *   4. POINT IN TIME — the closing balance-sheet matrix resolves the same preset
 *      to the window's last day and equals its `asOf` twin; the movement matrix
 *      reads the whole range.
 *   5. REFUSALS — an unseeded month, a conflicting window and a malformed month
 *      are coded 400s, never a 500 and never a silently defaulted period.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_branch_consolidated_test';
const BR_A = 'BCB1';
const BR_B = 'BCB2';

/**
 * The seeded BS 2083-84 fiscal year (Shrawan 2083 → Ashad 2084). The AD bounds
 * are the fixture's own, so every assertion can name them exactly. BS 2083-04 is
 * the real 2026-07-17 → 2026-08-16 span; the rest follow month on month.
 */
const MONTHS: Array<[number, number, string, string, string]> = [
  [2083, 4, '2026-07-17', '2026-08-16', 'Q1'],
  [2083, 5, '2026-08-17', '2026-09-16', 'Q1'],
  [2083, 6, '2026-09-17', '2026-10-17', 'Q1'],
  [2083, 7, '2026-10-18', '2026-11-16', 'Q2'],
  [2083, 8, '2026-11-17', '2026-12-15', 'Q2'],
  [2083, 9, '2026-12-16', '2027-01-14', 'Q2'],
  [2083, 10, '2027-01-15', '2027-02-12', 'Q3'],
  [2083, 11, '2027-02-13', '2027-03-14', 'Q3'],
  [2083, 12, '2027-03-15', '2027-04-13', 'Q3'],
  [2084, 1, '2027-04-14', '2027-05-14', 'Q4'],
  [2084, 2, '2027-05-15', '2027-06-14', 'Q4'],
  [2084, 3, '2027-06-15', '2027-07-16', 'Q4'],
];

const NAMES = [
  'Baisakh',
  'Jestha',
  'Ashad',
  'Shrawan',
  'Bhadra',
  'Ashwin',
  'Kartik',
  'Mangsir',
  'Poush',
  'Magh',
  'Falgun',
  'Chaitra',
];

const USERS = {
  super: { id: 'bc-super', email: 'bc-super@example.com', name: 'BC Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'bc-accountant-a', email: 'bc-accountant-a@example.com', name: 'BC Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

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

describe('branch-consolidated statements over the shared window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;

  async function get(pathName: string, token?: string) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  /** Every figure of a payload except the window it names. */
  const figures = (body: any) => {
    const { window: _window, ...rest } = body || {};
    return rest;
  };

  const pnl = (query: string, token: string = tokens.super) =>
    get(`/api/accounting/statements/branch-profit-and-loss?${query}`, token);
  const balanceSheet = (query: string, token: string = tokens.super) =>
    get(`/api/accounting/statements/branch-balance-sheet?${query}`, token);
  const row = (body: any, key: string) => body.rows.find((item: any) => item.key === key);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Consolidated Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Consolidated Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('bc-fy', 'BCFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
       VALUES ('bc-period', 'bc-fy', 'BC-P', '2026-07-17', '2083-04-01', '2027-07-16', '2084-03-31', 'OPEN')`
    );
    // The month dimension is what a BS preset resolves through. A throwaway
    // database starts empty, so seed the twelve months of the fixture's year.
    for (const [bsYear, bsMonth, adDate, adEndDate, quarter] of MONTHS) {
      await db.query(
        `INSERT INTO bs_months
           (bs_year, bs_month, bs_date, ad_date, ad_end_date, bs_end_date,
            bs_month_name, bs_month_name_np, fiscal_year, fiscal_year_id, quarter)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, '2083-84', 'bc-fy', $8)`,
        [
          bsYear,
          bsMonth,
          `${bsYear}-${String(bsMonth).padStart(2, '0')}-01`,
          adDate,
          adEndDate,
          `${bsYear}-${String(bsMonth).padStart(2, '0')}-30`,
          NAMES[bsMonth - 1],
          quarter,
        ]
      );
    }
    // The statements read AD date columns only, but the fixture's journals still
    // need their BS half, exactly as the posting path writes it.
    await db.query(
      `INSERT INTO bs_day_records
         (ad_date, bs_date, bs_year, bs_month, bs_month_name, bs_month_name_np, bs_day,
          day_of_week_name, day_of_week_name_np, fiscal_year, quarter, is_weekend)
       VALUES ('2026-07-20', '2083-04-04', 2083, 4, 'Shrawan', 'Shrawan', 4, 'Monday', 'Monday', '2083/84', 'Q1', FALSE),
              ('2026-08-20', '2083-05-04', 2083, 5, 'Bhadra', 'Bhadra', 4, 'Thursday', 'Thursday', '2083/84', 'Q1', FALSE),
              ('2026-11-01', '2083-07-15', 2083, 7, 'Kartik', 'Kartik', 15, 'Sunday', 'Sunday', '2083/84', 'Q2', FALSE)`
    );
    await db.query(
      `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
       VALUES ('bc-grp-asset', 'BCGA', 'BC Assets', 'ASSET', 'CURRENT_ASSET', 'DEBIT'),
              ('bc-grp-rev', 'BCGR', 'BC Revenue', 'INCOME', 'REVENUE', 'CREDIT')`
    );
    await db.query(
      `INSERT INTO gl_accounts (id, code, name, group_id)
       VALUES ('bc-acc-ar', 'BC-1100', 'BC Receivable', 'bc-grp-asset'),
              ('bc-acc-rev', 'BC-4000', 'BC Revenue', 'bc-grp-rev')`
    );

    const journal = async (id: string, no: string, date: string, dateBs: string, branchId: string) => {
      await db.query(
        `INSERT INTO gl_journals
           (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id,
            voucher_type, status, memo)
         VALUES ($1, $2, $3, $4, 'bc-fy', 'bc-period', $5, 'MANUAL', 'POSTED', $6)`,
        [id, no, date, dateBs, branchId, no + ' memo']
      );
    };
    await journal('bc-j1', 'BC-JV-1', '2026-07-20', '2083-04-04', BR_A);
    await journal('bc-j2', 'BC-JV-2', '2026-08-20', '2083-05-04', BR_B);
    await journal('bc-j3', 'BC-JV-3', '2026-11-01', '2083-07-15', BR_A);

    await db.query(
      `INSERT INTO gl_journal_lines
         (id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit)
       VALUES ('bc-j1-l1', 'bc-j1', '2026-07-20', '2083-04-04', 1, 'bc-acc-ar', $1, 1000, 0),
              ('bc-j1-l2', 'bc-j1', '2026-07-20', '2083-04-04', 2, 'bc-acc-rev', $1, 0, 1000),
              ('bc-j2-l1', 'bc-j2', '2026-08-20', '2083-05-04', 1, 'bc-acc-ar', $2, 400, 0),
              ('bc-j2-l2', 'bc-j2', '2026-08-20', '2083-05-04', 2, 'bc-acc-rev', $2, 0, 400),
              ('bc-j3-l1', 'bc-j3', '2026-11-01', '2083-07-15', 1, 'bc-acc-ar', $3, 200, 0),
              ('bc-j3-l2', 'bc-j3', '2026-11-01', '2083-07-15', 2, 'bc-acc-rev', $3, 0, 200)`,
      [BR_A, BR_B, BR_A]
    );
  }

  before(async () => {
    const base = testDatabaseConnectionString();
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);
    pointDatabaseAt(throwaway.url);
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

  test('a BS month consolidates the same days as its AD twin, and names the window', async () => {
    const byBs = await pnl('calendar=BS&bsMonth=2083-04');
    assert.equal(byBs.status, 200, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17', 'the preset resolves to the month start');
    assert.equal(byBs.json.window.toAd, '2026-08-16', 'the preset resolves to the month end');
    assert.equal(byBs.json.window.bsMonth, 4);
    assert.match(String(byBs.json.window.label), /Shrawan/);

    const byAd = await pnl('from=2026-07-17&to=2026-08-16');
    assert.equal(byAd.status, 200, JSON.stringify(byAd.json));
    assert.equal(byAd.json.window.calendar, 'AD');
    assert.equal(byAd.json.to, '2026-08-16');

    assert.deepEqual(
      figures(byBs.json),
      figures(byAd.json),
      'a BS month must consolidate exactly the days of its AD twin'
    );
    // The month holds one journal only, so the figures are the month's own.
    assert.equal(row(byBs.json, 'section:REVENUE').amounts[BR_A], 1000);
    assert.equal(row(byBs.json, 'section:REVENUE').total, 1000, 'branch B posted in Bhadra, not in this month');
    assert.equal(row(byBs.json, 'summary:NET_PROFIT').total, 1000);
  });

  test('a BS quarter spans its seeded months, and reads more than the month did', async () => {
    const byBs = await pnl('calendar=BS&bsQuarter=2083-Q1');
    assert.equal(byBs.status, 200, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17');
    assert.equal(byBs.json.window.toAd, '2026-10-17', 'Q1 ends with the third seeded month');
    assert.equal(byBs.json.window.bsQuarter, 'Q1');

    const byAd = await pnl('from=2026-07-17&to=2026-10-17');
    assert.equal(byAd.status, 200, JSON.stringify(byAd.json));
    assert.deepEqual(
      figures(byBs.json),
      figures(byAd.json),
      'a BS quarter must consolidate exactly the days of its AD twin'
    );
    // Two branches post inside Q1: the quarter carries the month plus branch B.
    assert.equal(row(byBs.json, 'section:REVENUE').amounts[BR_A], 1000);
    assert.equal(row(byBs.json, 'section:REVENUE').amounts[BR_B], 400);
    assert.equal(row(byBs.json, 'summary:NET_PROFIT').total, 1400);
  });

  test('a BS fiscal year runs Shrawan to Ashad, and reads every month', async () => {
    const byBs = await pnl('calendar=BS&bsFiscalYear=2083-84');
    assert.equal(byBs.status, 200, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17');
    assert.equal(byBs.json.window.toAd, '2027-07-16');
    assert.equal(byBs.json.window.bsFiscalYear, '2083-84');

    const byAd = await pnl('from=2026-07-17&to=2027-07-16');
    assert.equal(byAd.status, 200, JSON.stringify(byAd.json));
    assert.deepEqual(
      figures(byBs.json),
      figures(byAd.json),
      'a BS fiscal year must consolidate exactly the days of its AD twin'
    );
    // The third journal sits in Q2, so only the year reads it.
    assert.equal(row(byBs.json, 'section:REVENUE').amounts[BR_A], 1200);
    assert.equal(row(byBs.json, 'section:REVENUE').amounts[BR_B], 400);
    assert.equal(row(byBs.json, 'summary:NET_PROFIT').total, 1600);
  });

  test('the balance-sheet matrix reads the preset as of its last day, and the movement as its range', async () => {
    const closingBs = await balanceSheet('calendar=BS&bsMonth=2083-04&view=CLOSING');
    assert.equal(closingBs.status, 200, JSON.stringify(closingBs.json));
    assert.equal(closingBs.json.view, 'CLOSING');
    assert.equal(closingBs.json.window.calendar, 'BS');
    assert.equal(closingBs.json.window.toAd, '2026-08-16');
    assert.equal(closingBs.json.asOf, '2026-08-16', 'the matrix is as of the window end');
    assert.equal(closingBs.json.from, null, 'a closing matrix keeps its point-in-time contract');

    const closingAd = await balanceSheet('asOf=2026-08-16');
    assert.equal(closingAd.status, 200, JSON.stringify(closingAd.json));
    assert.deepEqual(
      figures(closingBs.json),
      figures(closingAd.json),
      'a BS month closing matrix must equal its as-of twin'
    );
    // Branch A posted in Shrawan; branch B posts in Bhadra, after this as-of.
    assert.equal(row(closingBs.json, 'total:assets').amounts[BR_A], 1000);
    assert.equal(row(closingBs.json, 'total:assets').total, 1000);

    const movementBs = await balanceSheet('calendar=BS&bsQuarter=2083-Q1&view=MOVEMENT');
    assert.equal(movementBs.status, 200, JSON.stringify(movementBs.json));
    assert.equal(movementBs.json.view, 'MOVEMENT');
    assert.equal(movementBs.json.from, '2026-07-17', 'the movement reads the window range');
    assert.equal(movementBs.json.asOf, '2026-10-17');

    const movementAd = await balanceSheet('from=2026-07-17&to=2026-10-17&view=MOVEMENT');
    assert.equal(movementAd.status, 200, JSON.stringify(movementAd.json));
    assert.deepEqual(
      figures(movementBs.json),
      figures(movementAd.json),
      'a BS quarter movement must equal its AD twin'
    );
    assert.equal(row(movementBs.json, 'total:assets').amounts[BR_A], 1000);
    assert.equal(row(movementBs.json, 'total:assets').amounts[BR_B], 400);
  });

  test('a branch account sees only its own column under a preset, and the preset never widens scope', async () => {
    const res = await pnl('calendar=BS&bsQuarter=2083-Q1', tokens.accountantA);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(
      res.json.branches.map((branch: any) => branch.branchId),
      [BR_A],
      'a branch account sees only its own branch column'
    );
    assert.equal(row(res.json, 'section:REVENUE').amounts[BR_A], 1000);
  });

  test('an invalid period is a coded 400, never a 500 or a defaulted window', async () => {
    const unseeded = await pnl('calendar=BS&bsMonth=2050-01');
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const quarterUnseeded = await pnl('calendar=BS&bsQuarter=2050-Q2');
    assert.equal(quarterUnseeded.status, 400, JSON.stringify(quarterUnseeded.json));
    assert.equal(quarterUnseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const conflicting = await pnl('calendar=BS&bsMonth=2083-04&to=2026-08-16');
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const twoCalendars = await pnl('calendar=AD&bsMonth=2083-04');
    assert.equal(twoCalendars.status, 400, JSON.stringify(twoCalendars.json));
    assert.equal(twoCalendars.json.code, 'CONFLICTING_WINDOW');

    const malformed = await pnl('calendar=BS&bsMonth=2083-13');
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');

    // The closing matrix refuses a period start and a preset together, so the
    // refusal is the coded one rather than a silent as-of.
    const closingConflict = await balanceSheet('calendar=BS&bsMonth=2083-04&from=2026-07-17');
    assert.equal(closingConflict.status, 400, JSON.stringify(closingConflict.json));
    assert.equal(closingConflict.json.code, 'CONFLICTING_WINDOW');
  });
});
