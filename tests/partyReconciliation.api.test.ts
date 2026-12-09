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
              ('2026-08-31', '2083-05-15', 2083, 5, 'Bhadra', 'Bhadra', 15, 'Monday', 'Monday', '2083/84', 'Q1', FALSE)`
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
