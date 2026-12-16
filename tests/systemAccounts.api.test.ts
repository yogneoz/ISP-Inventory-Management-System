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

const BRANCH_ID = 'sysacc-test-branch';
const baseUser = {
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const SUPER = { ...baseUser, id: 'sysacc-super', email: 'sysacc-super@example.com', name: 'SysAcc Super', role: 'SUPER_ADMIN' } as any;
const SUB = { ...baseUser, id: 'sysacc-sub', email: 'sysacc-sub@example.com', name: 'SysAcc Sub', role: 'HEAD_OFFICE_ADMIN' } as any;
const HR = { ...baseUser, id: 'sysacc-hr', email: 'sysacc-hr@example.com', name: 'SysAcc HR', role: 'HR_MANAGER' } as any;
const FRONT = { ...baseUser, id: 'sysacc-front', email: 'sysacc-front@example.com', name: 'SysAcc Front', role: 'FRONT_DESK' } as any;

describe('system accounts (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const superToken = issueAuthToken(SUPER);
  const subToken = issueAuthToken(SUB);
  const hrToken = issueAuthToken(HR);
  const frontToken = issueAuthToken(FRONT);

  async function cleanup() {
    await pool!.query('DELETE FROM employees WHERE branch_id = $1', [BRANCH_ID]);
    await pool!.query("DELETE FROM users WHERE email LIKE 'sysacc-%@example.com'");
    await pool!.query('DELETE FROM branches WHERE id = $1', [BRANCH_ID]);
  }

  async function request(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    auth: string,
    body?: unknown
  ) {
    const headers: Record<string, string> = { authorization: `Bearer ${auth}` };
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

  const get = (path: string, auth = superToken) => request('GET', path, auth);
  const post = (path: string, body: unknown, auth = superToken) => request('POST', path, auth, body);
  const put = (path: string, body: unknown, auth = superToken) => request('PUT', path, auth, body);
  const del = (path: string, auth = superToken) => request('DELETE', path, auth);

  before(async () => {
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'SYSAC', 'System Account Branch', 'Test')`,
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

  test('Super Admin creates an unlinked system account with a one-time password', async () => {
    const email = `sysacc-${Date.now()}@example.com`;
    const created = await post('/api/users', {
      name: 'SysAcc Service',
      email,
      role: 'FRONT_DESK',
      branchId: BRANCH_ID,
      allowedBranchIds: [BRANCH_ID],
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.ok(created.json.temporaryPassword);
    assert.equal(created.json.mustChangePassword, true);
    const linked = await pool!.query('SELECT count(*)::int AS count FROM employees WHERE user_id = $1', [
      created.json.id,
    ]);
    assert.equal(linked.rows[0].count, 0, 'a system account has no employee link');

    const oldDefault = await request('POST', '/api/auth/login', '', {
      email,
      password: 'password@123',
    });
    assert.equal(oldDefault.status, 401, 'the old default password must not work');

    const firstLogin = await request('POST', '/api/auth/login', '', {
      email,
      password: created.json.temporaryPassword,
    });
    assert.equal(firstLogin.status, 200, JSON.stringify(firstLogin.json));
    assert.equal(firstLogin.json.user?.mustChangePassword, true);

    const removed = await del(`/api/users/${created.json.id}`);
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
  });

  test('Head Office Admin, HR Manager and Front Desk get 403 on POST /api/users', async () => {
    for (const [label, auth] of [
      ['Head Office Admin', subToken],
      ['HR Manager', hrToken],
      ['Front Desk', frontToken],
    ] as const) {
      const reply = await post(
        '/api/users',
        {
          name: `SysAcc ${label}`,
          email: `sysacc-forbid-${label.toLowerCase().replace(/\s+/g, '-')}@example.com`,
          role: 'FRONT_DESK',
          branchId: BRANCH_ID,
          allowedBranchIds: [BRANCH_ID],
        },
        auth
      );
      assert.equal(reply.status, 403, `${label}: ${JSON.stringify(reply.json)}`);
    }
  });

  test('linked staff logins are read-only by name, cannot take admin roles and cannot be deleted', async () => {
    const email = `sysacc-staff-${Date.now()}@example.com`;
    const employee = await post('/api/employees', {
      employeeCode: 'SYSAC-STAFF',
      name: 'SysAcc Staff',
      branchId: BRANCH_ID,
      internalEmail: email,
      joiningDateAD: '2026-01-01',
      createLogin: true,
    });
    assert.equal(employee.status, 201, JSON.stringify(employee.json));
    const detail = await get(`/api/employees/${employee.json.id}`);
    const userId = detail.json.userId;
    assert.ok(userId);

    const subRole = await put(
      `/api/users/${userId}`,
      {
        name: 'SysAcc Staff',
        email,
        role: 'ACCOUNTANT',
        branchId: BRANCH_ID,
        allowedBranchIds: [BRANCH_ID],
      },
      subToken
    );
    assert.equal(subRole.status, 200, JSON.stringify(subRole.json));
    assert.equal(subRole.json.role, 'ACCOUNTANT');

    const subAdminRole = await put(
      `/api/users/${userId}`,
      {
        name: 'SysAcc Staff',
        email,
        role: 'SUPER_ADMIN',
        branchId: BRANCH_ID,
        allowedBranchIds: [BRANCH_ID],
      },
      subToken
    );
    assert.ok([400, 403].includes(subAdminRole.status), JSON.stringify(subAdminRole.json));

    const subRename = await put(
      `/api/users/${userId}`,
      {
        name: 'Changed By Sub Admin',
        email,
        role: 'ACCOUNTANT',
        branchId: BRANCH_ID,
        allowedBranchIds: [BRANCH_ID],
      },
      subToken
    );
    assert.equal(subRename.status, 400, JSON.stringify(subRename.json));

    const deleteStaff = await del(`/api/users/${userId}`);
    assert.equal(deleteStaff.status, 409, JSON.stringify(deleteStaff.json));
  });

  test('only Super Admin can edit, reset or delete an unlinked system account', async () => {
    const email = `sysacc-locked-${Date.now()}@example.com`;
    const created = await post('/api/users', {
      name: 'SysAcc Locked',
      email,
      role: 'FRONT_DESK',
      branchId: BRANCH_ID,
      allowedBranchIds: [BRANCH_ID],
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.id;

    const subEdit = await put(
      `/api/users/${id}`,
      {
        name: 'SysAcc Locked',
        email,
        role: 'FRONT_DESK',
        branchId: BRANCH_ID,
        allowedBranchIds: [BRANCH_ID],
      },
      subToken
    );
    assert.equal(subEdit.status, 403, JSON.stringify(subEdit.json));

    const subDelete = await del(`/api/users/${id}`, subToken);
    assert.equal(subDelete.status, 403, JSON.stringify(subDelete.json));

    const superDelete = await del(`/api/users/${id}`);
    assert.equal(superDelete.status, 200, JSON.stringify(superDelete.json));
  });
});
