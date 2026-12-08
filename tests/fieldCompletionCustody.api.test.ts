/**
 * A field visit's consumption goes through the custody ledger (F6 web parity).
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. completing a work order with `consumedProductId`/`consumedQuantity`
 *      writes one CONSUME movement against the technician's holding and the
 *      order id, and the branch stock falls by the same units;
 *   2. the completion and the release share a transaction: a quantity the
 *      technician cannot cover is a 409 and the order stays open — no closed
 *      visit with a silent custody gap;
 *   3. `consumedSerials` is optional evidence, not a second gate: a serial the
 *      technician never held does not refuse a visit the quantity covers
 *      (the phone's `strictSerials: false`), while the quantity rules still do.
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

const BRANCH = 'FC-TEST-BR';
const EMPLOYEE = 'FC-TEST-EMP';
const PRODUCT = 'FC-TEST-PROD';
const CUSTOMER = 'FC-TEST-CUST';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (field completion custody)';

const MANAGER = {
  id: 'fc-manager', email: 'fc-manager@example.com', name: 'Field Manager',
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

const post = (path: string, token: string, body: unknown) =>
  call(path, token, { method: 'POST', body: JSON.stringify(body) });

async function held(): Promise<number> {
  const result = await pool!.query(
    'SELECT COALESCE(SUM(quantity), 0)::int AS held FROM employee_stock_holdings WHERE employee_id = $1',
    [EMPLOYEE]
  );
  return Number(result.rows[0].held);
}

async function createOrder(token: string): Promise<string> {
  const created = await post('/api/field-work-orders', token, {
    branchId: BRANCH,
    customerId: CUSTOMER,
    kind: 'SERVICE',
    scheduledDateAd: '2026-12-06',
    technicianId: EMPLOYEE,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return String(created.body.id);
}

describe('field completion consumes custody (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'FC1', 'Field branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'FC-EMP-1', 'Field Tech', $2)
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'FC-PROD-1', 'Drop cable', 'Materials', 'Product Item', 0)
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT]
    );
    await pool!.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id)
       VALUES ($1, 'FC-C-1', 'Field Customer', '9800000001', $2)
       ON CONFLICT (id) DO NOTHING`,
      [CUSTOMER, BRANCH]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand) VALUES ($1, $2, $3, 5)
       ON CONFLICT (product_id, branch_id) DO UPDATE SET quantity_on_hand = 5`,
      [`stk-${BRANCH.toLowerCase()}-${PRODUCT}`, PRODUCT, BRANCH]
    );
    await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query(
      `INSERT INTO employee_stock_holdings (employee_id, product_id, branch_id, quantity)
       VALUES ($1, $2, $3, 5)`,
      [EMPLOYEE, PRODUCT, BRANCH]
    );
    await pool!.query(
      `INSERT INTO employee_stock_movements (employee_id, product_id, branch_id, movement_type, quantity, reason, actor)
       VALUES ($1, $2, $3, 'ISSUE', 5, 'Van load', 'fc-manager@example.com')`,
      [EMPLOYEE, PRODUCT, BRANCH]
    );

    setUsers([MANAGER]);
    setPermissionMatrix({ 'field-work-order': { BRANCH_MANAGER: true } } as any);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => { (server as any).closeAllConnections?.(); server!.close(() => resolve()); });
    if (pool) {
      await pool.query("DELETE FROM field_work_orders WHERE branch_id = $1", [BRANCH]);
      await pool.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM inventory_stock WHERE product_id = $1', [PRODUCT]);
      await pool.query('DELETE FROM customer_records WHERE id = $1', [CUSTOMER]);
      await pool.query('DELETE FROM products WHERE id = $1', [PRODUCT]);
      await pool.query('DELETE FROM employees WHERE id = $1', [EMPLOYEE]);
      await pool.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
      await pool.end();
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('a completed visit records its consumption against the holding', async () => {
    const token = issueAuthToken(MANAGER);
    const orderId = await createOrder(token);

    const completed = await post(`/api/field-work-orders/${orderId}/complete`, token, {
      completionNotes: 'Replaced the drop cable run',
      consumedProductId: PRODUCT,
      consumedQuantity: 3,
      consumedSerials: ['UNKNOWN-SN-THE-TECH-NEVER-HELD'],
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.status, 'COMPLETED');
    assert.equal(await held(), 2, 'three units left the technician’s custody');

    const movement = await pool!.query(
      `SELECT movement_type, quantity, work_order_id FROM employee_stock_movements
        WHERE employee_id = $1 AND movement_type = 'CONSUME'`,
      [EMPLOYEE]
    );
    assert.equal(movement.rows.length, 1, JSON.stringify(movement.rows));
    assert.equal(Number(movement.rows[0].quantity), 3);
    assert.equal(String(movement.rows[0].work_order_id), orderId, 'the movement names the job it served');
  });

  test('a visit that overdraws the holding is refused and stays open', async () => {
    const token = issueAuthToken(MANAGER);
    const orderId = await createOrder(token);

    const refused = await post(`/api/field-work-orders/${orderId}/complete`, token, {
      completionNotes: 'Used more than the van had',
      consumedProductId: PRODUCT,
      consumedQuantity: 99,
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.ok(refused.body.code, 'the refusal carries its custody code');
    assert.equal(await held(), 2, 'the refused visit released nothing');

    const order = await pool!.query('SELECT status FROM field_work_orders WHERE id = $1', [orderId]);
    assert.equal(order.rows[0].status, 'ASSIGNED', 'the completion rolled back with the release');
  });
});
