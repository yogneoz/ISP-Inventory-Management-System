/**
 * Purchase VAT register API — real Express app against a throwaway PostgreSQL.
 *
 * The register is a PERIOD read: a BS month, quarter or fiscal year is ONE
 * canonical selector, resolved on the server through `resolveStatementWindow`
 * before any SQL runs. This suite pins that contract:
 *
 *   1. TWINS — a BS month, quarter and fiscal year each list exactly the rows
 *      of their AD twin, and the three windows really have different bounds.
 *   2. TOTALS — the aggregate (taxable/VAT/grand/unpaid) is computed over the
 *      same resolved window as the list, and the CSV walk (`all=1`) reads it too.
 *   3. REFUSALS — a bare, unseeded, conflicting or malformed period is a coded
 *      400, never an unbounded list and never a 500. gl-view gates the read.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_vat_register_test';
const BR_A = 'VRBRA';
const BR_B = 'VRBRB';
/** The month the fixture invoices sit in, and their dates. */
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
  super: { id: 'vr-super', email: 'vr-super@example.com', name: 'VR Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'vr-accountant-a', email: 'vr-accountant-a@example.com', name: 'VR Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  frontdesk: { id: 'vr-frontdesk', email: 'vr-frontdesk@example.com', name: 'VR Front Desk', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('purchase VAT register API (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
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
    request(`/api/accounting/vat-register${query ? `?${query}` : ''}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'VAT Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'VAT Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('vr-fy', 'VRFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    const invoice = async (
      id: string,
      no: string,
      dateAD: string,
      branch: string,
      taxable: number,
      vat: number,
      status = 'UNPAID'
    ) => {
      await db.query(
        `INSERT INTO purchase_invoices
           (id, invoice_number, supplier_name, branch_id, invoice_date_ad, invoice_date_bs,
            taxable_amount, vat_amount, non_taxable_amount, grand_total, payment_status,
            amount_paid, fiscal_year_id, items)
         VALUES ($1, $2, 'VAT Supplier', $3, $4::date, '2083-04-25',
                 $5, $6, 0, $5::numeric + $6::numeric, $7, 0, 'vr-fy', '[]'::jsonb)`,
        [id, no, branch, dateAD, taxable, vat, status]
      );
    };
    // The anchored month (BS 2083-04): one taxable and one zero-rated invoice.
    await invoice('vr-a1', 'VR-PI-1', ANCHOR, BR_A, 1000, 130);
    await invoice('vr-a2', 'VR-PI-2', '2026-08-12', BR_A, 500, 0);
    // Still inside BS Q1, in the other branch.
    await invoice('vr-b1', 'VR-PI-3', '2026-09-05', BR_B, 2000, 260);
    // The next BS quarter.
    await invoice('vr-a3', 'VR-PI-4', QUARTER_END, BR_A, 3000, 390);
    // A later month, so the anchored month is not the whole year.
    await invoice('vr-a4', 'VR-PI-5', '2027-02-10', BR_A, 3000, 390);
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
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture invoices');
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

    const rowsOf = (body: any) => (body.items || []).map((row: any) => row.invoiceNumber).sort();

    // 1. BS MONTH — the month's own bounds, its AD twin's rows, and totals that
    //    belong to the same window.
    const byMonth = await read(`calendar=BS&bsMonth=${month}&limit=25`, tokens.super);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.window.bsMonth, monthRow.bsMonth);
    assert.match(String(byMonth.json.window.label), /BS/);
    const adMonth = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}&limit=25`, tokens.super);
    assert.equal(adMonth.status, 200, JSON.stringify(adMonth.json));
    assert.equal(adMonth.json.window.calendar, 'AD');
    assert.deepEqual(rowsOf(byMonth.json), rowsOf(adMonth.json), 'the BS month must list its AD twin rows');
    assert.deepEqual(rowsOf(byMonth.json), ['VR-PI-1', 'VR-PI-2']);
    assert.equal(byMonth.json.sums.vat, 130, 'the VAT total is that month\'s own');
    assert.equal(byMonth.json.sums.taxable, 1500);
    assert.equal(byMonth.json.totalItems, 2);

    // 2. BS QUARTER — an AD twin again, wider than the month.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}&limit=25`, tokens.super);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}&limit=25`, tokens.super);
    assert.deepEqual(rowsOf(byQuarter.json), rowsOf(adQuarter.json), 'the BS quarter must list its AD twin rows');
    assert.deepEqual(rowsOf(byQuarter.json), ['VR-PI-1', 'VR-PI-2', 'VR-PI-3', 'VR-PI-4']);
    assert.equal(byQuarter.json.sums.vat, 130 + 260 + 390);

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}&limit=25`, tokens.super);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}&limit=25`, tokens.super);
    assert.deepEqual(rowsOf(byYear.json), rowsOf(adYear.json), 'the BS fiscal year must list its AD twin rows');
    assert.equal(byYear.json.totalItems, 5);

    // The three windows really read different days, so a preset cannot resolve
    // to a default and still pass.
    const bounds = [byMonth, byQuarter, byYear].map(
      (body) => `${body.json.window.fromAd}|${body.json.window.toAd}`
    );
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    // 4. CSV WALK — `all=1` reads the same window and filters.
    const csvMonth = await read(`calendar=BS&bsMonth=${month}&all=1`, tokens.super);
    assert.equal(csvMonth.status, 200, JSON.stringify(csvMonth.json));
    assert.deepEqual(rowsOf(csvMonth.json), rowsOf(byMonth.json), 'the export walks the same window as the list');
    assert.equal(csvMonth.json.window.fromAd, monthRow.adFrom);

    // 5. A window the invoices are not in lists nothing.
    const emptyMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months
          WHERE ad_date <= $1::date AND ad_end_date >= $1::date`,
        ['2026-12-15']
      )
    ).rows[0];
    const away = await read(
      `calendar=BS&bsMonth=${emptyMonth.bsYear}-${String(emptyMonth.bsMonth).padStart(2, '0')}&limit=25`,
      tokens.super
    );
    assert.equal(away.status, 200, JSON.stringify(away.json));
    assert.deepEqual(away.json.items, []);
    assert.equal(away.json.sums.vat, 0);

    // 6. The register's own rate switch stays a server filter inside the window.
    const taxable = await read(`calendar=BS&bsMonth=${month}&vatType=TAXABLE&limit=25`, tokens.super);
    assert.deepEqual(rowsOf(taxable.json), ['VR-PI-1']);
    assert.equal(taxable.json.sums.vat, 130);

    // 7. A branch account sees its own rows inside the same window.
    const own = await read(`calendar=BS&bsQuarter=${quarter}&limit=25`, tokens.accountantA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.deepEqual(rowsOf(own.json), ['VR-PI-1', 'VR-PI-2', 'VR-PI-4']);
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
  });

  test('gl-view gates the read and a signed-out request is refused', async () => {
    const monthWindow = 'from=2026-08-01&to=2026-08-31';
    assert.equal((await read(`${monthWindow}&limit=25`, tokens.frontdesk)).status, 403);
    assert.equal((await read(`${monthWindow}&limit=25`)).status, 401);
  });
});
