import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({
      connectionString: testDatabaseConnectionString() ?? undefined,
      max: 4,
      connectionTimeoutMillis: 2000,
    });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const BRANCH_ID = 'sob-test-branch';
const ADMIN = {
  id: 'sob-admin',
  email: 'sob-admin@example.com',
  name: 'SOB Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;

describe('staff onboarding login (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);

  async function cleanup() {
    await pool!.query('DELETE FROM employees WHERE branch_id = $1', [BRANCH_ID]);
    await pool!.query("DELETE FROM users WHERE email LIKE 'sob-%@example.com'");
    await pool!.query('DELETE FROM branches WHERE id = $1', [BRANCH_ID]);
  }

  async function request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    auth: string | null = adminToken,
    body?: unknown
  ) {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = `Bearer ${auth}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* a non-JSON body is itself a finding */
    }
    return { status: res.status, json };
  }

  const get = (path: string, auth = adminToken) => request('GET', path, auth);
  const post = (path: string, body: unknown, auth = adminToken) => request('POST', path, auth, body);
  const patch = (path: string, body: unknown, auth = adminToken) => request('PATCH', path, auth, body);

  before(async () => {
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'SOBT', 'Staff Onboarding Branch', 'Test')`,
      [BRANCH_ID]
    );
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));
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
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  test('createLogin creates an HR Self Service login whose one-time password forces a password change', async () => {
    const email = `sob-one-${Date.now()}@example.com`;
    const created = await post('/api/employees', {
      employeeCode: 'SOB-001',
      name: 'SOB Employee One',
      branchId: BRANCH_ID,
      internalEmail: email,
      joiningDateAD: '2026-01-01',
      createLogin: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.login?.role, 'HR_SELF_SERVICE');
    assert.ok(created.json.login?.temporaryPassword);

    const detail = await get(`/api/employees/${created.json.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.ok(detail.json.userId, 'the login must be linked to the employee');

    const login = await request('POST', '/api/auth/login', null, {
      email,
      password: created.json.login.temporaryPassword,
    });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    assert.equal(login.json.user?.mustChangePassword, true);
    assert.ok(login.json.user?.employeeId, 'the login carries its linked employee id');
    assert.equal(login.json.user?.employeeCode, 'SOB-001', 'the login carries its linked employee code');

    const gated = await get(`/api/employees?branchId=${BRANCH_ID}`, login.json.token);
    assert.equal(gated.status, 403, JSON.stringify(gated.json));
    assert.equal(gated.json?.mustChangePassword, true);
  });

  test('loginRole is rejected unless it is HR_SELF_SERVICE', async () => {
    const bad = await post('/api/employees', {
      employeeCode: 'SOB-BADROLE',
      name: 'SOB Bad Role',
      branchId: BRANCH_ID,
      internalEmail: `sob-bad-${Date.now()}@example.com`,
      joiningDateAD: '2026-01-01',
      createLogin: true,
      loginRole: 'ACCOUNTANT',
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));

    const ok = await post('/api/employees', {
      employeeCode: 'SOB-OKROLE',
      name: 'SOB Ok Role',
      branchId: BRANCH_ID,
      internalEmail: `sob-ok-${Date.now()}@example.com`,
      joiningDateAD: '2026-01-01',
      createLogin: true,
      loginRole: 'HR_SELF_SERVICE',
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.login?.role, 'HR_SELF_SERVICE');

    const rejectedPatch = await patch(`/api/employees/${ok.json.id}`, {
      loginRole: 'ACCOUNTANT',
    });
    assert.equal(rejectedPatch.status, 400, JSON.stringify(rejectedPatch.json));
  });

  test('missing email, duplicate email and rollback follow the employee save rules', async () => {
    const missing = await post('/api/employees', {
      employeeCode: 'SOB-NOEMAIL',
      name: 'SOB No Email',
      branchId: BRANCH_ID,
      joiningDateAD: '2026-01-01',
      createLogin: true,
    });
    assert.equal(missing.status, 400, JSON.stringify(missing.json));
    const missingRows = await pool!.query(
      "SELECT count(*)::int AS count FROM employees WHERE employee_code = 'SOB-NOEMAIL'"
    );
    assert.equal(missingRows.rows[0].count, 0);

    const duplicateEmail = `sob-dup-${Date.now()}@example.com`;
    const first = await post('/api/employees', {
      employeeCode: 'SOB-DUP1',
      name: 'SOB Duplicate One',
      branchId: BRANCH_ID,
      internalEmail: duplicateEmail,
      joiningDateAD: '2026-01-01',
      createLogin: true,
    });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const second = await post('/api/employees', {
      employeeCode: 'SOB-DUP2',
      name: 'SOB Duplicate Two',
      branchId: BRANCH_ID,
      internalEmail: duplicateEmail,
      joiningDateAD: '2026-01-01',
      createLogin: true,
    });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    const rolledBack = await pool!.query(
      "SELECT count(*)::int AS count FROM employees WHERE employee_code = 'SOB-DUP2'"
    );
    assert.equal(rolledBack.rows[0].count, 0, 'a failed login must roll back the employee save');
  });

  test('an employee without createLogin gets no user row, and deactivation suspends the login', async () => {
    const noLoginEmail = `sob-nologin-${Date.now()}@example.com`;
    const noLogin = await post('/api/employees', {
      employeeCode: 'SOB-NOLOGIN',
      name: 'SOB No Login',
      branchId: BRANCH_ID,
      internalEmail: noLoginEmail,
      joiningDateAD: '2026-01-01',
    });
    assert.equal(noLogin.status, 201, JSON.stringify(noLogin.json));
    const noUser = await pool!.query('SELECT count(*)::int AS count FROM users WHERE email = $1', [
      noLoginEmail,
    ]);
    assert.equal(noUser.rows[0].count, 0);

    const syncEmail = `sob-sync-${Date.now()}@example.com`;
    const created = await post('/api/employees', {
      employeeCode: 'SOB-SYNC',
      name: 'SOB Sync',
      branchId: BRANCH_ID,
      internalEmail: syncEmail,
      joiningDateAD: '2026-01-01',
      createLogin: true,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const detail = await get(`/api/employees/${created.json.id}`);
    const userId = detail.json.userId;
    assert.ok(userId);

    const deactivated = await patch(`/api/employees/${created.json.id}`, { isActive: false });
    assert.equal(deactivated.status, 200, JSON.stringify(deactivated.json));
    const suspended = await pool!.query('SELECT status FROM users WHERE id = $1', [userId]);
    assert.equal(suspended.rows[0].status, 'inactive');

    const reactivated = await patch(`/api/employees/${created.json.id}`, { isActive: true });
    assert.equal(reactivated.status, 200, JSON.stringify(reactivated.json));
    const restored = await pool!.query('SELECT status FROM users WHERE id = $1', [userId]);
    assert.equal(restored.rows[0].status, 'active');
  });
});
