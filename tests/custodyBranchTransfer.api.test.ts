/**
 * A branch transfer cannot move a person away from the stock they hold.
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. a transfer request is refused with the typed 409 `EMPLOYEE_STOCK_HELD`
 *      while units are issued, and writes no transfer row;
 *   2. approval re-checks custody (it can change between request and decision):
 *      the approval is refused, the employee stays in the branch and the request
 *      stays PENDING; once the units are returned the same approval succeeds;
 *   3. a branch-scoped custody read returns only that branch's rows and reports
 *      what the person holds in another branch, so a branch screen is neither
 *      blind to it nor shown it as its own.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { businessDateAD } from '../shared/businessDate';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setUsers } from '../server/src/state/runtimeState';
import { readEmployeeStockCustody } from '../server/src/models/employeeStock.repo';

dotenv.config();

const TODAY = businessDateAD();
const BRANCH = 'BT-TEST-BR';
const OTHER_BRANCH = 'BT-TEST-OTHER';
const EMPLOYEE = 'BT-TEST-EMP';
const PRODUCT = 'BT-TEST-PROD';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (custody transfer guard)';

const HR = {
  id: 'bt-hr', email: 'bt-hr@example.com', name: 'HR Manager',
  role: 'HR_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH, OTHER_BRANCH], canSwitchUser: false,
} as any;
const APPROVER = {
  id: 'bt-approver', email: 'bt-approver@example.com', name: 'Head Office Admin',
  role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false,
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

async function employeeBranch(id: string): Promise<string> {
  const result = await pool!.query('SELECT branch_id FROM employees WHERE id = $1', [id]);
  return String(result.rows[0]?.branch_id || '');
}

async function transferRows(): Promise<number> {
  const result = await pool!.query(
    'SELECT count(*)::int AS n FROM hr_employee_branch_transfers WHERE employee_id = $1',
    [EMPLOYEE]
  );
  return Number(result.rows[0].n);
}

describe('a branch transfer cannot strand custody (API)', { skip: skipNoDb }, () => {
  let pendingTransferId = '';

  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES
         ($1, 'BT1', 'Transfer source', 'Kathmandu'),
         ($2, 'BT2', 'Transfer destination', 'Pokhara')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'BT-EMP-1', 'Moving Tech', $2)
       ON CONFLICT (id) DO UPDATE SET branch_id = $2`,
      [EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'BT-PROD-1', 'Transfer router', 'Devices', 'Product Item', 0)
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand) VALUES
         ($1, $2, $3, 5), ($4, $2, $5, 5)
       ON CONFLICT (product_id, branch_id) DO UPDATE SET quantity_on_hand = 5`,
      [`stk-${BRANCH.toLowerCase()}-${PRODUCT}`, PRODUCT, BRANCH, `stk-${OTHER_BRANCH.toLowerCase()}-${PRODUCT}`, OTHER_BRANCH]
    );
    await pool!.query('DELETE FROM hr_employee_branch_transfers WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);

    setUsers([HR, APPROVER]);
    setPermissionMatrix({
      'hr-employee-manage': { HR_MANAGER: true, SUPER_ADMIN: true },
      'employee-stock-view': { HR_MANAGER: true, SUPER_ADMIN: true },
      'stock-deploy': { HR_MANAGER: true, SUPER_ADMIN: true },
      'stock-out': { HR_MANAGER: true, SUPER_ADMIN: true },
      'consumable-issue-reverse': { HR_MANAGER: true, SUPER_ADMIN: true },
    } as any);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => { (server as any).closeAllConnections?.(); server!.close(() => resolve()); });
    if (pool) {
      await pool.query('DELETE FROM hr_employee_branch_transfers WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM inventory_stock WHERE product_id = $1', [PRODUCT]);
      await pool.query('DELETE FROM products WHERE id = $1', [PRODUCT]);
      await pool.query('DELETE FROM employees WHERE id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH, OTHER_BRANCH]]);
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('a transfer request is refused while the employee holds stock', async () => {
    const token = issueAuthToken(HR);
    const issued = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    const before = await transferRows();

    const refused = await call(`/api/employees/${EMPLOYEE}/transfer`, token, {
      method: 'POST',
      body: JSON.stringify({ branchId: OTHER_BRANCH, reason: 'Rebalance the Pokhara crew', effectiveDateAD: TODAY }),
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'EMPLOYEE_STOCK_HELD');
    assert.equal(await transferRows(), before, 'a refused request writes no transfer row');
    assert.equal(await employeeBranch(EMPLOYEE), BRANCH);
  });

  test('approval re-checks custody, and clears once the units come back', async () => {
    const token = issueAuthToken(HR);
    const approver = issueAuthToken(APPROVER);
    const returned = await movement(token, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(returned.status, 201, JSON.stringify(returned.body));

    const requested = await call(`/api/employees/${EMPLOYEE}/transfer`, token, {
      method: 'POST',
      body: JSON.stringify({ branchId: OTHER_BRANCH, reason: 'Rebalance the Pokhara crew', effectiveDateAD: TODAY }),
    });
    assert.equal(requested.status, 200, JSON.stringify(requested.body));
    pendingTransferId = requested.body.transferId;

    // Stock issued after the request: the decision is the write that must not strand it.
    const issued = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));

    const refused = await call(`/api/hr/branch-transfers/${pendingTransferId}/approve`, approver, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'EMPLOYEE_STOCK_HELD');
    assert.equal(await employeeBranch(EMPLOYEE), BRANCH, 'the employee did not move');
    const stillPending = await pool!.query(
      'SELECT status FROM hr_employee_branch_transfers WHERE id = $1',
      [pendingTransferId]
    );
    assert.equal(stillPending.rows[0].status, 'PENDING');

    const cleared = await movement(token, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 });
    assert.equal(cleared.status, 201, JSON.stringify(cleared.body));

    const approved = await call(`/api/hr/branch-transfers/${pendingTransferId}/approve`, approver, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(await employeeBranch(EMPLOYEE), OTHER_BRANCH, 'the move lands once the ledger is clean');
  });

  test('a scoped custody read shows its branch and reports the rest', async () => {
    // One unit in the source branch, one in the destination: a branch screen
    // sees only its own rows and a count of what is elsewhere.
    await pool!.query(
      `INSERT INTO employee_stock_movements (employee_id, product_id, branch_id, movement_type, quantity, reason, actor)
       VALUES ($1, $2, $3, 'ISSUE', 2, 'scope fixture', 'bt-test'),
              ($1, $2, $4, 'ISSUE', 1, 'scope fixture', 'bt-test')`,
      [EMPLOYEE, PRODUCT, BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO employee_stock_holdings (employee_id, product_id, branch_id, quantity)
       VALUES ($1, $2, $3, 2), ($1, $2, $4, 1)`,
      [EMPLOYEE, PRODUCT, BRANCH, OTHER_BRANCH]
    );

    const scoped = await readEmployeeStockCustody(EMPLOYEE, { branchId: BRANCH });
    assert.equal(scoped.units, 2, 'only the requested branch');
    assert.equal(scoped.products.length, 1);
    assert.equal(scoped.otherBranchUnits, 1, 'the other branch is reported, not hidden');

    const all = await readEmployeeStockCustody(EMPLOYEE);
    assert.equal(all.units, 3, 'the unscoped read is the whole ledger');
    assert.equal(all.otherBranchUnits, 0);
  });
});
