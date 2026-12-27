import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
import { purgeAuditLogs } from './support/purgeAuditLogs';
/**
 * Reporting windows over real HTTP + PostgreSQL (plan §7, Phase 2).
 *
 * The claim is not "the endpoint accepted a parameter": it is that a BS period
 * and the AD days it names are the same days. Every figure below is compared
 * against the AD-range read of the same statement on the same branch, so a
 * resolver that returns a plausible-but-wrong month cannot pass.
 *
 * PROVES
 *   1. `bsMonth`, `bsQuarter` and `bsFiscalYear` each resolve through
 *      `bs_months` to the AD bounds the dimension carries, and the trial balance
 *      they return is byte-identical (minus `window`) to the explicit AD range.
 *   2. `asOf` returns the same figures as `from=<fiscal-year start>&to=<asOf>`,
 *      with `window.calendar = 'AD'` and no invented BS day.
 *   3. Every response carries `window` in the documented shape
 *      (`calendar`, `fromAd`, `toAd`, `label`, plus the BS labels).
 *   4. A refused window is a coded 400 (BS_PERIOD_NOT_SEEDED, CONFLICTING_WINDOW,
 *      INVALID_BS_MONTH, INVALID_CALENDAR), never an empty result set.
 *   5. `calendar=AD` never reads the month dimension; a BS selector always does
 *      (asserted by recording the SQL the resolver issues).
 *   6. An international tenant (`dual_date_enabled = false`) is forced to AD and
 *      its BS parameters are refused with DUAL_DATE_DISABLED.
 *
 * The branch and the accounts are unique per run and the journals are posted
 * through the real route, so a parallel shard cannot move these numbers.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { ensureReferenceData } from './fixtures/referenceData';
import { pgPool } from '../server/db';
import { resolveStatementWindow } from '../server/src/services/accountingStatements.service';
import { invalidateBsMonthDimension } from '../server/src/models/bsPeriod.repo';
import {
  resetCompanyCalendarSettings,
  setCompanyCalendarSettings,
} from '../server/src/config/companyCalendar';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 4, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const RUN = Math.random().toString(36).slice(2, 7).toUpperCase();
const BR = `BSW${RUN}`;
const GROUPS = {
  expense: `BSW-EX-${RUN}`,
  asset: `BSW-CA-${RUN}`,
  income: `BSW-RG-${RUN}`,
};
const ACCOUNTS = {
  expense: `BSW-6100-${RUN}`,
  cash: `BSW-1100-${RUN}`,
  income: `BSW-4100-${RUN}`,
};
/** BS 2083 months 4 (Shrawan), 7 (Kartik) and 8 (Mangsir): Q1, Q2, Q2. */
const JOURNAL_DATES = ['2026-08-05', '2026-10-25', '2026-11-20'] as const;
const AMOUNTS = [100, 200, 300];

