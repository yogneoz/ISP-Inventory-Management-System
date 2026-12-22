/**
 * Cheque register API — real Express app against a throwaway PostgreSQL.
 *
 * The register never stores a lifecycle status; it derives one. This suite pins
 * that derivation and the read around it:
 *
 *   1. STATUS — a cheque matched to a bank statement line is CLEARED, a cheque
 *      dated in the future is PENDING, and a past cheque with no match is
 *      UNCLEARED. A voucher with no cheque number never appears.
 *   2. VALUE — the register shows the voucher's amount once (its debit total),
 *      the direction follows the voucher type, and the uncleared figure is the
 *      value of everything not yet cleared.
 *   3. SCOPE — the branch filter isolates a branch, a branch-bound user cannot
 *      widen or read another branch, and gl-view gates the read.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_cheque_test';
const BR_A = 'CQBR';
const BR_B = 'CQB2';
const FROM = '2026-08-01';
const TO = '2027-01-31';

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
  super: { id: 'cq-super', email: 'cq-super@example.com', name: 'CQ Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'cq-accountant-a', email: 'cq-accountant-a@example.com', name: 'CQ Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  frontdesk: { id: 'cq-frontdesk', email: 'cq-frontdesk@example.com', name: 'CQ Front Desk', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('cheque register API (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;
  // Loaded after the throwaway URL is installed: the fixture module reaches
  // the server's calendar config, and importing it before the environment
  // switch would bind the app's pool to the application database.
  let ensureBs: (db: any, dates: string[]) => Promise<Map<string, string>>;

  async function request(pathName: string, token?: string, init?: RequestInit) {
    const headers: Record<string, string> = token ? { authorization: 'Bearer ' + token } : {};
    if (init?.body) headers['content-type'] = 'application/json';
    const res = await fetch('http://127.0.0.1:' + port + pathName, { ...(init || {}), headers });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  /** A write: the register's manual-cheque POST/PATCH surface. */
  const mutate = (pathName: string, method: string, body: unknown, token?: string) =>
    request(pathName, token, { method, body: JSON.stringify(body) });

  const cheques = (query: string, token?: string) =>
    request(`/api/accounting/cheques?${query}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Cheque Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Cheque Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, status, credit_limit)
       VALUES ('cq-cust-1', 'cq-cust-1', 'Credit Customer', '9800000000', $1, 'ACTIVE', 0)`,
      [BR_A]
    );
    await db.query(
      `INSERT INTO suppliers (id, supplier_code, name, contact_person, phone, status)
       VALUES ('cq-sup-1', 'CQ-SUP-1', 'Credit Supplier', 'CQ Contact', '9800000001', 'ACTIVE')`
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('cq-fy', 'CQFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
       VALUES ('cq-period', 'cq-fy', 'CQ-P', '2026-07-17', '2083-04-01', '2027-07-16', '2084-03-31', 'OPEN')`
    );
    await db.query(
      `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
       VALUES ('cq-grp-asset', 'CQGA', 'CQ Cash', 'ASSET', 'CURRENT_ASSET', 'DEBIT'),
              ('cq-grp-liab', 'CQGL', 'CQ Payables', 'LIABILITY', 'CURRENT_LIABILITY', 'CREDIT'),
              ('cq-grp-rev', 'CQGR', 'CQ Revenue', 'INCOME', 'REVENUE', 'CREDIT')`
    );
    await db.query(
      `INSERT INTO gl_accounts (id, code, name, group_id)
       VALUES ('cq-acc-cash', 'CQ-1000', 'CQ Cash', 'cq-grp-asset'),
              ('cq-acc-rev', 'CQ-4000', 'CQ Revenue', 'cq-grp-rev')`
    );
    // Posting defaults the clearance posting resolves: a bank ledger to receive
    // or pay the money, and an AR control account carrying the customer
    // subledger the credit invoice left open.
    await db.query(
      `INSERT INTO gl_accounts
         (id, code, name, group_id, posting_role, account_kind, subledger_type, is_control, is_active, normal_balance)
       VALUES ('cq-acc-bank', 'CQ-1010', 'CQ Bank', 'cq-grp-asset', 'BANK', 'BANK', 'NONE', FALSE, TRUE, 'D'),
              ('cq-acc-ar', 'CQ-1200', 'CQ Receivables', 'cq-grp-asset', 'AR_CONTROL', 'OTHER', 'CUSTOMER', TRUE, TRUE, 'D'),
              ('cq-acc-ap', 'CQ-2100', 'CQ Payables', 'cq-grp-liab', 'AP_CONTROL', 'OTHER', 'SUPPLIER', TRUE, TRUE, 'C')`
    );
    await db.query(
      `INSERT INTO gl_subledgers (id, code, name, subledger_type, main_account_id, party_id, is_active)
       VALUES ('cq-book-ar', 'CQ-AR-BOOK', 'CQ AR Book', 'CUSTOMER', 'cq-acc-ar', NULL, TRUE),
              ('cq-book-ap', 'CQ-AP-BOOK', 'CQ AP Book', 'SUPPLIER', 'cq-acc-ap', NULL, TRUE)`
    );

    const voucher = async (
      id: string,
      no: string,
      date: string,
      dateBs: string,
      branch: string,
      voucherType: string,
      amount: number,
      chequeNo: string | null,
      chequeDate: string | null
    ) => {
      await db.query(
        `INSERT INTO gl_journals
           (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id,
            voucher_type, cheque_no, cheque_date_ad, cheque_date_bs, status, memo)
        VALUES ($1, $2, $3, $4, 'cq-fy', 'cq-period', $5, $6, $7, $8,
                CASE WHEN $8::date IS NULL THEN NULL ELSE '2083-04-25' END, 'POSTED', $2::varchar || ' memo')`,
        [id, no, date, dateBs, branch, voucherType, chequeNo, chequeDate]
      );
      await db.query(
        `INSERT INTO gl_journal_lines
           (id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit)
         VALUES ($1, $2, $3, $4, 1, 'cq-acc-cash', $5, $6, 0),
                ($7, $2, $3, $4, 2, 'cq-acc-rev', $5, 0, $6)`,
        [id + '-l1', id, date, dateBs, branch, amount, id + '-l2']
      );
    };

    await voucher('cq-u', 'CQ-JV-1', '2026-08-10', '2083-04-25', BR_A, 'CASH_RECEIPT', 1000, 'CH-1001', '2026-08-10');
    await voucher('cq-c', 'CQ-JV-2', '2026-08-12', '2083-04-27', BR_A, 'CASH_RECEIPT', 2000, 'CH-1002', '2026-08-12');
    // Post-dated: dated after the fixture's "today".
    await voucher('cq-p', 'CQ-JV-3', '2026-08-14', '2083-04-29', BR_A, 'CASH_PAYMENT', 3000, 'CH-2001', '2027-01-15');
    // A voucher with a cheque but no cash direction, and one with no cheque at all.
    await voucher('cq-v', 'CQ-JV-4', '2026-08-20', '2083-05-04', BR_A, 'JOURNAL', 500, 'CH-3001', '2026-08-20');
    await voucher('cq-none', 'CQ-JV-5', '2026-08-11', '2083-04-26', BR_A, 'CASH_RECEIPT', 999, null, null);
    await voucher('cq-b', 'CQ-JV-6', '2026-08-13', '2083-04-28', BR_B, 'CASH_RECEIPT', 4000, 'CH-4001', '2026-08-13');

    // The reconciliation workspace matched a statement line to CQ-JV-2's money leg.
    await db.query(
      `INSERT INTO bank_statement_lines
         (id, bank_account_id, statement_date, statement_date_bs, description, amount,
          import_batch_id, import_source, fingerprint, matched_journal_line_id)
       VALUES ('cq-bsl', 'cq-acc-cash', '2026-08-13', '2083-04-28', 'CH-1002 cleared', 2000,
               'cq-batch', 'CSV', 'cq-fp-1', 'cq-c-l1')`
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

  test('derives cleared, uncleared and post-dated status from the evidence', async () => {
    const res = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const body = res.json;

    const byNo = Object.fromEntries(body.rows.map((row: any) => [row.chequeNo, row]));
    assert.equal(byNo['CH-1001'].status, 'UNCLEARED');
    assert.equal(byNo['CH-1002'].status, 'CLEARED');
    assert.equal(byNo['CH-2001'].status, 'PENDING');
    assert.equal(byNo['CH-3001'].status, 'UNCLEARED');
    assert.equal(byNo['CH-4001'].status, 'UNCLEARED');
    assert.ok(!byNo['CH-NONE'], 'a voucher without a cheque number must not appear');

    assert.equal(byNo['CH-1001'].amount, 1000, 'the voucher amount is counted once');
    assert.equal(byNo['CH-1001'].direction, 'RECEIVED');
    assert.equal(byNo['CH-2001'].direction, 'ISSUED');
    assert.equal(byNo['CH-3001'].direction, 'VOUCHER');

    assert.equal(byNo['CH-2001'].ageDays < 0, true, 'a post-dated cheque has a negative age');

    assert.equal(body.totals.cheques, 5);
    assert.equal(body.totals.amount, 10500);
    assert.equal(body.totals.cleared, 1);
    assert.equal(body.totals.pending, 1);
    assert.equal(body.totals.uncleared, 3);
    assert.equal(body.totals.unclearedAmount, 1000 + 3000 + 500 + 4000);
  });

  test('filters by status and by branch', async () => {
    const cleared = await cheques(`from=${FROM}&to=${TO}&status=CLEARED`, tokens.super);
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.deepEqual(cleared.json.rows.map((row: any) => row.chequeNo), ['CH-1002']);

    const pending = await cheques(`from=${FROM}&to=${TO}&status=PENDING`, tokens.super);
    assert.deepEqual(pending.json.rows.map((row: any) => row.chequeNo), ['CH-2001']);

    const branchB = await cheques(`from=${FROM}&to=${TO}&branchId=${BR_B}`, tokens.super);
    assert.deepEqual(branchB.json.rows.map((row: any) => row.chequeNo), ['CH-4001']);
    assert.equal(branchB.json.totals.amount, 4000);
  });

  test('refuses a periodless read with the coded 400, and a bad range', async () => {
    // A register reads the period its caller named: a bare request is refused
    // rather than answered with an unbounded or defaulted window.
    const bare = await cheques('', tokens.super);
    assert.equal(bare.status, 400, JSON.stringify(bare.json));
    assert.equal(bare.json.code, 'EMPTY_WINDOW');

    const statusOnly = await cheques('status=CLEARED', tokens.super);
    assert.equal(statusOnly.status, 400, JSON.stringify(statusOnly.json));
    assert.equal(statusOnly.json.code, 'EMPTY_WINDOW');

    assert.equal((await cheques('from=2026-13-01&to=2026-12-31', tokens.super)).status, 400);
    assert.equal((await cheques('from=2027-01-01&to=2026-12-31', tokens.super)).status, 400);
    assert.equal((await cheques(`from=${FROM}&to=${TO}&status=BOGUS`, tokens.super)).status, 400);
  });

  test('reads a BS month, quarter and fiscal year as the AD twin of its resolved bounds', async () => {
    // The register is a period read: the preset is the whole window, and the
    // server resolves it through the shared rule before its SQL runs. Seed the
    // bundled BS calendar for the fixture's fiscal year so the dimension is a
    // complete Shrawan-to-Ashad set, not the few days other tests touch.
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
        ['2026-08-10']
      )
    ).rows[0];
    assert.ok(monthRow, 'the seeded BS calendar must cover the fixture cheque dates');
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

    const read = (query: string) => cheques(query, tokens.super);
    const rowsOf = (body: any) => body.rows;
    const twin = await read(`from=${monthRow.adFrom}&to=${monthRow.adTo}`);

    // 1. BS MONTH — the month's own bounds, and exactly its AD twin's rows.
    const byMonth = await read(`calendar=BS&bsMonth=${month}`);
    assert.equal(byMonth.status, 200, JSON.stringify(byMonth.json));
    assert.equal(byMonth.json.window.calendar, 'BS');
    assert.equal(byMonth.json.window.fromAd, monthRow.adFrom);
    assert.equal(byMonth.json.window.toAd, monthRow.adTo);
    assert.equal(byMonth.json.window.bsMonth, monthRow.bsMonth);
    assert.match(String(byMonth.json.window.label), /BS/);
    assert.equal(byMonth.json.from, monthRow.adFrom, 'the payload names the window it read');
    assert.equal(byMonth.json.to, monthRow.adTo);
    assert.deepEqual(rowsOf(byMonth.json), rowsOf(twin.json), 'the BS month must list its AD twin rows');
    // CH-1001, CH-1002 and the branch-B CH-4001 are dated in this month; the
    // 20 August voucher and the post-dated January cheque are not.
    assert.equal(byMonth.json.rows.length, 3, 'the fixture cheques sit in this month');

    // 2. BS QUARTER — an AD twin again.
    const byQuarter = await read(`calendar=BS&bsQuarter=${quarter}`);
    assert.equal(byQuarter.status, 200, JSON.stringify(byQuarter.json));
    assert.equal(byQuarter.json.window.fromAd, quarterBounds.adFrom);
    assert.equal(byQuarter.json.window.toAd, quarterBounds.adTo);
    const adQuarter = await read(`from=${quarterBounds.adFrom}&to=${quarterBounds.adTo}`);
    assert.deepEqual(rowsOf(byQuarter.json), rowsOf(adQuarter.json), 'the BS quarter must list its AD twin rows');

    // 3. BS FISCAL YEAR — Shrawan to Ashad, and its AD twin.
    const byYear = await read(`calendar=BS&bsFiscalYear=${monthRow.fiscalYear}`);
    assert.equal(byYear.status, 200, JSON.stringify(byYear.json));
    assert.equal(byYear.json.window.fromAd, fiscalYearBounds.adFrom);
    assert.equal(byYear.json.window.toAd, fiscalYearBounds.adTo);
    const adYear = await read(`from=${fiscalYearBounds.adFrom}&to=${fiscalYearBounds.adTo}`);
    assert.deepEqual(rowsOf(byYear.json), rowsOf(adYear.json), 'the BS fiscal year must list its AD twin rows');

    // The three windows really read different days, so a preset cannot resolve
    // to a default and still pass.
    const bounds = [byMonth, byQuarter, byYear].map(
      (body) => `${body.json.window.fromAd}|${body.json.window.toAd}`
    );
    assert.equal(new Set(bounds).size, 3, `the month, quarter and year are different windows: ${bounds}`);

    const awayMonth = (
      await db.query(
        `SELECT bs_year AS "bsYear", bs_month AS "bsMonth" FROM bs_months
          WHERE ad_date > $1::date ORDER BY ad_date LIMIT 1`,
        [TO]
      )
    ).rows[0];
    const away = await read(
      `calendar=BS&bsMonth=${awayMonth.bsYear}-${String(awayMonth.bsMonth).padStart(2, '0')}`
    );
    assert.equal(away.status, 200, JSON.stringify(away.json));
    assert.deepEqual(away.json.rows, [], 'a window the cheques are not in lists nothing');

    // 4. REFUSALS — coded 400s, never a 500 and never a defaulted window.
    const unseeded = await read('calendar=BS&bsMonth=2050-01');
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const unseededQuarter = await read('calendar=BS&bsQuarter=2050-Q2');
    assert.equal(unseededQuarter.status, 400, JSON.stringify(unseededQuarter.json));
    assert.equal(unseededQuarter.json.code, 'BS_PERIOD_NOT_SEEDED');

    const conflicting = await read(`calendar=BS&bsMonth=${month}&to=${monthRow.adTo}`);
    assert.equal(conflicting.status, 400, JSON.stringify(conflicting.json));
    assert.equal(conflicting.json.code, 'CONFLICTING_WINDOW');

    const malformed = await read('calendar=BS&bsMonth=2083-13');
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.equal(malformed.json.code, 'INVALID_BS_MONTH');
  });

  test('a branch-bound user cannot widen or read another branch', async () => {
    assert.equal((await cheques(`from=${FROM}&to=${TO}&branchId=ALL`, tokens.accountantA)).status, 403);
    assert.equal((await cheques(`from=${FROM}&to=${TO}&branchId=${BR_B}`, tokens.accountantA)).status, 403);

    const own = await cheques(`from=${FROM}&to=${TO}`, tokens.accountantA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.equal(own.json.branchId, BR_A);
    assert.ok(own.json.rows.every((row: any) => row.branchId === BR_A));
  });

  test('gl-view gates the read and a signed-out request is refused', async () => {
    assert.equal((await cheques(`from=${FROM}&to=${TO}`, tokens.frontdesk)).status, 403);
    assert.equal((await cheques(`from=${FROM}&to=${TO}`)).status, 401);
  });

  test('records a manual cheque and lists it beside the voucher cheques', async () => {
    await ensureBs(throwaway!.pool, ['2026-08-15']);

    const created = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        chequeNo: 'CH-M-1',
        chequeDateAD: '2026-08-15',
        direction: 'ISSUED',
        party: 'Credit Customer',
        partyId: 'cq-cust-1',
        bankName: 'NIC Asia',
        amount: 750,
        memo: 'monthly link',
      },
      tokens.accountantA
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.partyId, 'cq-cust-1');
    assert.equal(created.json.branchId, BR_A, 'the cheque is filed under the writer\'s branch');
    assert.equal(created.json.status, 'UNCLEARED');
    assert.ok(created.json.chequeDateBS && created.json.chequeDateBS !== 'BS not seeded',
      'the BS date is derived from the calendar, never invented');

    const res = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const row = res.json.rows.find((entry: any) => entry.chequeNo === 'CH-M-1');
    assert.ok(row, 'the recorded cheque must appear in the register');
    assert.equal(row.source, 'MANUAL');
    assert.equal(row.voucherType, 'MANUAL');
    assert.equal(row.journalNo, '');
    assert.equal(row.instrumentId, row.journalId);
    assert.equal(row.direction, 'ISSUED');
    assert.equal(row.party, 'Credit Customer');
    assert.equal(row.partyId, 'cq-cust-1', 'the stored manual party id round-trips in the register');
    assert.equal(row.bankName, 'NIC Asia');
    assert.equal(row.amount, 750);
    assert.equal(row.status, 'UNCLEARED');
    assert.equal(row.memo, 'monthly link');
    assert.equal(row.branchId, BR_A);

    assert.equal(res.json.totals.cheques, 6, 'five voucher cheques plus the recorded one');
    assert.equal(res.json.totals.unclearedAmount, 1000 + 3000 + 500 + 4000 + 750);
  });

  test('a post-dated manual cheque is PENDING like a post-dated voucher', async () => {
    await ensureBs(throwaway!.pool, ['2027-01-20']);

    const created = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        chequeNo: 'CH-M-2',
        chequeDateAD: '2027-01-20',
        direction: 'RECEIVED',
        party: 'Ramesh Shrestha',
        amount: 1250,
      },
      tokens.accountantA
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const pending = await cheques(`from=${FROM}&to=${TO}&status=PENDING`, tokens.super);
    assert.equal(pending.status, 200, JSON.stringify(pending.json));
    assert.deepEqual(
      pending.json.rows.map((entry: any) => entry.chequeNo),
      ['CH-2001', 'CH-M-2'],
      'the stored status is not what decides: the cheque date is'
    );
    assert.equal(pending.json.rows[1].source, 'MANUAL');
    assert.equal(pending.json.rows[1].ageDays < 0, true);

    const all = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    assert.equal(all.json.totals.cheques, 7);
  });

  test('refuses a manual cheque without the details it needs', async () => {
    const base = {
      chequeNo: 'CH-M-9',
      chequeDateAD: '2026-08-15',
      direction: 'ISSUED',
      party: 'Someone',
      amount: 10,
    };
    const cases: Array<[string, any]> = [
      ['no cheque number', { ...base, chequeNo: '   ' }],
      ['an unparseable date', { ...base, chequeDateAD: '15/08/2026' }],
      ['no payee', { ...base, party: '' }],
      ['a zero amount', { ...base, amount: 0 }],
      ['a negative amount', { ...base, amount: -5 }],
      ['an unknown direction', { ...base, direction: 'FORGED' }],
    ];
    for (const [label, body] of cases) {
      const res = await mutate('/api/accounting/cheques', 'POST', body, tokens.accountantA);
      assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.json)}`);
    }
  });

  test('refuses a duplicate cheque number and toggles a manual cheque cleared', async () => {
    const duplicate = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        chequeNo: 'CH-M-1',
        chequeDateAD: '2026-08-15',
        direction: 'ISSUED',
        party: 'Nepal Telecom',
        amount: 750,
      },
      tokens.accountantA
    );
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));

    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-M-1');
    assert.ok(row);

    const cleared = await mutate(
      `/api/accounting/cheques/${row.journalId}`,
      'PATCH',
      { status: 'CLEARED' },
      tokens.accountantA
    );
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal(cleared.json.status, 'CLEARED');

    const afterClear = await cheques(`from=${FROM}&to=${TO}&status=CLEARED`, tokens.super);
    assert.deepEqual(afterClear.json.rows.map((entry: any) => entry.chequeNo), ['CH-1002', 'CH-M-1']);

    const back = await mutate(
      `/api/accounting/cheques/${row.journalId}`,
      'PATCH',
      { status: 'UNCLEARED' },
      tokens.accountantA
    );
    assert.equal(back.status, 200, JSON.stringify(back.json));

    assert.equal(
      (await mutate(`/api/accounting/cheques/${row.journalId}`, 'PATCH', { status: 'CANCELLED' }, tokens.accountantA)).status,
      400,
      'a manual cheque is cleared or uncleared; post-dated is derived from its date'
    );
    assert.equal(
      (await mutate('/api/accounting/cheques/chq-missing', 'PATCH', { status: 'CLEARED' }, tokens.accountantA)).status,
      404,
      'a voucher cheque is cleared in reconciliation, so this id does not exist here'
    );
  });

  test('a manual cheque is branch custody and needs gl-post', async () => {
    const elsewhere = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        branchId: BR_B,
        chequeNo: 'CH-M-3',
        chequeDateAD: '2026-08-15',
        direction: 'ISSUED',
        party: 'Nepal Telecom',
        amount: 10,
      },
      tokens.accountantA
    );
    assert.equal(elsewhere.status, 403, JSON.stringify(elsewhere.json));

    assert.equal(
      (await mutate(
        '/api/accounting/cheques',
        'POST',
        { chequeNo: 'CH-M-4', chequeDateAD: '2026-08-15', party: 'Someone', amount: 10 },
        tokens.frontdesk
      )).status,
      403,
      'a front-desk account has gl-view but not gl-post'
    );

    assert.equal(
      (await mutate('/api/accounting/cheques', 'POST', {
        chequeNo: 'CH-M-5',
        chequeDateAD: '2026-08-15',
        party: 'Someone',
        amount: 10,
      })).status,
      401,
      'recording a cheque is a signed-in act'
    );
  });

  test('corrects a recorded cheque in place', async () => {
    await ensureBs(throwaway!.pool, ['2026-08-15', '2026-09-01']);

    const created = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        chequeNo: 'CH-E-1',
        chequeDateAD: '2026-08-15',
        direction: 'ISSUED',
        party: 'Old Payee',
        bankName: 'Old Bank',
        amount: 500,
      },
      tokens.accountantA
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.id;
    const originalBs = created.json.chequeDateBS;
    assert.ok(originalBs && originalBs !== 'BS not seeded');

    const corrected = await mutate(
      `/api/accounting/cheques/${id}`,
      'PATCH',
      {
        chequeNo: 'CH-E-1A',
        chequeDateAD: '2026-09-01',
        direction: 'RECEIVED',
        party: 'New Payee',
        bankName: 'New Bank',
        amount: 640.5,
        memo: 'typo corrected',
      },
      tokens.accountantA
    );
    assert.equal(corrected.status, 200, JSON.stringify(corrected.json));
    assert.equal(corrected.json.chequeNo, 'CH-E-1A');
    assert.equal(corrected.json.party, 'New Payee');
    assert.equal(corrected.json.bankName, 'New Bank');
    assert.equal(corrected.json.amount, 640.5);
    assert.equal(corrected.json.direction, 'RECEIVED');
    assert.notEqual(corrected.json.chequeDateBS, originalBs, 'the BS date follows the corrected AD date');
    assert.ok(corrected.json.chequeDateBS !== 'BS not seeded');

    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-E-1A');
    assert.ok(row, 'the corrected cheque is listed under its new number');
    assert.ok(!listed.json.rows.some((entry: any) => entry.chequeNo === 'CH-E-1'), 'the old number is gone');
    assert.equal(row.source, 'MANUAL');
    assert.equal(row.chequeDateAD, '2026-09-01');
    assert.equal(row.chequeDateBS, corrected.json.chequeDateBS);
    assert.equal(row.memo, 'typo corrected');

    // The number still has to be unique inside the branch.
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'PATCH', { chequeNo: 'CH-M-1' }, tokens.accountantA)).status,
      409,
      'another cheque already holds that number'
    );

    for (const [label, patch] of [
      ['an empty number', { chequeNo: '  ' }],
      ['an unparseable date', { chequeDateAD: '2026-13-40' }],
      ['an unknown direction', { direction: 'FORGED' }],
      ['a zero amount', { amount: 0 }],
      ['a negative amount', { amount: -1 }],
      ['a status the register does not store', { status: 'CANCELLED' }],
    ] as Array<[string, any]>) {
      const res = await mutate(`/api/accounting/cheques/${id}`, 'PATCH', patch, tokens.accountantA);
      assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.json)}`);
    }

    // A status-only PATCH still behaves as before.
    const cleared = await mutate(`/api/accounting/cheques/${id}`, 'PATCH', { status: 'CLEARED' }, tokens.accountantA);
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal(cleared.json.status, 'CLEARED');
    assert.equal(cleared.json.chequeNo, 'CH-E-1A', 'a status change does not disturb the details');
    assert.equal(cleared.json.amount, 640.5);
  });

  test('deletes a recorded cheque and refuses to delete a voucher cheque', async () => {
    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-E-1A');
    assert.ok(row, 'the row to delete is listed');

    const removed = await mutate(`/api/accounting/cheques/${row.journalId}`, 'DELETE', undefined, tokens.accountantA);
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    assert.equal(removed.json.deleted, true);

    const after = await cheques(`from=${FROM}&to=${TO}`, tokens.super);
    assert.ok(!after.json.rows.some((entry: any) => entry.chequeNo === 'CH-E-1A'), 'a deleted cheque leaves the register');
    assert.ok(!after.json.rows.some((entry: any) => entry.journalId === row.journalId));

    assert.equal(
      (await mutate(`/api/accounting/cheques/${row.journalId}`, 'DELETE', undefined, tokens.accountantA)).status,
      404,
      'deleting it twice is not a silent success'
    );
    assert.equal(
      (await mutate('/api/accounting/cheques/cq-u', 'DELETE', undefined, tokens.super)).status,
      404,
      'a cheque on a posted voucher is reversed in Cash & Bank Book, never deleted here'
    );
  });

  test('editing and deleting a cheque stay inside the branch and need gl-post', async () => {
    await ensureBs(throwaway!.pool, ['2026-08-15']);

    const inBranchB = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        branchId: BR_B,
        chequeNo: 'CH-B-1',
        chequeDateAD: '2026-08-15',
        direction: 'ISSUED',
        party: 'Other Branch Payee',
        amount: 90,
      },
      tokens.super
    );
    assert.equal(inBranchB.status, 201, JSON.stringify(inBranchB.json));

    assert.equal(
      (await mutate(`/api/accounting/cheques/${inBranchB.json.id}`, 'PATCH', { party: 'Hijacked' }, tokens.accountantA)).status,
      403,
      'a branch-bound account cannot edit another branch\'s cheque'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${inBranchB.json.id}`, 'DELETE', undefined, tokens.accountantA)).status,
      403,
      'nor delete it'
    );

    const own = await mutate(
      '/api/accounting/cheques',
      'POST',
      { chequeNo: 'CH-P-1', chequeDateAD: '2026-08-15', party: 'Own Branch', amount: 12 },
      tokens.accountantA
    );
    assert.equal(own.status, 201, JSON.stringify(own.json));

    assert.equal(
      (await mutate(`/api/accounting/cheques/${own.json.id}`, 'PATCH', { party: 'Front desk edit' }, tokens.frontdesk)).status,
      403,
      'a front-desk account has gl-view but not gl-post'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${own.json.id}`, 'DELETE', undefined, tokens.frontdesk)).status,
      403
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${own.json.id}`, 'PATCH', { party: 'Anonymous' })).status,
      401,
      'correcting a cheque is a signed-in act'
    );

    // The row is untouched by the refused attempts.
    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.accountantA);
    const kept = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-P-1');
    assert.ok(kept);
    assert.equal(kept.party, 'Own Branch');
  });

  test('posts a cleared cheque to the ledger exactly once', async () => {
    await ensureBs(throwaway!.pool, ['2026-08-20', '2026-08-22', '2026-09-01', '2026-09-05', '2026-09-30']);

    const created = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        chequeNo: 'CH-POST-1',
        chequeDateAD: '2026-08-20',
        direction: 'RECEIVED',
        party: 'Settle Traders',
        bankName: 'NIC Asia',
        amount: 1500,
      },
      tokens.accountantA
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.id;

    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}/post`, 'POST', { postingDateAD: '2026-09-05' }, tokens.accountantA)).status,
      400,
      'an uncleared cheque cannot be posted'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'PATCH', { status: 'CLEARED', clearedOn: '2026-08-18' }, tokens.accountantA)).status,
      400,
      'a cheque cannot clear before its own cheque date'
    );

    const cleared = await mutate(
      `/api/accounting/cheques/${id}`,
      'PATCH',
      { status: 'CLEARED', clearedOn: '2026-08-22' },
      tokens.accountantA
    );
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal(cleared.json.clearedOn, '2026-08-22');

    const posted = await mutate(
      `/api/accounting/cheques/${id}/post`,
      'POST',
      { postingDateAD: '2026-09-05' },
      tokens.accountantA
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    assert.ok(posted.json.postedJournalNo, 'the posting names its journal');
    assert.equal(posted.json.settlementAccountId, 'cq-acc-bank');
    assert.equal(posted.json.settledInvoice, null, 'a hand-recorded cheque settles no invoice');

    const db = throwaway!.pool;
    const journal = (
      await db.query(
        `SELECT id, memo, source_type, cheque_no, journal_date_ad::text AS date
           FROM gl_journals WHERE id = $1`,
        [posted.json.postedJournalId]
      )
    ).rows[0];
    assert.ok(journal, 'the journal exists');
    assert.equal(journal.source_type, 'CHEQUE_INSTRUMENT');
    assert.equal(journal.date, '2026-09-05');
    assert.match(journal.memo, /CH-POST-1/, 'the narration carries the cheque number');
    assert.equal(journal.cheque_no, null, 'the header stays clear so the register lists it once');

    const lines = (
      await db.query(
        `SELECT account_id, debit::float8 AS debit, credit::float8 AS credit
           FROM gl_journal_lines WHERE journal_id = $1 ORDER BY line_no`,
        [journal.id]
      )
    ).rows;
    assert.deepEqual(
      lines.map((line: any) => [line.account_id, line.debit, line.credit]),
      [
        ['cq-acc-bank', 1500, 0],
        ['cq-acc-ar', 0, 1500],
      ],
      'a received cheque debits the bank and credits the receivable'
    );
    const subledger = (
      await db.query(`SELECT party_name FROM gl_subledger_entries WHERE journal_id = $1`, [journal.id])
    ).rows;
    assert.ok(
      subledger.some((entry: any) => entry.party_name === 'Settle Traders'),
      'the party subledger receives the entry'
    );

    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}/post`, 'POST', { postingDateAD: '2026-09-05' }, tokens.accountantA)).status,
      409,
      'a cheque is posted once'
    );

    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.accountantA);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-POST-1');
    assert.equal(row.status, 'CLEARED');
    assert.equal(row.clearedOn, '2026-08-22');
    assert.equal(row.postedJournalId, posted.json.postedJournalId);
    assert.ok(row.postedJournalNo);

    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'PATCH', { amount: 2000 }, tokens.accountantA)).status,
      400,
      'the money of a posted cheque is fixed'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'PATCH', { memo: 'bank advice filed' }, tokens.accountantA)).status,
      200,
      'the notes still change'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'DELETE', undefined, tokens.accountantA)).status,
      400,
      'a posted cheque is never deleted'
    );
  });

  test('settles the credit invoice the cheque was captured with', async () => {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs,
          taxable_amount, vat_amount, non_taxable_amount, grand_total, payment_status,
          payment_method, amount_paid, items)
       VALUES ('cq-si-1', 'CQ-INV-1', 'cq-cust-1', 'Credit Customer', $1, '2026-08-20', '2083-05-04',
               900, 0, 0, 900, 'UNPAID', 'CREDIT', 0, '[]')`,
      [BR_A]
    );

    // The invoice POST path calls this exact function inside its transaction:
    // the cheque is captured as an instrument, never as a payment.
    const { recordChequeInstrument } = await import('../server/src/services/chequePosting.service');
    const { pgPool } = await import('../server/src/app');
    const captured = await recordChequeInstrument(pgPool as any, {
      branchId: BR_A,
      chequeNo: 'CH-INV-1',
      chequeDateAD: '2026-08-20',
      chequeDateBS: '2083-05-04',
      direction: 'RECEIVED',
      party: 'Credit Customer',
      partyId: 'cq-cust-1',
      bankName: 'Nabil',
      amount: 900,
      sourceDocType: 'SALES_INVOICE',
      sourceDocId: 'cq-si-1',
      sourceDocNo: 'CQ-INV-1',
    });

    await assert.rejects(
      () =>
        recordChequeInstrument(pgPool as any, {
          branchId: BR_A,
          chequeNo: 'CH-INV-1',
          chequeDateAD: '2026-08-20',
          chequeDateBS: '2083-05-04',
          direction: 'RECEIVED',
          party: 'Credit Customer',
          amount: 900,
          sourceDocType: 'SALES_INVOICE',
          sourceDocId: 'cq-si-1',
        }),
      /already recorded/,
      'the same number cannot be captured twice'
    );

    assert.equal(
      (await mutate(`/api/accounting/cheques/${captured.id}`, 'PATCH', { status: 'CLEARED', clearedOn: '2026-08-22' }, tokens.accountantA)).status,
      200
    );
    const posted = await mutate(
      `/api/accounting/cheques/${captured.id}/post`,
      'POST',
      { postingDateAD: '2026-09-05', settlementAccountId: 'cq-acc-bank' },
      tokens.accountantA
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    assert.equal(posted.json.settledInvoice.paymentStatus, 'PAID');
    assert.equal(posted.json.settledInvoice.amountPaid, 900);
    const controlSubledger = (
      await db.query(
        `SELECT party_id AS "partyId" FROM gl_subledger_entries WHERE journal_id = $1`,
        [posted.json.postedJournalId]
      )
    ).rows;
    assert.ok(
      controlSubledger.some((row: any) => row.partyId === 'cq-cust-1'),
      'clearing the cheque keeps the customer id on the AR subledger row'
    );

    const invoice = (
      await db.query(
        `SELECT amount_paid::float8 AS paid, payment_status, payment_method
           FROM sales_invoices WHERE id = 'cq-si-1'`
      )
    ).rows[0];
    assert.equal(invoice.paid, 900);
    assert.equal(invoice.payment_status, 'PAID');
    assert.equal(invoice.payment_method, 'CHEQUE');

    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.accountantA);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-INV-1');
    assert.equal(row.sourceDocType, 'SALES_INVOICE');
    assert.equal(row.sourceDocNo, 'CQ-INV-1');
    assert.equal(row.status, 'CLEARED');
  });

  test('refuses to clear a cheque against a cancelled, paid, overpaid or wrong-party invoice', async () => {
    const db = throwaway!.pool;
    await ensureBs(db, ['2026-08-20', '2026-08-22', '2026-09-05']);
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs,
          taxable_amount, vat_amount, non_taxable_amount, grand_total, payment_status, status,
          payment_method, amount_paid, items)
       VALUES
         ('cq-si-can', 'CQ-INV-CAN', 'cq-cust-1', 'Credit Customer', $1, '2026-08-20', '2083-05-04',
          300, 0, 0, 300, 'UNPAID', 'CANCELLED', 'CREDIT', 0, '[]'),
         ('cq-si-paid', 'CQ-INV-PAID', 'cq-cust-1', 'Credit Customer', $1, '2026-08-20', '2083-05-04',
          400, 0, 0, 400, 'PAID', 'POSTED', 'CREDIT', 400, '[]'),
         ('cq-si-open', 'CQ-INV-OPEN', 'cq-cust-1', 'Credit Customer', $1, '2026-08-20', '2083-05-04',
          500, 0, 0, 500, 'UNPAID', 'POSTED', 'CREDIT', 0, '[]')`,
      [BR_A]
    );

    const { recordChequeInstrument } = await import('../server/src/services/chequePosting.service');
    const { pgPool } = await import('../server/src/app');
    const captureClearAndPost = async (
      chequeNo: string,
      sourceDocId: string,
      amount: number,
      partyId: string
    ) => {
      const captured = await recordChequeInstrument(pgPool as any, {
        branchId: BR_A,
        chequeNo,
        chequeDateAD: '2026-08-20',
        chequeDateBS: '2083-05-04',
        direction: 'RECEIVED',
        party: 'Credit Customer',
        partyId,
        bankName: 'Nabil',
        amount,
        sourceDocType: 'SALES_INVOICE',
        sourceDocId,
      });
      const cleared = await mutate(
        `/api/accounting/cheques/${captured.id}`,
        'PATCH',
        { status: 'CLEARED', clearedOn: '2026-08-22' },
        tokens.accountantA
      );
      assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
      return mutate(
        `/api/accounting/cheques/${captured.id}/post`,
        'POST',
        { postingDateAD: '2026-09-05', settlementAccountId: 'cq-acc-bank' },
        tokens.accountantA
      );
    };

    const cancelled = await captureClearAndPost('CH-BAD-CAN', 'cq-si-can', 300, 'cq-cust-1');
    assert.equal(cancelled.status, 409, JSON.stringify(cancelled.json));
    assert.match(String(cancelled.json.message), /CANCELLED/i);

    const paid = await captureClearAndPost('CH-BAD-PAID', 'cq-si-paid', 400, 'cq-cust-1');
    assert.equal(paid.status, 409, JSON.stringify(paid.json));
    assert.match(String(paid.json.message), /already paid/i);

    const over = await captureClearAndPost('CH-BAD-OVER', 'cq-si-open', 600, 'cq-cust-1');
    assert.equal(over.status, 400, JSON.stringify(over.json));
    assert.match(String(over.json.message), /more than the unpaid invoice balance/i);

    const wrongParty = await captureClearAndPost('CH-BAD-PARTY', 'cq-si-open', 100, 'not-the-customer');
    assert.equal(wrongParty.status, 409, JSON.stringify(wrongParty.json));
    assert.match(String(wrongParty.json.message), /different party/i);

    const openInvoice = (
      await db.query(
        `SELECT amount_paid::float8 AS paid, payment_status FROM sales_invoices WHERE id = 'cq-si-open'`
      )
    ).rows[0];
    assert.equal(openInvoice.paid, 0, 'no refused cheque changed the invoice');
    assert.equal(openInvoice.payment_status, 'UNPAID');
  });

  test('clears an issued cheque against the purchase invoice it was captured with', async () => {
    const db = throwaway!.pool;
    await ensureBs(db, ['2026-08-20', '2026-08-22', '2026-09-05']);
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs,
          taxable_amount, vat_amount, non_taxable_amount, grand_total, payment_status,
          payment_method, amount_paid, items)
       VALUES ('cq-pi-1', 'CQ-BILL-1', 'cq-sup-1', 'Credit Supplier', $1, '2026-08-20', '2083-05-04',
               900, 0, 0, 900, 'UNPAID', 'CREDIT', 0, '[]')`,
      [BR_A]
    );

    const { recordChequeInstrument } = await import('../server/src/services/chequePosting.service');
    const { pgPool } = await import('../server/src/app');
    const captured = await recordChequeInstrument(pgPool as any, {
      branchId: BR_A,
      chequeNo: 'CH-BILL-1',
      chequeDateAD: '2026-08-20',
      chequeDateBS: '2083-05-04',
      direction: 'ISSUED',
      party: 'Credit Supplier',
      partyId: 'cq-sup-1',
      bankName: 'Nabil',
      amount: 900,
      sourceDocType: 'PURCHASE_INVOICE',
      sourceDocId: 'cq-pi-1',
      sourceDocNo: 'CQ-BILL-1',
    });
    const cleared = await mutate(
      `/api/accounting/cheques/${captured.id}`,
      'PATCH',
      { status: 'CLEARED', clearedOn: '2026-08-22' },
      tokens.accountantA
    );
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    const posted = await mutate(
      `/api/accounting/cheques/${captured.id}/post`,
      'POST',
      { postingDateAD: '2026-09-05', settlementAccountId: 'cq-acc-bank' },
      tokens.accountantA
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    assert.equal(posted.json.settledInvoice.paymentStatus, 'PAID');
    assert.equal(posted.json.settledInvoice.amountPaid, 900);
    const subledger = (
      await db.query(
        `SELECT party_id AS "partyId" FROM gl_subledger_entries WHERE journal_id = $1`,
        [posted.json.postedJournalId]
      )
    ).rows;
    assert.ok(
      subledger.some((row: any) => row.partyId === 'cq-sup-1'),
      'clearing the issued cheque keeps the supplier id on the AP subledger row'
    );
    const lines = (
      await db.query(
        `SELECT account_id, debit::float8 AS debit, credit::float8 AS credit
           FROM gl_journal_lines WHERE journal_id = $1 ORDER BY line_no`,
        [posted.json.postedJournalId]
      )
    ).rows;
    assert.deepEqual(
      lines.map((line: any) => [line.account_id, line.debit, line.credit]),
      [
        ['cq-acc-ap', 900, 0],
        ['cq-acc-bank', 0, 900],
      ],
      'an issued cheque debits payables and credits the bank'
    );
    const invoice = (
      await db.query(
        `SELECT amount_paid::float8 AS paid, payment_status, payment_method
           FROM purchase_invoices WHERE id = 'cq-pi-1'`
      )
    ).rows[0];
    assert.equal(invoice.paid, 900);
    assert.equal(invoice.payment_status, 'PAID');
    assert.equal(invoice.payment_method, 'CHEQUE');
    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.accountantA);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-BILL-1');
    assert.equal(row.sourceDocType, 'PURCHASE_INVOICE');
    assert.equal(row.sourceDocNo, 'CQ-BILL-1');
    assert.equal(row.status, 'CLEARED');
  });

  test('refuses to clear an issued cheque against a cancelled, paid, overpaid or wrong-party purchase invoice', async () => {
    const db = throwaway!.pool;
    await ensureBs(db, ['2026-08-20', '2026-08-22', '2026-09-05']);
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs,
          taxable_amount, vat_amount, non_taxable_amount, grand_total, payment_status, status,
          payment_method, amount_paid, items)
       VALUES
         ('cq-pi-can', 'CQ-BILL-CAN', 'cq-sup-1', 'Credit Supplier', $1, '2026-08-20', '2083-05-04',
          300, 0, 0, 300, 'UNPAID', 'CANCELLED', 'CREDIT', 0, '[]'),
         ('cq-pi-paid', 'CQ-BILL-PAID', 'cq-sup-1', 'Credit Supplier', $1, '2026-08-20', '2083-05-04',
          400, 0, 0, 400, 'PAID', 'POSTED', 'CREDIT', 400, '[]'),
         ('cq-pi-open', 'CQ-BILL-OPEN', 'cq-sup-1', 'Credit Supplier', $1, '2026-08-20', '2083-05-04',
          500, 0, 0, 500, 'UNPAID', 'POSTED', 'CREDIT', 0, '[]')`,
      [BR_A]
    );

    const { recordChequeInstrument } = await import('../server/src/services/chequePosting.service');
    const { pgPool } = await import('../server/src/app');
    const captureClearAndPostIssued = async (
      chequeNo: string,
      sourceDocId: string,
      amount: number,
      partyId: string
    ) => {
      const captured = await recordChequeInstrument(pgPool as any, {
        branchId: BR_A,
        chequeNo,
        chequeDateAD: '2026-08-20',
        chequeDateBS: '2083-05-04',
        direction: 'ISSUED',
        party: 'Credit Supplier',
        partyId,
        bankName: 'Nabil',
        amount,
        sourceDocType: 'PURCHASE_INVOICE',
        sourceDocId,
      });
      const cleared = await mutate(
        `/api/accounting/cheques/${captured.id}`,
        'PATCH',
        { status: 'CLEARED', clearedOn: '2026-08-22' },
        tokens.accountantA
      );
      assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
      return mutate(
        `/api/accounting/cheques/${captured.id}/post`,
        'POST',
        { postingDateAD: '2026-09-05', settlementAccountId: 'cq-acc-bank' },
        tokens.accountantA
      );
    };

    const cancelled = await captureClearAndPostIssued('CH-BILL-CAN', 'cq-pi-can', 300, 'cq-sup-1');
    assert.equal(cancelled.status, 409, JSON.stringify(cancelled.json));
    assert.match(String(cancelled.json.message), /CANCELLED/i);

    const paid = await captureClearAndPostIssued('CH-BILL-PAID', 'cq-pi-paid', 400, 'cq-sup-1');
    assert.equal(paid.status, 409, JSON.stringify(paid.json));
    assert.match(String(paid.json.message), /already paid/i);

    const over = await captureClearAndPostIssued('CH-BILL-OVER', 'cq-pi-open', 600, 'cq-sup-1');
    assert.equal(over.status, 400, JSON.stringify(over.json));
    assert.match(String(over.json.message), /more than the unpaid invoice balance/i);

    const wrongParty = await captureClearAndPostIssued('CH-BILL-PARTY', 'cq-pi-open', 100, 'not-the-supplier');
    assert.equal(wrongParty.status, 409, JSON.stringify(wrongParty.json));
    assert.match(String(wrongParty.json.message), /different party/i);

    const openInvoice = (
      await db.query(
        `SELECT amount_paid::float8 AS paid, payment_status FROM purchase_invoices WHERE id = 'cq-pi-open'`
      )
    ).rows[0];
    assert.equal(openInvoice.paid, 0, 'no refused issued cheque changed the purchase invoice');
    assert.equal(openInvoice.payment_status, 'UNPAID');
  });

  test('cancels a cheque whose settlement turned out to be cash', async () => {
    const created = await mutate(
      '/api/accounting/cheques',
      'POST',
      {
        chequeNo: 'CH-CAN-1',
        chequeDateAD: '2026-08-20',
        direction: 'ISSUED',
        party: 'Cash Supplier',
        amount: 250,
      },
      tokens.accountantA
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.id;

    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}/cancel`, 'POST', { reason: '' }, tokens.accountantA)).status,
      400,
      'a cancellation needs a reason'
    );

    const cancelled = await mutate(
      `/api/accounting/cheques/${id}/cancel`,
      'POST',
      { reason: 'Paid in cash at the counter' },
      tokens.accountantA
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal(cancelled.json.status, 'CANCELLED');

    const listed = await cheques(`from=${FROM}&to=${TO}`, tokens.accountantA);
    const row = listed.json.rows.find((entry: any) => entry.chequeNo === 'CH-CAN-1');
    assert.equal(row.status, 'CANCELLED');
    assert.equal(row.cancelReason, 'Paid in cash at the counter');
    assert.ok(row.cancelledOn);
    assert.ok(listed.json.totals.cancelled >= 1, 'the header counts it separately');

    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'PATCH', { party: 'Someone else' }, tokens.accountantA)).status,
      400,
      'a cancelled cheque is closed for editing'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}/post`, 'POST', { postingDateAD: '2026-09-05' }, tokens.accountantA)).status,
      400,
      'a cancelled cheque has nothing to post'
    );
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}/cancel`, 'POST', { reason: 'again' }, tokens.accountantA)).status,
      409,
      'cancelling twice is not a silent success'
    );

    // Never posted, so a mis-entry can still be removed outright.
    assert.equal(
      (await mutate(`/api/accounting/cheques/${id}`, 'DELETE', undefined, tokens.accountantA)).status,
      200
    );
  });
});
