/**
 * The day book over the shared reporting window — real Express app against a
 * throwaway PostgreSQL.
 *
 * The register's period picker emits ONE canonical selector (`calendar=BS` plus
 * a month, quarter or fiscal year). `GET /api/accounting/journals` must read
 * exactly that window: not a defaulted one, not a silently AD-only one. This
 * suite proves it end to end by comparing every BS preset with its AD twin, and
 * by showing that the three windows really return different rows.
 *
 * PROVES:
 *   1. BS MONTH — names the month's own AD bounds and lists exactly that month.
 *   2. BS QUARTER — spans its seeded months, equal to its AD twin, more rows.
 *   3. BS FISCAL YEAR — Shrawan to Ashad, all three rows, equal to its twin.
 *   4. REFUSALS — no period, an unseeded month, a conflicting window and a
 *      malformed month are coded 400s, never a 500 or a defaulted period.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_day_book_test';
const BR = 'JDB1';

/** The seeded BS 2083-84 fiscal year, with the fixture's own AD bounds. */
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
  super: { id: 'jdb-super', email: 'jdb-super@example.com', name: 'JDB Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountant: { id: 'jdb-accountant', email: 'jdb-accountant@example.com', name: 'JDB Accountant', role: 'ACCOUNTANT', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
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

describe('day book over the shared window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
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

  /** Every row of a page except the window it names. */
  const rows = (body: any) => {
    const { window: _window, ...rest } = body || {};
    return rest;
  };

  const dayBook = (query: string, token: string = tokens.super) =>
    get(`/api/accounting/journals?${query}&limit=100`, token);
  const nos = (body: any) => body.data.map((row: any) => row.journalNo).sort();

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Day Book Branch', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('jdb-fy', 'JDBFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
       VALUES ('jdb-period', 'jdb-fy', 'JDB-P', '2026-07-17', '2083-04-01', '2027-07-16', '2084-03-31', 'OPEN')`
    );
    for (const [bsYear, bsMonth, adDate, adEndDate, quarter] of MONTHS) {
      await db.query(
        `INSERT INTO bs_months
           (bs_year, bs_month, bs_date, ad_date, ad_end_date, bs_end_date,
            bs_month_name, bs_month_name_np, fiscal_year, fiscal_year_id, quarter)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, '2083-84', 'jdb-fy', $8)`,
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
       VALUES ('jdb-grp-asset', 'JDGA', 'JDB Assets', 'ASSET', 'CURRENT_ASSET', 'DEBIT'),
              ('jdb-grp-rev', 'JDGR', 'JDB Revenue', 'INCOME', 'REVENUE', 'CREDIT')`
    );
    await db.query(
      `INSERT INTO gl_accounts (id, code, name, group_id)
       VALUES ('jdb-acc-ar', 'JDB-1100', 'JDB Receivable', 'jdb-grp-asset'),
              ('jdb-acc-rev', 'JDB-4000', 'JDB Revenue', 'jdb-grp-rev')`
    );

    const journal = async (id: string, no: string, date: string, dateBs: string) => {
      await db.query(
        `INSERT INTO gl_journals
           (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id,
            voucher_type, status, memo)
         VALUES ($1, $2, $3, $4, 'jdb-fy', 'jdb-period', $5, 'MANUAL', 'POSTED', $6)`,
        [id, no, date, dateBs, BR, no + ' memo']
      );
    };
    // One journal in the first month, one in the second, one in Q2.
    await journal('jdb-j1', 'JDB-JV-1', '2026-07-20', '2083-04-04');
    await journal('jdb-j2', 'JDB-JV-2', '2026-08-20', '2083-05-04');
    await journal('jdb-j3', 'JDB-JV-3', '2026-11-01', '2083-07-15');

    await db.query(
      `INSERT INTO gl_journal_lines
         (id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit)
       VALUES ('jdb-j1-l1', 'jdb-j1', '2026-07-20', '2083-04-04', 1, 'jdb-acc-ar', $1, 1000, 0),
              ('jdb-j1-l2', 'jdb-j1', '2026-07-20', '2083-04-04', 2, 'jdb-acc-rev', $1, 0, 1000),
              ('jdb-j2-l1', 'jdb-j2', '2026-08-20', '2083-05-04', 1, 'jdb-acc-ar', $1, 400, 0),
              ('jdb-j2-l2', 'jdb-j2', '2026-08-20', '2083-05-04', 2, 'jdb-acc-rev', $1, 0, 400),
              ('jdb-j3-l1', 'jdb-j3', '2026-11-01', '2083-07-15', 1, 'jdb-acc-ar', $1, 200, 0),
              ('jdb-j3-l2', 'jdb-j3', '2026-11-01', '2083-07-15', 2, 'jdb-acc-rev', $1, 0, 200)`,
      [BR]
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

  test('a BS month reads exactly that month, and names the window it read', async () => {
    const byBs = await dayBook('calendar=BS&bsMonth=2083-04');
    assert.equal(byBs.status, 200, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17', 'the preset resolves to the month start');
    assert.equal(byBs.json.window.toAd, '2026-08-16', 'the preset resolves to the month end');
    assert.equal(byBs.json.window.bsMonth, 4);
    assert.match(String(byBs.json.window.label), /Shrawan/);
    assert.deepEqual(nos(byBs.json), ['JDB-JV-1'], 'the month holds one journal only');

    const byAd = await dayBook('from=2026-07-17&to=2026-08-16');
    assert.equal(byAd.status, 200, JSON.stringify(byAd.json));
    assert.equal(byAd.json.window.calendar, 'AD');
    assert.deepEqual(
      rows(byBs.json),
      rows(byAd.json),
      'a BS month must list exactly the rows of its AD twin'
    );
  });

  test('a BS quarter spans its seeded months and lists more than the month did', async () => {
    const byBs = await dayBook('calendar=BS&bsQuarter=2083-Q1');
    assert.equal(byBs.status, 200, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17');
    assert.equal(byBs.json.window.toAd, '2026-10-17', 'Q1 ends with the third seeded month');
    assert.equal(byBs.json.window.bsQuarter, 'Q1');
    assert.deepEqual(nos(byBs.json), ['JDB-JV-1', 'JDB-JV-2'], 'the quarter holds the first two months');

    const byAd = await dayBook('from=2026-07-17&to=2026-10-17');
    assert.equal(byAd.status, 200, JSON.stringify(byAd.json));
    assert.deepEqual(
      rows(byBs.json),
      rows(byAd.json),
      'a BS quarter must list exactly the rows of its AD twin'
    );
  });

  test('a BS fiscal year runs Shrawan to Ashad and lists every seeded month', async () => {
    const byBs = await dayBook('calendar=BS&bsFiscalYear=2083-84');
    assert.equal(byBs.status, 200, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17');
    assert.equal(byBs.json.window.toAd, '2027-07-16');
    assert.equal(byBs.json.window.bsFiscalYear, '2083-84');
    assert.deepEqual(nos(byBs.json), ['JDB-JV-1', 'JDB-JV-2', 'JDB-JV-3'], 'the year holds all three rows');

    const byAd = await dayBook('from=2026-07-17&to=2027-07-16');
    assert.equal(byAd.status, 200, JSON.stringify(byAd.json));
    assert.deepEqual(
      rows(byBs.json),
      rows(byAd.json),
      'a BS fiscal year must list exactly the rows of its AD twin'
    );

    // The three windows really read different periods, so a preset cannot
    // resolve to a default and still pass.
    const month = await dayBook('calendar=BS&bsMonth=2083-04');
    assert.notDeepEqual(nos(month.json), nos(byBs.json), 'the month and the year differ');
  });

  test('a branch account reads its own rows under a preset', async () => {
    const res = await dayBook('calendar=BS&bsQuarter=2083-Q1', tokens.accountant);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(nos(res.json), ['JDB-JV-1', 'JDB-JV-2']);
    assert.equal(res.json.data[0].branchId, BR);
  });

  test('a bad or missing period is a coded 400, never a 500 or a defaulted window', async () => {
    const empty = await dayBook('');
    assert.equal(empty.status, 400, JSON.stringify(empty.json));
    assert.equal(empty.json.code, 'EMPTY_WINDOW');

    const unseeded = await dayBook('calendar=BS&bsMonth=2050-01');
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const quarterUnseeded = await dayBook('calendar=BS&bsQuarter=2050-Q2');
    assert.equal(quarterUnseeded.status, 400, JSON.stringify(quarterUnseeded.json));
    assert.equal(quarterUnseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const conflicting = await dayBook('calendar=BS&bsMonth=2083-04&to=2026-08-16');
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const malformed = await dayBook('calendar=BS&bsMonth=2083-13');
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');
  });
});
