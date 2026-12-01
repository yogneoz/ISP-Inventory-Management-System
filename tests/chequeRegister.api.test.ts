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
if (process.env.DATABASE_URL) {
  const probe = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2000 });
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

  async function request(pathName: string, token?: string) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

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
              ('cq-grp-rev', 'CQGR', 'CQ Revenue', 'INCOME', 'REVENUE', 'CREDIT')`
    );
    await db.query(
      `INSERT INTO gl_accounts (id, code, name, group_id)
       VALUES ('cq-acc-cash', 'CQ-1000', 'CQ Cash', 'cq-grp-asset'),
              ('cq-acc-rev', 'CQ-4000', 'CQ Revenue', 'cq-grp-rev')`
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
    const base = process.env.DATABASE_URL;
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);
    process.env.DATABASE_URL = throwaway.url;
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

  test('rejects a missing/inverted range and an unknown status', async () => {
    assert.equal((await cheques(`from=${FROM}`, tokens.super)).status, 400);
    assert.equal((await cheques('from=2026-13-01&to=2026-12-31', tokens.super)).status, 400);
    assert.equal((await cheques('from=2027-01-01&to=2026-12-31', tokens.super)).status, 400);
    assert.equal((await cheques(`from=${FROM}&to=${TO}&status=BOGUS`, tokens.super)).status, 400);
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
});