const USERS = {
  super: { id: `bsw-super-${RUN}`, email: `bsw-super-${RUN}@example.com`, name: 'BSW Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountant: { id: `bsw-acct-${RUN}`, email: `bsw-acct-${RUN}@example.com`, name: 'BSW Accountant', role: 'ACCOUNTANT', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  noView: { id: `bsw-fd-${RUN}`, email: `bsw-fd-${RUN}@example.com`, name: 'BSW Front Desk', role: 'FRONT_DESK', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
} as const;

const tokens = Object.fromEntries(
  Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
) as Record<keyof typeof USERS, string>;

interface BsMonthRow {
  bsYear: number;
  bsMonth: number;
  adDate: string;
  adEndDate: string;
  bsMonthName: string;
  fiscalYear: string;
  quarter: string;
}

/** A response minus its window, so two windows can be compared on figures alone. */
function figures(payload: any): Record<string, unknown> {
  const { window: _window, ...rest } = payload || {};
  return rest;
}

describe('reporting window over real HTTP (AD range, asOf, BS month/quarter/FY)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  let months: BsMonthRow[] = [];

  async function request(method: 'GET' | 'POST', path: string, token?: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  const get = (path: string, token?: string) => request('GET', path, token);
  const post = (path: string, token: string | undefined, body: unknown) =>
    request('POST', path, token, body);

  const trialBalance = (query: string, token: string = tokens.accountant) =>
    get(`/api/accounting/statements/trial-balance?branchId=${encodeURIComponent(BR)}&${query}`, token);

  const month = (bsYear: number, bsMonth: number): BsMonthRow => {
    const row = months.find((entry) => entry.bsYear === bsYear && entry.bsMonth === bsMonth);
    assert.ok(row, `bs_months must carry ${bsYear}-${bsMonth}`);
    return row as BsMonthRow;
  };

  async function cleanup() {
    await replayOnContention('BS reporting window fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    // Journals first: their branch and account FKs are RESTRICT. A manual
    // journal stores source_id NULL, so match the memo as well as the source.
    await pool!.query(
      "DELETE FROM gl_journals WHERE branch_id = $1 AND (source_id LIKE $2 OR memo LIKE 'BSW % window journal %')",
      [BR, `bsw-${RUN.toLowerCase()}-%`]
    );
    await purgeAuditLogs(pool!, `DELETE FROM audit_logs WHERE details LIKE '%${BR}%'`);
    await pool!.query(
      "DELETE FROM gl_accounts WHERE code LIKE $1",
      [`BSW-%${RUN}`]
    );
    await pool!.query(
      "DELETE FROM gl_account_groups WHERE code LIKE $1",
      [`BSW-%${RUN}`]
    );
    // The app-created periods for these months, and only while they hold no
    // journal of someone else's: a RESTRICT failure here is not a test failure.
    for (const key of ['2026-08', '2026-10', '2026-11']) {
      await pool!
        .query(
          "DELETE FROM gl_periods WHERE period_key = $1 AND id LIKE 'glp-%' " +
            'AND NOT EXISTS (SELECT 1 FROM gl_journals j WHERE j.period_id = gl_periods.id)',
          [key]
        )
        .catch(() => undefined);
    }
    await pool!.query('DELETE FROM branches WHERE id = $1', [BR]);
  }

  before(async () => {
    await ensureReferenceData(pool!, '2026-11-20');
    await cleanup();

    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, $2, 'BSW Window Branch', 'Test')`,
      [BR, `BW${RUN}`.slice(0, 10)]
    );

    const matrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    setPermissionMatrix(matrix);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });

    const group = async (code: string, name: string, accountType: string, statementGroup: string) => {
      const res = await post('/api/accounting/groups', tokens.super, { code, name, accountType, statementGroup });
      assert.equal(res.status, 201, `group ${code}: ${JSON.stringify(res.json)}`);
      return res.json.id as string;
    };
    const account = async (code: string, name: string, groupId: string) => {
      const res = await post('/api/accounting/accounts', tokens.super, { code, name, groupId });
      assert.equal(res.status, 201, `account ${code}: ${JSON.stringify(res.json)}`);
      return res.json.id as string;
    };

    const expenseGroup = await group(GROUPS.expense, 'BSW Expense Group', 'EXPENSE', 'OPERATING_EXPENSE');
    const assetGroup = await group(GROUPS.asset, 'BSW Current Assets', 'ASSET', 'CURRENT_ASSET');
    const incomeGroup = await group(GROUPS.income, 'BSW Revenue Group', 'INCOME', 'REVENUE');
    const expense = await account(ACCOUNTS.expense, 'BSW Window Expense', expenseGroup);
    const cash = await account(ACCOUNTS.cash, 'BSW Window Cash', assetGroup);
    await account(ACCOUNTS.income, 'BSW Window Revenue', incomeGroup);

    for (let index = 0; index < JOURNAL_DATES.length; index += 1) {
      const res = await post('/api/accounting/journals', tokens.super, {
        journalDateAD: JOURNAL_DATES[index],
        branchId: BR,
        sourceId: `bsw-${RUN.toLowerCase()}-${index + 1}`,
        memo: `BSW ${BR} window journal ${index + 1}`,
        lines: [
          { accountId: expense, debit: AMOUNTS[index], credit: 0 },
          { accountId: cash, debit: 0, credit: AMOUNTS[index] },
        ],
      });
      assert.equal(res.status, 201, `journal ${index + 1}: ${JSON.stringify(res.json)}`);
    }

    const catalogue = await get('/api/accounting/bs-months', tokens.accountant);
    assert.equal(catalogue.status, 200, JSON.stringify(catalogue.json));
    months = catalogue.json.months as BsMonthRow[];
    assert.ok(months.length > 0, 'the seeded BS month dimension must not be empty');
  });

  after(async () => {
    resetCompanyCalendarSettings();
    await cleanup().catch(() => undefined);
    if (close) await close();
  });

  test('the month dimension is served for the pickers, permission-gated', async () => {
    const res = await get('/api/accounting/bs-months', tokens.accountant);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.months) && res.json.months.length > 0);
    assert.ok(res.json.quarters.length >= 4);
    assert.match(res.json.coverage.bsFrom, /^\d{4}-\d{2}$/);
    // A BS month carries its own AD bounds; the resolver never recomputes them.
    const row = res.json.months.find((m: BsMonthRow) => m.bsYear === 2083 && m.bsMonth === 8);
    assert.ok(row);
    assert.match(row.adDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(row.adDate <= row.adEndDate);

    const denied = await get('/api/accounting/bs-months', tokens.noView);
    assert.equal(denied.status, 403);
  });

  test('a BS month returns exactly the AD days it covers', async () => {
    const mangsir = month(2083, 8);
    const byMonth = await trialBalance('bsMonth=2083-08');
    const byRange = await trialBalance(`from=${mangsir.adDate}&to=${mangsir.adEndDate}`);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byRange.status, 200, JSON.stringify(byRange.json));

    assert.deepEqual(figures(byMonth.json), figures(byRange.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, mangsir.adDate);
    assert.equal(byMonth.json.window.toAd, mangsir.adEndDate);
    assert.equal(byMonth.json.window.label, `${mangsir.bsMonthName} 2083 BS`);
    assert.equal(byMonth.json.window.bsMonth, 8);
    assert.equal(byMonth.json.window.bsYear, 2083);
    assert.equal(byMonth.json.window.bsFiscalYear, '2083-84');
    assert.equal(byRange.json.window.calendar, 'AD');

    // Only the 2026-11-20 journal falls in Mangsir 2083.
    assert.equal(byMonth.json.totals.periodDebit, AMOUNTS[2]);
    assert.equal(byMonth.json.totals.periodCredit, AMOUNTS[2]);
  });

  test('a BS quarter spans its three months, not one', async () => {
    const kartik = month(2083, 7);
    const mangsir = month(2083, 8);
    const poush = month(2083, 9);
    const byQuarter = await trialBalance('bsQuarter=2083-Q2');
    const byRange = await trialBalance(`from=${kartik.adDate}&to=${poush.adEndDate}`);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));

    assert.deepEqual(figures(byQuarter.json), figures(byRange.json));
    assert.equal(byQuarter.json.window.calendar, 'BS');
    assert.equal(byQuarter.json.window.fromAd, kartik.adDate);
    assert.equal(byQuarter.json.window.toAd, poush.adEndDate);
    assert.match(byQuarter.json.window.label, /^Q2 2083 BS/);
    assert.equal(byQuarter.json.window.bsQuarter, 'Q2');
    assert.ok(byQuarter.json.window.fromAd <= mangsir.adDate);
    // Kartik's and Mangsir's journals are both inside Q2 (2026-10-25, 2026-11-20).
    assert.equal(byQuarter.json.totals.periodDebit, AMOUNTS[1] + AMOUNTS[2]);
  });

  test('a BS fiscal year spans Shrawan to the next Ashad end', async () => {
    const fyRows = months.filter((row) => row.fiscalYear === '2083-84');
    assert.ok(fyRows.length >= 12, 'a whole fiscal year must be seeded');
    const adFrom = fyRows.map((row) => row.adDate).sort()[0];
    const adTo = fyRows.map((row) => row.adEndDate).sort().slice(-1)[0];

    const byFy = await trialBalance('bsFiscalYear=2083-84');
    const byRange = await trialBalance(`from=${adFrom}&to=${adTo}`);
    assert.equal(byFy.status, 200, JSON.stringify(byFy.json));

    assert.deepEqual(figures(byFy.json), figures(byRange.json));
    assert.equal(byFy.json.window.label, 'FY 2083-84 BS');
    assert.equal(byFy.json.window.fromAd, adFrom);
    assert.equal(byFy.json.window.toAd, adTo);
    assert.equal(byFy.json.window.bsFiscalYear, '2083-84');
    // All three journals are inside FY 2083-84, and the year is the widest window.
    assert.equal(byFy.json.totals.periodDebit, AMOUNTS.reduce((sum, amount) => sum + amount, 0));
  });

  test('asOf returns the cumulative read up to that day', async () => {
    const asOf = month(2083, 8).adEndDate;
    const fyRows = months.filter((row) => row.fiscalYear === '2083-84');
    const fyStart = fyRows.map((row) => row.adDate).sort()[0];

    const byAsOf = await trialBalance(`asOf=${asOf}`);
    const byRange = await trialBalance(`from=${fyStart}&to=${asOf}`);
    assert.equal(byAsOf.status, 200, JSON.stringify(byAsOf.json));

    assert.deepEqual(figures(byAsOf.json), figures(byRange.json));
    assert.equal(byAsOf.json.window.calendar, 'AD');
    // `asOf` reads cumulatively from the fiscal-year start, so the window names
    // the days the SQL actually filtered, not just the as-of day.
    assert.equal(byAsOf.json.window.fromAd, fyStart);
    assert.equal(byAsOf.json.window.toAd, asOf);
    assert.equal(byAsOf.json.window.label, `${fyStart} → ${asOf}`);
    assert.equal(byAsOf.json.window.bsFrom, null);
    // The same cumulative read as the BS month window's own AD twin.
    assert.equal(byAsOf.json.totals.periodDebit, AMOUNTS[0] + AMOUNTS[1] + AMOUNTS[2]);
  });

  test('the ledger summary and balance sheet read the same window', async () => {
    const mangsir = month(2083, 8);
    const summary = await get(
      `/api/accounting/statements/bs-summary?branchId=${encodeURIComponent(BR)}&bsMonth=2083-08`,
      tokens.accountant
    );
    assert.equal(summary.status, 200, JSON.stringify(summary.json));
    assert.equal(summary.json.window.fromAd, mangsir.adDate);
    assert.equal(summary.json.window.toAd, mangsir.adEndDate);

    // A balance sheet is a point in time: the period's last day, not its range.
    const balanceSheet = await get(
      `/api/accounting/statements/balance-sheet?branchId=${encodeURIComponent(BR)}&bsMonth=2083-08`,
      tokens.accountant
    );
    assert.equal(balanceSheet.status, 200, JSON.stringify(balanceSheet.json));
    // The statement is read as of the period's last day; the window still names
    // the period the operator chose in both calendars.
    assert.equal(balanceSheet.json.asOf, mangsir.adEndDate);
    assert.equal(balanceSheet.json.window.toAd, mangsir.adEndDate);
    assert.equal(balanceSheet.json.window.fromAd, mangsir.adDate);
    assert.equal(balanceSheet.json.window.label, `${mangsir.bsMonthName} 2083 BS`);
  });

  test('a refused window is a coded 400, never an empty statement', async () => {
    const beyond = await trialBalance('bsMonth=2099-01');
    assert.equal(beyond.status, 400);
    assert.equal(beyond.json.code, 'BS_PERIOD_NOT_SEEDED');
    assert.match(beyond.json.message, /BS Calendar Utility/);

    const conflict = await trialBalance('bsMonth=2083-08&from=2026-01-01');
    assert.equal(conflict.status, 400);
    assert.equal(conflict.json.code, 'CONFLICTING_WINDOW');

    const bothCalendars = await trialBalance('calendar=AD&bsMonth=2083-08');
    assert.equal(bothCalendars.status, 400);
    assert.equal(bothCalendars.json.code, 'CONFLICTING_WINDOW');

    const malformed = await trialBalance('bsMonth=2083-13');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');

    const badCalendar = await trialBalance('calendar=NEPALI&from=2026-11-17&to=2026-11-20');
    assert.equal(badCalendar.status, 400);
    assert.equal(badCalendar.json.code, 'INVALID_CALENDAR');

    const badQuarter = await trialBalance('bsQuarter=2083-Q9');
    assert.equal(badQuarter.status, 400);
    assert.equal(badQuarter.json.code, 'INVALID_BS_QUARTER');

    const badFy = await trialBalance('bsFiscalYear=2083-84-85');
    assert.equal(badFy.status, 400);
    assert.equal(badFy.json.code, 'INVALID_BS_FISCAL_YEAR');
  });

  test('calendar=AD bypasses the month dimension; a BS selector reads it', async () => {
    const seen: string[] = [];
    const recorder = {
      query: async (sql: string, params?: any[]) => {
        seen.push(sql);
        return (pgPool as any).query(sql, params);
      },
    };

    const ad = await resolveStatementWindow(
      recorder as any,
      { from: '2026-11-17', to: '2026-12-16' },
      'TRIAL_BALANCE',
      { branchId: BR, empty: false }
    );
    assert.equal(ad.periodWindow.calendar, 'AD');
    assert.equal(ad.from, '2026-11-17');
    assert.equal(ad.to, '2026-12-16');
    assert.equal(
      seen.some((sql) => /bs_months/i.test(sql)),
      false,
      'an AD window must filter *_date_ad directly, never read bs_months'
    );

    invalidateBsMonthDimension();
    seen.length = 0;
    const bs = await resolveStatementWindow(
      recorder as any,
      { bsMonth: '2083-08' },
      'TRIAL_BALANCE',
      { branchId: BR, empty: false }
    );
    assert.equal(bs.periodWindow.calendar, 'BS');
    assert.equal(
      seen.some((sql) => /bs_months/i.test(sql)),
      true,
      'a BS month must resolve through bs_months before the predicate'
    );
    assert.deepEqual([bs.from, bs.to], [bs.periodWindow.adFrom, bs.periodWindow.adTo]);
  });

  test('an international tenant is forced to AD and refused a BS period', async () => {
    const mangsir = month(2083, 8);
    const adQuery = `from=${mangsir.adDate}&to=${mangsir.adEndDate}`;
    const adBaseline = await trialBalance(adQuery);
    assert.equal(adBaseline.status, 200, JSON.stringify(adBaseline.json));

    setCompanyCalendarSettings({
      dualDateEnabled: false,
      defaultCalendar: 'AD',
      businessTimeZone: 'Asia/Kathmandu',
    });
    try {
      const refused = await trialBalance('bsMonth=2083-08');
      assert.equal(refused.status, 400);
      assert.equal(refused.json.code, 'DUAL_DATE_DISABLED');
      assert.match(refused.json.message, /dual-date reporting is disabled/i);

      const refusedQuarter = await trialBalance('bsQuarter=2083-Q2');
      assert.equal(refusedQuarter.status, 400);
      assert.equal(refusedQuarter.json.code, 'DUAL_DATE_DISABLED');

      // The AD read still works, unchanged — the switch hides a calendar, it
      // does not break the ledger.
      const ad = await trialBalance(adQuery);
      assert.equal(ad.status, 200, JSON.stringify(ad.json));
      assert.deepEqual(figures(ad.json), figures(adBaseline.json));
    } finally {
      resetCompanyCalendarSettings();
    }

    const restored = await trialBalance('bsMonth=2083-08');
    assert.equal(restored.status, 200, 'turning dual dates back on restores the BS window');
    assert.equal(restored.json.window.calendar, 'BS');
  });
});
