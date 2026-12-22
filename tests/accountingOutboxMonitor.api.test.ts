/**
 * Accounting outbox monitor and requeue HTTP API.
 *
 * Pins the operator recovery surface beyond the service tests:
 *   1. gl-view can read the branch-scoped monitor, but a view-only role cannot requeue;
 *   2. gl-post can reset a parked row, and another branch cannot see or requeue it;
 *   3. a PARKED row is one at 10 attempts, whether its status is FAILED or QUEUED.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { purgeAuditLogs } from './support/purgeAuditLogs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { ensurePostgresConnection } from '../server/db';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 2, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (outbox monitor)';

const BR_A = 'out-mon-a';
const BR_B = 'out-mon-b';

const USERS = {
  super: { id: 'out-mon-super', email: 'out-mon-super@example.com', name: 'Outbox Monitor Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'out-mon-acct-a', email: 'out-mon-acct-a@example.com', name: 'Outbox Monitor Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  auditorA: { id: 'out-mon-aud-a', email: 'out-mon-aud-a@example.com', name: 'Outbox Monitor Auditor A', role: 'AUDITOR', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  frontDeskA: { id: 'out-mon-fd-a', email: 'out-mon-fd-a@example.com', name: 'Outbox Monitor Front Desk A', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;
const tokens = Object.fromEntries(
  Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
) as Record<keyof typeof USERS, string>;

describe('accounting outbox monitor API (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;

  async function request(method: 'GET' | 'POST', pathName: string, token?: string) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      method,
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }
  const get = (pathName: string, token?: string) => request('GET', pathName, token);
  const post = (pathName: string, token?: string) => request('POST', pathName, token);

  async function cleanup() {
    await pool!.query('DELETE FROM accounting_outbox WHERE branch_id IN ($1, $2)', [BR_A, BR_B]);
    await purgeAuditLogs(pool!, 'DELETE FROM audit_logs WHERE branch_id = $1 OR branch_id = $2', [BR_A, BR_B]);
    await pool!.query('DELETE FROM branches WHERE id IN ($1, $2)', [BR_A, BR_B]);
  }

  async function insertRow(
    branchId: string,
    sourceId: string,
    status: 'QUEUED' | 'FAILED',
    attempts: number,
    lastError: string
  ): Promise<string> {
    const result = await pool!.query(
      `INSERT INTO accounting_outbox
        (source_type, source_id, branch_id, status, amount, currency, attempts, last_error, queued_at)
       VALUES ('EXPENSE_CLAIM', $1, $2, $3, 100, 'NPR', $4, $5, now())
       RETURNING id`,
      [sourceId, branchId, status, attempts, lastError]
    );
    return result.rows[0].id as string;
  }

  before(async () => {
    await cleanup();
    assert.equal(await ensurePostgresConnection(), true, 'the test database must be reachable');
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'OMNA', 'Outbox Monitor A', 'Test')`,
      [BR_A]
    );
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'OMNB', 'Outbox Monitor B', 'Test')`,
      [BR_B]
    );
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));
    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  test('monitor and requeue enforce branch scope and permissions and reset parked rows', async () => {
    const rowFailedA = await insertRow(BR_A, 'mon-claim-a-failed', 'FAILED', 10, 'parked failure');
    const rowQueuedA = await insertRow(BR_A, 'mon-claim-a-queued', 'QUEUED', 10, 'parked queued');
    const rowFailedB = await insertRow(BR_B, 'mon-claim-b-failed', 'FAILED', 10, 'other branch');

    // No gl-view permission: neither route is reachable.
    const noViewGet = await get('/api/accounting/outbox', tokens.frontDeskA);
    assert.equal(noViewGet.status, 403, JSON.stringify(noViewGet.json));
    const noViewPost = await post(`/api/accounting/outbox/${rowFailedA}/requeue`, tokens.frontDeskA);
    assert.equal(noViewPost.status, 403, JSON.stringify(noViewPost.json));

    // gl-view without gl-post: can read its branch, cannot requeue.
    const auditorGet = await get('/api/accounting/outbox', tokens.auditorA);
    assert.equal(auditorGet.status, 200, JSON.stringify(auditorGet.json));
    assert.equal(auditorGet.json.summary.owed, 2);
    assert.equal(auditorGet.json.summary.failed, 1);
    assert.equal(auditorGet.json.summary.parked, 2, 'both FAILED and QUEUED rows at 10 attempts are parked');
    const auditorIds = new Set(auditorGet.json.rows.map((row: any) => row.id));
    assert.ok(auditorIds.has(rowFailedA) && auditorIds.has(rowQueuedA));
    assert.ok(!auditorIds.has(rowFailedB), 'another branch row is not visible');
    const auditorPost = await post(`/api/accounting/outbox/${rowFailedA}/requeue`, tokens.auditorA);
    assert.equal(auditorPost.status, 403, JSON.stringify(auditorPost.json));

    // Branch-bound accountant cannot widen scope or requeue another branch.
    const acctGet = await get('/api/accounting/outbox', tokens.accountantA);
    assert.equal(acctGet.status, 200, JSON.stringify(acctGet.json));
    assert.ok(acctGet.json.rows.every((row: any) => row.branch_id === BR_A));
    const widen = await get(`/api/accounting/outbox?branchId=${BR_B}`, tokens.accountantA);
    assert.equal(widen.status, 403, JSON.stringify(widen.json));
    const allBranches = await get('/api/accounting/outbox?branchId=ALL', tokens.accountantA);
    assert.equal(allBranches.status, 403, JSON.stringify(allBranches.json));
    const crossRequeue = await post(`/api/accounting/outbox/${rowFailedB}/requeue`, tokens.accountantA);
    assert.equal(crossRequeue.status, 404, JSON.stringify(crossRequeue.json));
    const bStill = await pool!.query('SELECT status, attempts FROM accounting_outbox WHERE id = $1', [rowFailedB]);
    assert.equal(bStill.rows[0].status, 'FAILED');
    assert.equal(Number(bStill.rows[0].attempts), 10, 'cross-branch requeue changes nothing');

    const invalidId = await post('/api/accounting/outbox/not-a-uuid/requeue', tokens.accountantA);
    assert.equal(invalidId.status, 400, JSON.stringify(invalidId.json));

    // Global super sees both branches.
    const superGet = await get('/api/accounting/outbox', tokens.super);
    assert.equal(superGet.status, 200, JSON.stringify(superGet.json));
    const superIds = new Set(superGet.json.rows.map((row: any) => row.id));
    assert.ok(superIds.has(rowFailedA) && superIds.has(rowQueuedA) && superIds.has(rowFailedB));

    // gl-post resets the parked row to QUEUED with zero attempts and an audit row.
    const reset = await post(`/api/accounting/outbox/${rowFailedA}/requeue`, tokens.accountantA);
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    assert.equal(reset.json.status, 'QUEUED');
    assert.equal(Number(reset.json.attempts), 0);
    assert.equal(reset.json.last_error, null);
    const stored = await pool!.query(
      'SELECT status, attempts, last_error, queued_at FROM accounting_outbox WHERE id = $1',
      [rowFailedA]
    );
    assert.equal(stored.rows[0].status, 'QUEUED');
    assert.equal(Number(stored.rows[0].attempts), 0);
    assert.equal(stored.rows[0].last_error, null);
    assert.ok(stored.rows[0].queued_at, 'requeue stamps a fresh queued time');
    const audit = await pool!.query(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE action = 'REQUEUE_ACCOUNTING_OUTBOX' AND branch_id = $1 AND details LIKE $2`,
      [BR_A, '%mon-claim-a-failed%']
    );
    assert.ok(Number(audit.rows[0]?.n) >= 1, 'controlled requeue is audited');
    const again = await post(`/api/accounting/outbox/${rowFailedA}/requeue`, tokens.accountantA);
    assert.equal(again.status, 404, 'a healthy queued row is not requeued again');

    const afterGet = await get('/api/accounting/outbox', tokens.accountantA);
    assert.ok(afterGet.status === 200, JSON.stringify(afterGet.json));
    assert.equal(afterGet.json.summary.parked, 1, 'the queued row still at 10 attempts stays parked');
    assert.equal(afterGet.json.summary.failed, 0);
    assert.equal(afterGet.json.summary.owed, 2);
  });
});
