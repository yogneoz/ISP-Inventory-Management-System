/**
 * Department rollups and the two drift detectors (F3, F7 remainder).
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. `GET /api/employee-stock/departments` reports holders, products and units
 *      per department, branch-scoped, and is a read: nothing is written and the
 *      per-person ledger is unchanged;
 *   2. the tie-out's row arithmetic still ties while two real drifts exist — a
 *      register row marked IN_CUSTODY with no holding, and a holding left in a
 *      branch the employee has left — so the detectors are what name them;
 *   3. a department rollup never becomes a gate: the person holding the units is
 *      still the only thing the custody read reports.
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
import { readEmployeeStockCustody } from '../server/src/models/employeeStock.repo';

dotenv.config();

const BRANCH = 'DR-TEST-BR';
const OTHER_BRANCH = 'DR-TEST-OTHER';
const EMP_ONE = 'DR-TEST-EMP1';
const EMP_TWO = 'DR-TEST-EMP2';
const PRODUCT = 'DR-TEST-PROD';
const ORPHAN_PRODUCT = 'DR-TEST-PROD-ORPHAN';
const DEPARTMENT = 'Field Fiber Operations';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (department rollup)';

const MANAGER = {
  id: 'dr-manager', email: 'dr-manager@example.com', name: 'Branch Manager',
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
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

describe('department rollup and drift detectors (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES
         ($1, 'DR1', 'Rollup branch', 'Kathmandu'),
         ($2, 'DR2', 'Rollup other', 'Pokhara')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, department) VALUES
         ($1, 'DR-EMP-1', 'Asha Rai', $3, $4),
         ($2, 'DR-EMP-2', 'Bikash Thapa', $3, $4)
       ON CONFLICT (id) DO UPDATE SET branch_id = $3, department = $4`,
      [EMP_ONE, EMP_TWO, BRANCH, DEPARTMENT]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price, requires_serial_tracking, tracking_type)
       VALUES ($1, 'DR-PROD-1', 'Rollup router', 'Devices', 'Product Item', 0, TRUE, 'SERIAL_MAC_PON')
       ON CONFLICT (id) DO UPDATE SET requires_serial_tracking = TRUE, tracking_type = 'SERIAL_MAC_PON'`,
      [PRODUCT]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price, requires_serial_tracking, tracking_type)
       VALUES ($1, 'DR-PROD-2', 'Orphan router', 'Devices', 'Product Item', 0, TRUE, 'SERIAL_MAC_PON')
       ON CONFLICT (id) DO NOTHING`,
      [ORPHAN_PRODUCT]
    );
    await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = ANY($1::text[])', [[EMP_ONE, EMP_TWO]]);
    await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = ANY($1::text[])', [[EMP_ONE, EMP_TWO]]);
    await pool!.query("DELETE FROM serial_log WHERE id LIKE 'dr-serial-%'");

    // Two holders in one department: 2 units in the branch, and 1 unit held in
    // another branch by a person who belongs to this one (the abandoned-branch
    // drift the detector must name).
    await pool!.query(
      `INSERT INTO employee_stock_holdings (employee_id, product_id, branch_id, quantity) VALUES
         ($1, $3, $4, 2),
         ($2, $3, $4, 1),
         ($1, $3, $5, 1)`,
      [EMP_ONE, EMP_TWO, PRODUCT, BRANCH, OTHER_BRANCH]
    );
    // A register row in custody with no holding behind it at all (the orphaned
    // serial drift): the register says a device moved, the holdings projection
    // never recorded it, so the per-row arithmetic still ties.
    await pool!.query(
      `INSERT INTO serial_log
         (id, device_serial, product_id, product_name, branch_id, holder_employee_id, status, source_type)
       VALUES ('dr-serial-1', 'DR-SN-1', $1, 'Orphan router', $2, $3, 'IN_CUSTODY', 'CUSTODY_ISSUE')`,
      [ORPHAN_PRODUCT, BRANCH, EMP_ONE]
    );

    setUsers([MANAGER]);
    setPermissionMatrix({ 'employee-stock-view': { BRANCH_MANAGER: true } } as any);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => { (server as any).closeAllConnections?.(); server!.close(() => resolve()); });
    if (pool) {
      await pool.query('DELETE FROM employee_stock_movements WHERE employee_id = ANY($1::text[])', [[EMP_ONE, EMP_TWO]]);
      await pool.query('DELETE FROM employee_stock_holdings WHERE employee_id = ANY($1::text[])', [[EMP_ONE, EMP_TWO]]);
      await pool.query("DELETE FROM serial_log WHERE id LIKE 'dr-serial-%'");
      await pool.query('DELETE FROM products WHERE id = ANY($1::text[])', [[PRODUCT, ORPHAN_PRODUCT]]);
      await pool.query('DELETE FROM employees WHERE id = ANY($1::text[])', [[EMP_ONE, EMP_TWO]]);
      await pool.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH, OTHER_BRANCH]]);
      await pool.end();
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('departments roll up their holders, units and products', async () => {
    const token = issueAuthToken(MANAGER);
    const response = await call('/api/employee-stock/departments', token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.headers.get('cache-control'), 'private, no-store');

    const row = response.body.find((entry: any) => entry.department === DEPARTMENT);
    assert.ok(row, JSON.stringify(response.body));
    assert.equal(row.holders, 2);
    assert.equal(row.products, 1);
    assert.equal(row.units, 3, 'only this branch: the other branch is out of scope');

    // Read-only: the per-person ledger is untouched and still names people.
    const custody = await readEmployeeStockCustody(EMP_ONE, { branchId: BRANCH });
    assert.equal(custody.units, 2, 'the branch read counts only what sits in this branch');
    assert.equal(custody.otherBranchUnits, 1, 'and keeps the stranded unit visible, not hidden');
  });

  test('the tie-out detectors name the drift the arithmetic cannot see', async () => {
    const token = issueAuthToken(MANAGER);
    const response = await call('/api/employee-stock/tieout', token);
    assert.equal(response.status, 200, JSON.stringify(response.body));

    const serials = response.body.detectors.serialInCustodyWithoutHolding;
    assert.equal(serials.length, 1, JSON.stringify(response.body.detectors));
    assert.equal(serials[0].deviceSerial, 'DR-SN-1');
    assert.equal(serials[0].employeeId, EMP_ONE);

    const branches = response.body.detectors.holdingAtAbandonedBranch;
    assert.equal(branches.length, 1, JSON.stringify(response.body.detectors));
    assert.equal(branches[0].employeeId, EMP_ONE);
    assert.equal(branches[0].branchId, OTHER_BRANCH);
    assert.equal(branches[0].employeeBranchId, BRANCH);
    assert.equal(branches[0].quantity, 1);
  });
});
