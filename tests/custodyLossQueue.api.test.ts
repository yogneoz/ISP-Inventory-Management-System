/**
 * A released unit carries its evidence, and a write-off needs clearance.
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. a consume with neither a work order nor a reason is a 400
 *      `EVIDENCE_REQUIRED`, and nothing leaves custody;
 *   2. the same consume with a reason succeeds;
 *   3. `/loss` (the direct write-off route, kept for corrections) refuses a role
 *      that holds the write-off cell but not `custody-clearance`, and accepts the
 *      same request once that grant is present — so the gate is the clearance,
 *      not an accident of the matrix.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setUsers } from '../server/src/state/runtimeState';

dotenv.config();

const BRANCH = 'LQ-TEST-BR';
const EMPLOYEE = 'LQ-TEST-EMP';
const PRODUCT = 'LQ-TEST-PROD';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (loss queue)';

const MANAGER = {
  id: 'lq-manager', email: 'lq-manager@example.com', name: 'Stock Manager',
  role: 'BRANCH_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;

const BASE_MATRIX = {
  'employee-stock-view': { BRANCH_MANAGER: true },
  'stock-deploy': { BRANCH_MANAGER: true },
  'stock-out': { BRANCH_MANAGER: true },
  'consumable-issue-reverse': { BRANCH_MANAGER: true },
  'custody-writeoff': { BRANCH_MANAGER: true },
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

describe('consume evidence and the write-off clearance (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'LQ1', 'Loss queue branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'LQ-EMP-1', 'Loss Tech', $2)
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'LQ-PROD-1', 'Loss router', 'Devices', 'Product Item', 0)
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

    setUsers([MANAGER]);
    setPermissionMatrix(BASE_MATRIX);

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
      await pool.end();
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('a consume without a work order or a reason is refused', async () => {
    const token = issueAuthToken(MANAGER);
    const issued = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));

    const silent = await movement(token, 'consume', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(silent.status, 400, JSON.stringify(silent.body));
    assert.equal(silent.body.code, 'EVIDENCE_REQUIRED');
    assert.equal(await heldQty(), 2, 'the refused release moved nothing');

    const explained = await movement(token, 'consume', {
      employeeId: EMPLOYEE,
      productId: PRODUCT,
      quantity: 1,
      reason: 'Replaced a failed splitter on site',
    });
    assert.equal(explained.status, 201, JSON.stringify(explained.body));
    assert.equal(await heldQty(), 1);
  });

  test('the direct loss route needs custody-clearance', async () => {
    const token = issueAuthToken(MANAGER);
    const body = { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1, reason: 'Cut cable, unit unusable' };

    const refused = await movement(token, 'loss', body);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(await heldQty(), 1, 'a refused write-off wrote nothing');

    setPermissionMatrix({ ...BASE_MATRIX, 'custody-clearance': { BRANCH_MANAGER: true } });
    const allowed = await movement(token, 'loss', body);
    assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
    assert.equal(await heldQty(), 0);
  });
});
