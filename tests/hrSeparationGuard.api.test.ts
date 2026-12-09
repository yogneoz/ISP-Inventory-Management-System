/**
 * A separation date cannot bypass the custody gate.
 *
 * The offboarding checklist refuses completion while stock is issued, but the
 * employee master's separation date deactivates the employee and suspends the
 * login without ever touching a checklist — the same exit by a side door.
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. PATCH with today's separation date while units are issued is a 409
 *      `EMPLOYEE_STOCK_HELD`, and nothing is written: the date stays null, the
 *      employee stays active;
 *   2. returning the units clears the block and the same PATCH then succeeds;
 *   3. an employee holding nothing is not blocked (the guard is not a blanket
 *      refusal).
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

dotenv.config();

const TODAY = businessDateAD();
const BRANCH = 'SG-TEST-BR';
const EMPLOYEE = 'SG-TEST-EMP';
const FREE_EMPLOYEE = 'SG-TEST-EMP2';
const PRODUCT = 'SG-TEST-PROD';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (separation guard)';

const HR = {
  id: 'sg-hr', email: 'sg-hr@example.com', name: 'HR Manager',
  role: 'BRANCH_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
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

async function employeeRow(id: string) {
  const result = await pool!.query(
    'SELECT separation_date_ad, is_active FROM employees WHERE id = $1',
    [id]
  );
  return result.rows[0];
}

describe('a separation date cannot bypass custody (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'SG1', 'Separation branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES
         ($1, 'SG-SEP-1', 'Leaving Tech', $3),
         ($2, 'SG-SEP-2', 'Staying Tech', $3)
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE, FREE_EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'SG-PROD-1', 'Separation router', 'Devices', 'Product Item', 0)
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand) VALUES ($1, $2, $3, 5)
       ON CONFLICT (product_id, branch_id) DO UPDATE SET quantity_on_hand = 5`,
      [`stk-${BRANCH.toLowerCase()}-${PRODUCT}`, PRODUCT, BRANCH]
    );
    await pool!.query(
      "UPDATE employees SET separation_date_ad = NULL, is_active = TRUE WHERE id = ANY($1::text[])",
      [[EMPLOYEE, FREE_EMPLOYEE]]
    );
    await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = ANY($1::text[])', [[EMPLOYEE, FREE_EMPLOYEE]]);
    await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = ANY($1::text[])', [[EMPLOYEE, FREE_EMPLOYEE]]);

    setUsers([HR]);
    setPermissionMatrix({
      'hr-employee-manage': { BRANCH_MANAGER: true },
      'employee-stock-view': { BRANCH_MANAGER: true },
      'stock-deploy': { BRANCH_MANAGER: true },
      'stock-out': { BRANCH_MANAGER: true },
      'consumable-issue-reverse': { BRANCH_MANAGER: true },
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
      await pool.query('DELETE FROM employee_stock_movements WHERE employee_id = ANY($1::text[])', [[EMPLOYEE, FREE_EMPLOYEE]]);
      await pool.query('DELETE FROM employee_stock_holdings WHERE employee_id = ANY($1::text[])', [[EMPLOYEE, FREE_EMPLOYEE]]);
      await pool.query('DELETE FROM inventory_stock WHERE product_id = $1', [PRODUCT]);
      await pool.query('DELETE FROM products WHERE id = $1', [PRODUCT]);
      await pool.query('DELETE FROM employees WHERE id = ANY($1::text[])', [[EMPLOYEE, FREE_EMPLOYEE]]);
      await pool.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('the separation date is refused while units are still issued', async () => {
    const token = issueAuthToken(HR);
    const issued = await call('/api/employee-stock/issue', token, {
      method: 'POST',
      body: JSON.stringify({ employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 }),
    });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));

    const refused = await call(`/api/employees/${EMPLOYEE}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ separationDateAD: TODAY }),
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'EMPLOYEE_STOCK_HELD');
    assert.match(refused.body.message, /still issued/);

    const row = await employeeRow(EMPLOYEE);
    assert.equal(row.separation_date_ad, null, 'the refused update wrote nothing');
    assert.equal(row.is_active, true, 'the employee stays active');

    const returned = await call('/api/employee-stock/return', token, {
      method: 'POST',
      body: JSON.stringify({ employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 }),
    });
    assert.equal(returned.status, 201, JSON.stringify(returned.body));

    const separated = await call(`/api/employees/${EMPLOYEE}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ separationDateAD: TODAY }),
    });
    assert.equal(separated.status, 200, JSON.stringify(separated.body));
    const after = await employeeRow(EMPLOYEE);
    assert.ok(after.separation_date_ad, 'the date is written once the ledger is clean');
    assert.equal(after.is_active, false, 'separation still deactivates the employee');
  });

  test('an employee holding nothing is not blocked', async () => {
    const token = issueAuthToken(HR);
    const separated = await call(`/api/employees/${FREE_EMPLOYEE}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ separationDateAD: TODAY }),
    });
    assert.equal(separated.status, 200, JSON.stringify(separated.body));
    const row = await employeeRow(FREE_EMPLOYEE);
    assert.ok(row.separation_date_ad);
  });
});
