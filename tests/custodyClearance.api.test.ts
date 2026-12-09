/**
 * Clearing custody on someone else's behalf is its own grant.
 *
 * F4: the offboarding gate refuses to complete while stock is issued, but the
 * roles that run an exit (HR_MANAGER, and a branch or inventory manager) did not
 * hold `consumable-issue-reverse` — the holder's own grant — so the gate could
 * only be cleared by the person leaving, or by widening a role that should not
 * have it.
 *
 * PROVES, against a real Express app and real PostgreSQL, using the DEFAULT
 * permission matrix (not a widened test matrix):
 *   1. `custody-clearance` is granted to HR, inventory, branch and head-office
 *      managers and denied to the field technician and the auditor;
 *   2. HR_MANAGER can return a colleague's units and the clearance writes an
 *      audit row naming the holder;
 *   3. the field technician and the auditor are refused, and nothing moves.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setUsers } from '../server/src/state/runtimeState';
import { purgeAuditLogs } from './support/purgeAuditLogs';

dotenv.config();

const BRANCH = 'CC-TEST-BR';
const EMPLOYEE = 'CC-TEST-EMP';
const PRODUCT = 'CC-TEST-PROD';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (custody clearance)';

const ADMIN = {
  id: 'cc-admin', email: 'cc-admin@example.com', name: 'Admin',
  role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false,
} as any;
const HR = {
  id: 'cc-hr', email: 'cc-hr@example.com', name: 'HR Manager',
  role: 'HR_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;
const TECH = {
  id: 'cc-tech', email: 'cc-tech@example.com', name: 'Field Tech',
  role: 'FIELD_TECHNICIAN', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'cc-auditor', email: 'cc-auditor@example.com', name: 'Auditor',
  role: 'AUDITOR', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;

let server: http.Server | null = null;
let port = 0;

async function call(path: string, token: string, init: RequestInit = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const movement = (token: string, action: string, body: Record<string, unknown>) =>
  call(`/api/employee-stock/${action}`, token, { method: 'POST', body: JSON.stringify(body) });

async function heldQty(): Promise<number> {
  const result = await pool!.query(
    'SELECT COALESCE(SUM(quantity), 0)::int AS held FROM employee_stock_holdings WHERE employee_id = $1',
    [EMPLOYEE]
  );
  return Number(result.rows[0].held);
}

describe('custody clearance grant (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'CC1', 'Clearance branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'CC-EMP-1', 'Leaving Tech', $2)
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'CC-PROD-1', 'Clearance router', 'Devices', 'Product Item', 0)
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand) VALUES ($1, $2, $3, 10)
       ON CONFLICT (product_id, branch_id) DO UPDATE SET quantity_on_hand = 10`,
      [`stk-${BRANCH.toLowerCase()}-${PRODUCT}`, PRODUCT, BRANCH]
    );
    await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);

    // The shipped default catalogue, not a permissive test matrix: this test is
    // about what a real install grants.
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)) as any);
    setUsers([ADMIN, HR, TECH, AUDITOR]);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => { (server as any).closeAllConnections?.(); server!.close(() => resolve()); });
    if (pool) {
      await pool.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM inventory_stock WHERE product_id = $1', [PRODUCT]);
      await pool.query('DELETE FROM products WHERE id = $1', [PRODUCT]);
      await pool.query('DELETE FROM employees WHERE id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
      const client = await pool.connect();
      try {
        await purgeAuditLogs(client, "DELETE FROM audit_logs WHERE details LIKE '%CC-TEST-EMP%'");
      } finally {
        client.release();
      }
      await pool.end();
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('the default catalogue grants clearance to the exit roles only', () => {
    const clearance = DEFAULT_PERMISSIONS_MATRIX['custody-clearance'] as Record<string, boolean>;
    assert.equal(clearance.HR_MANAGER, true);
    assert.equal(clearance.INVENTORY_MANAGER, true);
    assert.equal(clearance.BRANCH_MANAGER, true);
    assert.equal(clearance.HEAD_OFFICE_ADMIN, true);
    assert.equal(clearance.FIELD_TECHNICIAN, false);
    assert.equal(clearance.AUDITOR, false);
    // The gap this fixes: HR never held the holder's own grant.
    assert.equal((DEFAULT_PERMISSIONS_MATRIX['consumable-issue-reverse'] as any).HR_MANAGER, false);
  });

  test('HR clears a colleague\u2019s custody and the clearance is audited', async () => {
    const admin = issueAuthToken(ADMIN);
    const issued = await movement(admin, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 3 });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    assert.equal(await heldQty(), 3);

    const hr = issueAuthToken(HR);
    const returned = await movement(hr, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 });
    assert.equal(returned.status, 201, JSON.stringify(returned.body));
    assert.equal(await heldQty(), 1, 'the clearance moved the units, not just the screen');

    const audited = await pool!.query(
      `SELECT action, details, branch_id FROM audit_logs
        WHERE action = 'CLEAR_EMPLOYEE_STOCK_CUSTODY' AND details LIKE '%' || $1 || '%'`,
      [EMPLOYEE]
    );
    assert.equal(audited.rows.length, 1, 'one clearance, one audit row');
    assert.match(audited.rows[0].details, /CC-TEST-EMP/);
    assert.equal(audited.rows[0].branch_id, BRANCH);
  });

  test('the holder and the auditor cannot clear it', async () => {
    const before = await heldQty();
    const tech = issueAuthToken(TECH);
    const refusedTech = await movement(tech, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(refusedTech.status, 403, JSON.stringify(refusedTech.body));

    const auditor = issueAuthToken(AUDITOR);
    const refusedAudit = await movement(auditor, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(refusedAudit.status, 403, JSON.stringify(refusedAudit.body));

    assert.equal(await heldQty(), before, 'a refused clearance moves nothing');
  });
});
