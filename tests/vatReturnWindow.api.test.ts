/**
 * Filed VAT return — the window contract, against a real Express app and a
 * throwaway PostgreSQL.
 *
 * The return is a period read: a BS month, quarter or fiscal year is ONE
 * canonical selector, resolved on the server through `resolveStatementWindow`
 * before any document SQL runs. This suite pins that rule:
 *
 *   1. TWINS — a BS month, quarter and fiscal year each return exactly the rows
 *      and totals of their AD twin, and the three windows differ.
 *   2. ONE WINDOW — the document rows, the totals and the ledger tie-out read
 *      the resolved bounds, and the payload names the `window` it read.
 *   3. FILING (§8) — a filed return is one accounting month: a window that is
 *      one calendar month names its `period.key`; a wider window reports and
 *      says why it cannot file.
 *   4. REFUSALS — a bare, unseeded, conflicting or malformed period is a coded
 *      400, never an unbounded read and never a 500.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_vat_return_window_test';
const BR_A = 'VRWINA';
const BR_B = 'VRWINB';
const ANCHOR = '2026-08-10';
const QUARTER_LAST_DAY = '2026-10-17';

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
  super: { id: 'vrw-super', email: 'vrw-super@example.com', name: 'VRW Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  frontdesk: { id: 'vrw-frontdesk', email: 'vrw-frontdesk@example.com', name: 'VRW Front Desk', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('filed VAT return window (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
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
    request(`/api/accounting/vat-return${query ? `?${query}` : ''}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'VAT Window Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'VAT Window Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('vrw-fy', 'VRWFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    const sale = async (id: string, no: string, dateAD: string, branch: string, taxable: number, vat: number, nonTaxable = 0) => {
      await db.query(
        `INSERT INTO sales_invoices
           (id, invoice_number, customer_name, branch_id, invoice_date_ad, invoice_date_bs,
            taxable_amount, vat_amount, non_taxable_amount, grand_total, status, fiscal_year_id)
         VALUES ($1, $2, 'VAT Window Customer', $3, $4::date, '2083-04-25',
                 $5, $6, $7, $5::numeric + $6::numeric + $7::numeric, 'POSTED', 'vrw-fy')`,
        [id, no, branch, dateAD, taxable, vat, nonTaxable]
      );
    };
    // The anchored BS month (2083-04) holds two sales, one of them zero-rated.
    await sale('vrw-s1', 'VRW-SI-1', ANCHOR, BR_A, 1000, 130);
    await sale('vrw-s2', 'VRW-SI-2', '2026-08-12', BR_A, 500, 0, 200);
    // Still inside BS Q1, in the other branch.
    await sale('vrw-s3', 'VRW-SI-3', '2026-09-05', BR_B, 2000, 260);
    // The last day of BS Q1.
    await sale('vrw-s4', 'VRW-SI-4', QUARTER_LAST_DAY, BR_A, 3000, 390);
    // A later month, so the anchored month is not the whole fiscal year.
    await sale('vrw-s5', 'VRW-SI-5', '2027-02-10', BR_A, 3000, 390);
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
    // Seed the bundled BS calendar for the fixture's fiscal year so the month
    // dimension is a complete Shrawan-to-Ashad set.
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture documents');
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

    const docs = (body: any) => (body.annex.rows || []).map((row: any) => row.docNumber).sort();

    // 1. BS MONTH — the month's own bounds, its AD twin's rows AND totals.
    const byMonth = await read(`calendar=BS&bsMonth=${month}`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.window.bsMonth, monthRow.bsMonth);
    assert.equal(byMonth.json.period.startDateAD, monthRow.adFrom, 'the return reports the window it read');
    assert.equal(byMonth.json.period.endDateAD, monthRow.adTo);
    const adMonth = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.deepEqual(docs(byMonth.json), docs(adMonth.json), 'the BS month must list its AD twin rows');
    assert.deepEqual(byMonth.json.totals, adMonth.json.totals, 'and the same totals');
    assert.deepEqual(docs(byMonth.json), ['VRW-SI-1', 'VRW-SI-2']);
    assert.equal(byMonth.json.totals.outputVat, 130);
    // The standard sale is taxed; the 0% sale is reported under the one heading
    // that is true for it — exempt, not standard-rated.
    assert.equal(byMonth.json.totals.taxableSales, 1000);
    assert.equal(byMonth.json.totals.exemptSales, 500 + 200);

    // 2. BS QUARTER — an AD twin again, wider than the month.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}`, tokens.super);
    assert.deepEqual(docs(byQuarter.json), docs(adQuarter.json), 'the BS quarter must list its AD twin rows');
    assert.deepEqual(byQuarter.json.totals, adQuarter.json.totals);
    assert.deepEqual(docs(byQuarter.json), ['VRW-SI-1', 'VRW-SI-2', 'VRW-SI-3', 'VRW-SI-4']);
    assert.equal(byQuarter.json.totals.outputVat, 130 + 260 + 390);

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}`, tokens.super);
    assert.deepEqual(docs(byYear.json), docs(adYear.json), 'the BS fiscal year must list its AD twin rows');
    assert.deepEqual(byYear.json.totals, adYear.json.totals);

    // The three windows really read different days.
    const bounds = [byMonth, byQuarter, byYear].map(
      (body) => `${body.json.window.fromAd}|${body.json.window.toAd}`
    );
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. ONE ACCOUNTING MONTH — a window of exactly one calendar month names its
    //    filing key (§8 filing stays on gl_periods); a wider window says why not.
    const calendarMonth = await read('from=2026-08-01&to=2026-08-31', tokens.super);
    assert.equal(calendarMonth.status, 200, JSON.stringify(calendarMonth.json));
    assert.equal(calendarMonth.json.period.key, '2026-08', 'one calendar month is the filing month');
    assert.equal(calendarMonth.json.period.singleMonth, true);
    assert.equal(byMonth.json.period.key, null, 'a BS month can span two accounting months');
    assert.equal(byMonth.json.period.singleMonth, false);
    assert.equal(byMonth.json.filing.allowed, false);
    assert.match(String(byMonth.json.filing.reason), /one accounting month/i);

    // 5. A window the documents are not in lists nothing, with zero totals.
    const emptyMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        ['2026-12-15']
      )
    ).rows[0];
    const away = await read(
      `calendar=BS&bsMonth=${emptyMonth.bsYear}-${String(emptyMonth.bsMonth).padStart(2, '0')}`,
      tokens.super
    );
    assert.equal(away.status, 200, JSON.stringify(away.json));
    assert.deepEqual(away.json.annex.rows, []);
    assert.equal(away.json.totals.outputVat, 0);
    assert.equal(away.json.totals.inputVat, 0);
  });

  test('refuses a bare, unseeded, conflicting or malformed period with the coded error', async () => {
    const bare = await read('', tokens.super);
    assert.equal(bare.status, 400, JSON.stringify(bare.json));
    assert.equal(bare.json.code, 'EMPTY_WINDOW');

    const filterOnly = await read('branchId=' + BR_A, tokens.super);
    assert.equal(filterOnly.status, 400, JSON.stringify(filterOnly.json));
    assert.equal(filterOnly.json.code, 'EMPTY_WINDOW');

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
  });

  test('gl-view gates the read and a signed-out request is refused', async () => {
    const window = 'from=2026-08-01&to=2026-08-31';
    assert.equal((await read(window, tokens.frontdesk)).status, 403);
    assert.equal((await read(window)).status, 401);
  });
});
