/**
 * Party reconciliation API — real Express app against a throwaway PostgreSQL.
 *
 * The working paper is only useful if its snapshot and its lock are exact:
 *
 *   1. SNAPSHOT — starting a session copies the party's posted subledger lines
 *      for the period, and the ledger balance is debit − credit. The statement
 *      balance and difference come from the same snapshot.
 *   2. MATCH / LOCK — a line can be marked agreed while the session is open;
 *      locking refuses further matches and a second lock.
 *   3. ONE OPEN — a party cannot have two open reconciliations at once.
 *   4. SCOPE / VALIDATION — branch users cannot create or read another branch's
 *      session, bad input is a 400, gl-view gates the surface.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_party_recon_test';
const BR_A = 'PRBR';
const BR_B = 'PRB2';
const FROM = '2026-08-01';
const TO = '2026-08-31';
const PARTY = 'PR-CUS';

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
  super: { id: 'pr-super', email: 'pr-super@example.com', name: 'PR Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'pr-accountant-a', email: 'pr-accountant-a@example.com', name: 'PR Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  frontdesk: { id: 'pr-frontdesk', email: 'pr-frontdesk@example.com', name: 'PR Front Desk', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

describe('party reconciliation API (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;
  let sessionId = '';
  let firstLineId = '';

  async function request(method: 'GET' | 'POST' | 'PATCH', pathName: string, token?: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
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

  const list = (query = '', token?: string) =>
    request('GET', `/api/accounting/party-reconciliation${query}`, token);
  const detail = (id: string, token?: string) =>
    request('GET', `/api/accounting/party-reconciliation/${id}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Party Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Party Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('pr-fy', 'PRFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
       VALUES ('pr-period', 'pr-fy', 'PR-P', '2026-07-17', '2083-04-01', '2027-07-16', '2084-03-31', 'OPEN')`
    );
    // The session derives each period boundary's BS half, so the calendar days
    // the fixture posts on must exist in bs_day_records.
    await db.query(
      `INSERT INTO bs_day_records
         (ad_date, bs_date, bs_year, bs_month, bs_month_name, bs_month_name_np, bs_day,
          day_of_week_name, day_of_week_name_np, fiscal_year, quarter, is_weekend)
       VALUES ('2026-08-01', '2083-04-17', 2083, 4, 'Shrawan', 'Shrawan', 17, 'Saturday', 'Saturday', '2083/84', 'Q1', TRUE),
              ('2026-08-05', '2083-04-21', 2083, 4, 'Shrawan', 'Shrawan', 21, 'Wednesday', 'Wednesday', '2083/84', 'Q1', FALSE),
              ('2026-08-10', '2083-04-26', 2083, 4, 'Shrawan', 'Shrawan', 26, 'Monday', 'Monday', '2083/84', 'Q1', FALSE),
              ('2026-08-31', '2083-05-15', 2083, 5, 'Bhadra', 'Bhadra', 15, 'Monday', 'Monday', '2083/84', 'Q1', FALSE),
              ('2026-07-17', '2083-04-01', 2083, 4, 'Shrawan', 'Shrawan', 1, 'Friday', 'Friday', '2083/84', 'Q1', FALSE),
              ('2026-08-16', '2083-04-31', 2083, 4, 'Shrawan', 'Shrawan', 31, 'Sunday', 'Sunday', '2083/84', 'Q1', TRUE)`
    );
    await db.query(
      `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
       VALUES ('pr-grp-asset', 'PRGA', 'PR Assets', 'ASSET', 'CURRENT_ASSET', 'DEBIT'),
              ('pr-grp-rev', 'PRGR', 'PR Revenue', 'INCOME', 'REVENUE', 'CREDIT')`
    );
    await db.query(
      `INSERT INTO gl_accounts (id, code, name, group_id)
       VALUES ('pr-acc-ar', 'PR-1100', 'PR Receivable', 'pr-grp-asset'),
              ('pr-acc-cash', 'PR-1000', 'PR Cash', 'pr-grp-asset'),
              ('pr-acc-rev', 'PR-4000', 'PR Revenue', 'pr-grp-rev')`
    );

    const journal = async (id: string, no: string, date: string, dateBs: string) => {
      await db.query(
        `INSERT INTO gl_journals
           (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id,
            voucher_type, status, memo)
         VALUES ($1, $2, $3, $4, 'pr-fy', 'pr-period', $5, 'MANUAL', 'POSTED', $6)`,
        [id, no, date, dateBs, BR_A, no + ' memo']
      );
    };
    await journal('pr-j1', 'PR-JV-1', '2026-08-05', '2083-04-20');
    await journal('pr-j2', 'PR-JV-2', '2026-08-10', '2083-04-25');

    await db.query(
      `INSERT INTO gl_journal_lines
         (id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit)
       VALUES ('pr-j1-l1', 'pr-j1', '2026-08-05', '2083-04-20', 1, 'pr-acc-ar', $1, 1000, 0),
              ('pr-j1-l2', 'pr-j1', '2026-08-05', '2083-04-20', 2, 'pr-acc-rev', $1, 0, 1000),
              ('pr-j2-l1', 'pr-j2', '2026-08-10', '2083-04-25', 1, 'pr-acc-cash', $1, 400, 0),
              ('pr-j2-l2', 'pr-j2', '2026-08-10', '2083-04-25', 2, 'pr-acc-ar', $1, 0, 400)`,
      [BR_A]
    );
    // Only the receivable lines belong to the customer's subledger.
    await db.query(
      `INSERT INTO gl_subledger_entries
         (id, journal_id, journal_line_id, account_id, subledger_type, party_id, party_name,
          branch_id, entry_date_ad, entry_date_bs, debit, credit)
       VALUES ('pr-se-1', 'pr-j1', 'pr-j1-l1', 'pr-acc-ar', 'CUSTOMER', $1, 'PR Customer', $2, '2026-08-05', '2083-04-20', 1000, 0),
              ('pr-se-2', 'pr-j2', 'pr-j2-l2', 'pr-acc-ar', 'CUSTOMER', $1, 'PR Customer', $2, '2026-08-10', '2083-04-25', 0, 400)`,
      [PARTY, BR_A]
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

  test('starting a session snapshots the party ledger and compares the statement balance', async () => {
    const res = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      partyName: 'PR Customer',
      from: FROM,
      to: TO,
      statementClosingBalance: 650,
      notes: 'August statement',
      branchId: BR_A,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const body = res.json;
    sessionId = body.session.id;
    assert.equal(body.session.partyName, 'PR Customer');
    assert.equal(body.session.branchId, BR_A);
    assert.equal(body.session.status, 'OPEN');
    assert.equal(body.session.fromBS, '2083-04-17 BS');
    assert.equal(body.session.toBS, '2083-05-15 BS');
    assert.equal(body.totals.debit, 1000);
    assert.equal(body.totals.credit, 400);
    assert.equal(body.totals.ledgerBalance, 600);
    assert.equal(body.totals.statementBalance, 650);
    assert.equal(body.totals.difference, 50);
    assert.equal(body.lines.length, 2);
    assert.equal(body.totals.matchedCount, 0);
    firstLineId = body.lines[0].id;
    assert.equal(body.lines[0].entryDateAD, '2026-08-05');
    assert.equal(body.lines[0].entryDateBS, '2083-04-20');
    assert.equal(body.lines[0].debit, 1000);
    assert.equal(body.lines[1].credit, 400);

    // One open reconciliation per party: a second start is refused.
    const duplicate = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      from: FROM,
      to: TO,
      branchId: BR_A,
    });
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));

    const listed = await list(`?branchId=${BR_A}`, tokens.super);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.equal(listed.json.rows.length, 1);
    assert.equal(listed.json.rows[0].id, sessionId);
    assert.equal(listed.json.rows[0].ledgerBalance, 600);
    assert.equal(listed.json.rows[0].lineCount, 2);
  });

  test('a line can be matched, and locking freezes the working paper', async () => {
    const matched = await request(
      'PATCH',
      `/api/accounting/party-reconciliation/${sessionId}/lines/${firstLineId}`,
      tokens.super,
      { matched: true, note: 'Agreed with party statement' }
    );
    assert.equal(matched.status, 200, JSON.stringify(matched.json));
    assert.equal(matched.json.totals.matchedCount, 1);
    assert.equal(matched.json.lines[0].matched, true);
    assert.equal(matched.json.lines[0].note, 'Agreed with party statement');

    const locked = await request(
      'POST',
      `/api/accounting/party-reconciliation/${sessionId}/lock`,
      tokens.super
    );
    assert.equal(locked.status, 200, JSON.stringify(locked.json));
    assert.equal(locked.json.session.status, 'LOCKED');
    assert.equal(locked.json.session.lockedBy, USERS.super.email);

    const afterLock = await request(
      'PATCH',
      `/api/accounting/party-reconciliation/${sessionId}/lines/${firstLineId}`,
      tokens.super,
      { matched: false }
    );
    assert.equal(afterLock.status, 409, JSON.stringify(afterLock.json));

    const lockAgain = await request(
      'POST',
      `/api/accounting/party-reconciliation/${sessionId}/lock`,
      tokens.super
    );
    assert.equal(lockAgain.status, 409, JSON.stringify(lockAgain.json));
  });

  test('a BS month working paper snapshots the same days as its AD twin', async () => {
    // The month dimension is empty in a throwaway database, so seed the real
    // 2083-04 (2026-07-17 → 2026-08-16) — the first and last day are already in
    // bs_day_records above — and drop the cached dimension.
    await throwaway!.pool.query(
      `INSERT INTO bs_months
         (bs_year, bs_month, bs_date, ad_date, ad_end_date, bs_end_date,
          bs_month_name, bs_month_name_np, fiscal_year, fiscal_year_id, quarter)
       VALUES (2083, 4, '2083-04-01', '2026-07-17', '2026-08-16', '2083-04-31',
               'Shrawan', 'Shrawan', '2083-84', NULL, 'Q1')
       ON CONFLICT (bs_year, bs_month) DO NOTHING`
    );
    const { invalidateBsMonthDimension } = await import('../server/src/models/bsPeriod.repo');
    invalidateBsMonthDimension();

    // The party's first session is locked above, so a second one may start. The
    // BS request names the month only: the server resolves its AD bounds.
    const byBs = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      partyName: 'PR Customer',
      calendar: 'BS',
      bsMonth: '2083-04',
      statementClosingBalance: 600,
      branchId: BR_A,
    });
    assert.equal(byBs.status, 201, JSON.stringify(byBs.json));
    assert.equal(byBs.json.window.calendar, 'BS');
    assert.equal(byBs.json.window.fromAd, '2026-07-17');
    assert.equal(byBs.json.window.toAd, '2026-08-16');
    assert.equal(byBs.json.window.bsMonth, 4);
    assert.equal(byBs.json.session.from, '2026-07-17', 'the stored period is the resolved window start');
    assert.equal(byBs.json.session.to, '2026-08-16', 'the stored period is the resolved window end');
    assert.equal(byBs.json.session.fromBS, '2083-04-01 BS');
    assert.equal(byBs.json.session.toBS, '2083-04-31 BS');

    // One open session per party, so lock this one before starting its twin.
    const lockedBs = await request(
      'POST',
      `/api/accounting/party-reconciliation/${byBs.json.session.id}/lock`,
      tokens.super
    );
    assert.equal(lockedBs.status, 200, JSON.stringify(lockedBs.json));

    const byAd = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      partyName: 'PR Customer',
      from: '2026-07-17',
      to: '2026-08-16',
      statementClosingBalance: 600,
      branchId: BR_A,
    });
    assert.equal(byAd.status, 201, JSON.stringify(byAd.json));
    assert.equal(byAd.json.window.calendar, 'AD');
    assert.equal(byAd.json.window.fromAd, '2026-07-17');
    assert.equal(byAd.json.window.toAd, '2026-08-16');

    // The same snapshot lines and the same closing arithmetic: the working paper
    // is identical apart from the window it names and the ids of its own rows.
    const figures = (body: any) => ({
      lines: body.lines.map((line: any) => ({
        entryDateAD: line.entryDateAD,
        entryDateBS: line.entryDateBS,
        reference: line.reference,
        particulars: line.particulars,
        debit: line.debit,
        credit: line.credit,
      })),
      totals: body.totals,
      fromBS: body.session.fromBS,
      toBS: body.session.toBS,
      ledgerBalance: body.session.ledgerBalance,
      lineCount: body.session.lineCount,
    });
    assert.deepEqual(
      figures(byBs.json),
      figures(byAd.json),
      'a BS month must snapshot the same days as its AD twin'
    );
    assert.equal(byBs.json.totals.debit, 1000);
    assert.equal(byBs.json.totals.credit, 400);
    assert.equal(byBs.json.totals.ledgerBalance, 600);
    assert.equal(byBs.json.lines.length, 2);

    const lockedAd = await request(
      'POST',
      `/api/accounting/party-reconciliation/${byAd.json.session.id}/lock`,
      tokens.super
    );
    assert.equal(lockedAd.status, 200, JSON.stringify(lockedAd.json));

    // A month the dimension does not carry is a coded refusal, not a paper on
    // the resolver's default window.
    const unseeded = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      calendar: 'BS',
      bsMonth: '2050-01',
      branchId: BR_A,
    });
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    // A working paper is a period: with no period at all the shared resolver
    // refuses, rather than guessing one from today.
    const noPeriod = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      branchId: BR_A,
    });
    assert.equal(noPeriod.status, 400, JSON.stringify(noPeriod.json));

    // An end with no start resolves exactly as every other statement does: the
    // fiscal year containing the end supplies the start, so the paper still has
    // a defined window instead of an open-ended one.
    const toOnly = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: PARTY,
      to: TO,
      branchId: BR_A,
    });
    assert.equal(toOnly.status, 201, JSON.stringify(toOnly.json));
    assert.equal(
      toOnly.json.session.from,
      '2026-07-17',
      'an omitted start is the fiscal year containing the end'
    );
    assert.equal(toOnly.json.window.toAd, TO);
    await request(
      'POST',
      `/api/accounting/party-reconciliation/${toOnly.json.session.id}/lock`,
      tokens.super
    );
  });

  test('rejects malformed input', async () => {
    const base = { partyType: 'CUSTOMER', partyId: 'PR-X', from: FROM, to: TO };
    assert.equal(
      (await request('POST', '/api/accounting/party-reconciliation', tokens.super, { ...base, partyType: 'AGENT' })).status,
      400
    );
    assert.equal(
      (await request('POST', '/api/accounting/party-reconciliation', tokens.super, { ...base, partyId: '' })).status,
      400
    );
    assert.equal(
      (await request('POST', '/api/accounting/party-reconciliation', tokens.super, { ...base, from: '2026-13-01' })).status,
      400
    );
    assert.equal(
      (await request('POST', '/api/accounting/party-reconciliation', tokens.super, { ...base, from: TO, to: FROM })).status,
      400
    );
    assert.equal(
      (await request('POST', '/api/accounting/party-reconciliation', tokens.super, { ...base, statementClosingBalance: 'abc' })).status,
      400
    );
    assert.equal((await detail('prs-missing', tokens.super)).status, 404);
  });

  test('branch users only see and create their own branch', async () => {
    const foreign = await request('POST', '/api/accounting/party-reconciliation', tokens.accountantA, {
      partyType: 'CUSTOMER',
      partyId: 'PR-CUS-2',
      from: FROM,
      to: TO,
      branchId: BR_B,
    });
    assert.equal(foreign.status, 403, JSON.stringify(foreign.json));

    const otherBranch = await request('POST', '/api/accounting/party-reconciliation', tokens.super, {
      partyType: 'CUSTOMER',
      partyId: 'PR-CUS-2',
      partyName: 'Other Branch Customer',
      from: FROM,
      to: TO,
      branchId: BR_B,
    });
    assert.equal(otherBranch.status, 201, JSON.stringify(otherBranch.json));

    const own = await list('', tokens.accountantA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.ok(own.json.rows.every((row: any) => row.branchId === BR_A));
    assert.ok(!own.json.rows.some((row: any) => row.partyId === 'PR-CUS-2'));

    const widen = await list('?branchId=ALL', tokens.accountantA);
    assert.equal(widen.status, 403, JSON.stringify(widen.json));

    // The middleware's by-id branch guard answers 403 before the controller's
    // branch-scoped lookup would turn it into a 404.
    const foreignDetail = await detail(otherBranch.json.session.id, tokens.accountantA);
    assert.equal(foreignDetail.status, 403, JSON.stringify(foreignDetail.json));
  });

  test('gl-view gates the surface and a signed-out request is refused', async () => {
    assert.equal((await list('', tokens.frontdesk)).status, 403);
    assert.equal((await list()).status, 401);
    assert.equal((await request('POST', '/api/accounting/party-reconciliation', undefined, {})).status, 401);
  });
});
