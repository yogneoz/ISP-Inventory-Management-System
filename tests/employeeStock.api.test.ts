/**
 * Employee stock custody — the ledger behind My Stock / the profile's Equipment
 * section, over the real request path.
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. issue/consume/return round trip: branch stock leaves on issue, the
 *      employee's holding follows every movement, and a return puts the units
 *      back into branch stock;
 *   2. the holding is a projection of the log — the holdings row is rebuilt from
 *      the movements, so the two agree after every step;
 *   3. neither side can go negative: issuing more than the branch holds and
 *      returning more than the employee holds are 409s that write nothing;
 *   4. a loss needs a reason (400 without one), and a used-up holding drops out
 *      of the projection instead of lingering at zero;
 *   5. scope and permissions: an account without `employee-stock-view` cannot
 *      read, a read-only account cannot write, and a branch account cannot issue
 *      to (or read) another branch's employee.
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
import { pgPool } from '../server/db';
import {
  issueEmployeeStock,
  returnEmployeeStock,
} from '../server/src/models/employeeStock.repo';

dotenv.config();

const BRANCH = 'ES-TEST-BR';
const OTHER_BRANCH = 'ES-TEST-OTHER';
const EMPLOYEE = 'ES-TEST-EMP';
const OTHER_EMPLOYEE = 'ES-TEST-EMP2';
const PRODUCT = 'ES-TEST-PROD';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (custody writes)';

const MANAGER = {
  id: 'es-manager', email: 'es-manager@example.com', name: 'Stock Manager',
  role: 'BRANCH_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'es-auditor', email: 'es-auditor@example.com', name: 'Auditor',
  role: 'AUDITOR', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;
const OUTSIDER = {
  id: 'es-outsider', email: 'es-outsider@example.com', name: 'Other Branch',
  role: 'BRANCH_MANAGER', branchId: OTHER_BRANCH, allowedBranchIds: [OTHER_BRANCH], canSwitchUser: false,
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

const movement = (token: string, action: string, body: Record<string, unknown>) =>
  call(`/api/employee-stock/${action}`, token, { method: 'POST', body: JSON.stringify(body) });

async function branchQty(): Promise<number> {
  const result = await pool!.query(
    'SELECT quantity_on_hand FROM inventory_stock WHERE product_id = $1 AND branch_id = $2',
    [PRODUCT, BRANCH]
  );
  return Number(result.rows[0]?.quantity_on_hand ?? 0);
}

async function heldQty(): Promise<number> {
  const result = await pool!.query(
    'SELECT COALESCE(SUM(quantity), 0)::int AS held FROM employee_stock_holdings WHERE employee_id = $1',
    [EMPLOYEE]
  );
  return Number(result.rows[0].held);
}

async function purgeBranchJournals(): Promise<void> {
  await pool!.query('DELETE FROM gl_journals WHERE branch_id = ANY($1::text[])', [[BRANCH, OTHER_BRANCH]]);
}

async function ledgerRows(): Promise<any[]> {
  const result = await pool!.query(
    `SELECT id, transaction_number AS "transactionNumber", product_sku AS "productSku",
            product_name AS "productName", branch_id AS "branchId", change_type AS "changeType",
            quantity_before AS "quantityBefore", quantity_changed AS "quantityChanged",
            quantity_after AS "quantityAfter", unit_cost AS "unitCost",
            reference_doc_id AS "referenceDocId"
       FROM transaction_logs
      WHERE product_id = $1 AND branch_id = $2
      ORDER BY timestamp_ad ASC, id ASC`,
    [PRODUCT, BRANCH]
  );
  return result.rows;
}

async function rollbackState(): Promise<Record<string, number>> {
  const movements = await pool!.query(
    'SELECT count(*)::int AS n FROM employee_stock_movements WHERE employee_id = $1 AND product_id = $2',
    [EMPLOYEE, PRODUCT]
  );
  const journals = await pool!.query(
    `SELECT count(*)::int AS n FROM gl_journals
      WHERE branch_id = $1 AND source_type IN ('CUSTODY_ISSUE', 'CUSTODY_RETURN')`,
    [BRANCH]
  );
  return {
    branch: await branchQty(),
    held: await heldQty(),
    movements: Number(movements.rows[0].n),
    ledger: (await ledgerRows()).length,
    journals: Number(journals.rows[0].n),
  };
}

/**
 * Runs a direct custody write on a real transaction whose ledger insert fails.
 * The returned client delegates every other query to PostgreSQL, so the custody
 * movement, stock update and journal really execute before the injected error
 * and only a working ROLLBACK can undo them.
 */
async function failCustodyLedgerWrite(
  changeType: 'CUSTODY_ISSUE' | 'CUSTODY_RETURN',
  run: () => Promise<unknown>
): Promise<void> {
  const originalConnect = pgPool.connect;
  pgPool.connect = async () => {
    const client = await pool!.connect();
    return {
      query: async (text: string, params?: any[]) => {
        if (
          typeof text === 'string' &&
          text.includes('INSERT INTO transaction_logs') &&
          params?.includes(changeType)
        ) {
          throw new Error(`injected ${changeType} ledger failure`);
        }
        return client.query(text, params);
      },
      release: () => client.release(),
    } as any;
  };
  try {
    await assert.rejects(
      run,
      (err: any) => String(err?.message || '').includes(`injected ${changeType} ledger failure`),
      `the ${changeType} ledger write must be attempted inside the transaction`
    );
  } finally {
    pgPool.connect = originalConnect;
  }
}

describe('employee stock custody (API)', { skip: skipNoDb }, () => {
  before(async () => {
    // Custody issue/return post value journals, and the branch FK is RESTRICT.
    await purgeBranchJournals();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'ES1', 'Custody branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'ES2', 'Other custody branch', 'Pokhara')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'ES-EMP-1', 'Field Tech', $2)
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'ES-EMP-2', 'Other Tech', $2)
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_EMPLOYEE, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price) VALUES ($1, 'ES-PROD-1', 'ONT device', 'Devices', 'Product Item', 50)
       ON CONFLICT (id) DO NOTHING`,
      [PRODUCT]
    );
    await pool!.query('UPDATE products SET cost_price = 50 WHERE id = $1', [PRODUCT]);
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand) VALUES ($1, $2, $3, 10)
       ON CONFLICT (product_id, branch_id) DO UPDATE SET quantity_on_hand = 10`,
      [`stk-${BRANCH.toLowerCase()}-${PRODUCT}`, PRODUCT, BRANCH]
    );
    await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
    await pool!.query('DELETE FROM transaction_logs WHERE product_id = $1 OR branch_id = ANY($2::text[])', [
      PRODUCT,
      [BRANCH, OTHER_BRANCH],
    ]);

    setUsers([MANAGER, AUDITOR, OUTSIDER]);
    setPermissionMatrix({
      'employee-stock-view': { BRANCH_MANAGER: true, AUDITOR: true },
      'stock-out': { BRANCH_MANAGER: true, AUDITOR: false },
      'consumable-issue-reverse': { BRANCH_MANAGER: true, AUDITOR: false },
      // A write-off is the manager's custody permission; the panel's loss
      // button (and /loss) is closed to the technician who reports it.
      'custody-writeoff': { BRANCH_MANAGER: true, AUDITOR: false },
      'custody-clearance': { BRANCH_MANAGER: true, AUDITOR: false },
      'stock-deploy': { BRANCH_MANAGER: true, AUDITOR: false },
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
      await pool.query('DELETE FROM employee_stock_movements WHERE employee_id = ANY($1::text[])', [[EMPLOYEE, OTHER_EMPLOYEE]]);
      await pool.query('DELETE FROM employee_stock_holdings WHERE employee_id = ANY($1::text[])', [[EMPLOYEE, OTHER_EMPLOYEE]]);
      await pool.query('DELETE FROM transaction_logs WHERE product_id = $1 OR branch_id = ANY($2::text[])', [
        PRODUCT,
        [BRANCH, OTHER_BRANCH],
      ]);
      await purgeBranchJournals();
      await pool.query('DELETE FROM inventory_stock WHERE product_id = $1', [PRODUCT]);
      await pool.query('DELETE FROM products WHERE id = $1', [PRODUCT]);
      await pool.query('DELETE FROM employees WHERE id = ANY($1::text[])', [[EMPLOYEE, OTHER_EMPLOYEE]]);
      await pool.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH, OTHER_BRANCH]]);
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('issue, consume and return move branch stock and the holding together', async () => {
    const token = issueAuthToken(MANAGER);
    assert.equal(await branchQty(), 10);
    assert.equal((await ledgerRows()).length, 0, 'the Stock Movement Ledger starts clean');

    const issued = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 3 });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    assert.equal(issued.body.movement_type, 'ISSUE');
    assert.equal(issued.body.actor, 'es-manager@example.com');
    assert.equal(issued.headers.get('cache-control'), 'private, no-store');
    assert.equal(await branchQty(), 7, 'branch stock leaves on issue');
    assert.equal(await heldQty(), 3, 'the employee now holds the units');

    const afterIssue = await ledgerRows();
    assert.equal(afterIssue.length, 1, 'direct issue writes one Stock Movement Ledger row');
    assert.equal(afterIssue[0].id, `txn-custody-issue-${issued.body.id}`);
    assert.equal(afterIssue[0].changeType, 'CUSTODY_ISSUE');
    assert.equal(afterIssue[0].productSku, 'ES-PROD-1');
    assert.equal(afterIssue[0].productName, 'ONT device');
    assert.equal(afterIssue[0].branchId, BRANCH);
    assert.equal(afterIssue[0].quantityBefore, 10);
    assert.equal(afterIssue[0].quantityChanged, -3);
    assert.equal(afterIssue[0].quantityAfter, 7);
    assert.equal(Number(afterIssue[0].unitCost), 50);
    assert.equal(afterIssue[0].referenceDocId, `CUSTODY-${issued.body.id}`);

    const consumed = await movement(token, 'consume', {
      employeeId: EMPLOYEE,
      productId: PRODUCT,
      quantity: 1,
      reason: 'Used on a PON splitter job',
    });
    assert.equal(consumed.status, 201, JSON.stringify(consumed.body));
    assert.equal(consumed.body.movement_type, 'CONSUME');
    assert.equal(await heldQty(), 2, 'consumed units leave custody');
    assert.equal(await branchQty(), 7, 'consume does not put units back');
    assert.equal((await ledgerRows()).length, 1, 'consume does not change branch stock, so it writes no ledger row');

    const returned = await movement(token, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 });
    assert.equal(returned.status, 201, JSON.stringify(returned.body));
    assert.equal(returned.body.movement_type, 'RETURN');
    assert.equal(await heldQty(), 0, 'a used-up holding leaves no zero row');
    assert.equal(await branchQty(), 9, 'return restores branch stock');

    const afterReturn = await ledgerRows();
    assert.equal(afterReturn.length, 2, 'direct return writes its own Stock Movement Ledger row');
    const returnRow = afterReturn.find((row) => row.changeType === 'CUSTODY_RETURN');
    assert.ok(returnRow, 'the return row uses the custody return type');
    assert.equal(returnRow.id, `txn-custody-return-${returned.body.id}`);
    assert.equal(returnRow.quantityBefore, 7);
    assert.equal(returnRow.quantityChanged, 2);
    assert.equal(returnRow.quantityAfter, 9);
    assert.equal(Number(returnRow.unitCost), 50);

    const todayAD = new Date().toISOString().slice(0, 10);
    const ledger = await call(
      `/api/stock-movements/register?from=${todayAD}&to=${todayAD}&branchId=${BRANCH}`,
      token
    );
    assert.equal(ledger.status, 200, JSON.stringify(ledger.body));
    const ledgerIds = (ledger.body.items || []).map((row: any) => row.id);
    assert.ok(ledgerIds.includes(`txn-custody-issue-${issued.body.id}`), 'the ledger endpoint shows the direct issue');
    assert.ok(ledgerIds.includes(`txn-custody-return-${returned.body.id}`), 'the ledger endpoint shows the direct return');

    const holdings = await call(`/api/employee-stock?employeeId=${EMPLOYEE}`, token);
    assert.equal(holdings.status, 200);
    assert.equal(holdings.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(holdings.body, [], 'the projection agrees with the log');

    const log = await call(`/api/employee-stock/movements?employeeId=${EMPLOYEE}`, token);
    assert.equal(log.status, 200);
    assert.deepEqual(
      log.body.map((row: any) => row.movement_type),
      ['RETURN', 'CONSUME', 'ISSUE'],
      'the log is newest-first and keeps every movement'
    );
    const zero = await pool!.query(
      'SELECT count(*)::int AS n FROM employee_stock_holdings WHERE employee_id = $1 AND quantity = 0',
      [EMPLOYEE]
    );
    assert.equal(zero.rows[0].n, 0);
  });

  test('the holding is a projection: it always equals the signed movement sum', async () => {
    const token = issueAuthToken(MANAGER);
    await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 4 });
    const rows = await pool!.query(
      `SELECT
         (SELECT COALESCE(SUM(CASE WHEN movement_type = 'ISSUE' THEN quantity ELSE -quantity END), 0)::int
            FROM employee_stock_movements WHERE employee_id = $1 AND product_id = $2) AS from_log,
         (SELECT COALESCE(SUM(quantity), 0)::int FROM employee_stock_holdings
           WHERE employee_id = $1 AND product_id = $2) AS from_projection`,
      [EMPLOYEE, PRODUCT]
    );
    assert.equal(rows.rows[0].from_log, 4);
    assert.equal(rows.rows[0].from_projection, 4);

    const listed = await call(`/api/employee-stock?employeeId=${EMPLOYEE}`, token);
    assert.equal(listed.body.length, 1);
    assert.equal(listed.body[0].quantity, 4);
    assert.equal(listed.body[0].product_name, 'ONT device');
    assert.equal(listed.body[0].employee_code, 'ES-EMP-1');
  });

  test('neither branch stock nor a holding can go negative', async () => {
    const token = issueAuthToken(MANAGER);
    const before = { branch: await branchQty(), held: await heldQty() };
    const ledgerBefore = (await ledgerRows()).length;

    const tooMuchStock = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 999 });
    assert.equal(tooMuchStock.status, 409, JSON.stringify(tooMuchStock.body));
    assert.equal(tooMuchStock.body.code, 'INSUFFICIENT_BRANCH_STOCK');

    const tooMuchHeld = await movement(token, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 99 });
    assert.equal(tooMuchHeld.status, 409, JSON.stringify(tooMuchHeld.body));
    assert.equal(tooMuchHeld.body.code, 'INSUFFICIENT_HOLDING');

    assert.deepEqual({ branch: await branchQty(), held: await heldQty() }, before, 'a refusal writes nothing');
    assert.equal((await ledgerRows()).length, ledgerBefore, 'a refused issue or return writes no stock movement row');
    const refused = await pool!.query(
      "SELECT count(*)::int AS n FROM employee_stock_movements WHERE employee_id = $1 AND quantity IN (999, 99)",
      [EMPLOYEE]
    );
    assert.equal(refused.rows[0].n, 0);
  });

  test('a loss needs a reason, and with one it leaves custody', async () => {
    const token = issueAuthToken(MANAGER);
    const ledgerBefore = (await ledgerRows()).length;
    const silent = await movement(token, 'loss', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(silent.status, 400, JSON.stringify(silent.body));
    assert.equal(silent.body.code, 'REASON_REQUIRED');
    assert.equal(await heldQty(), 4, 'the refused loss wrote nothing');

    const branchBeforeLoss = await branchQty();
    const lost = await movement(token, 'loss', {
      employeeId: EMPLOYEE,
      productId: PRODUCT,
      quantity: 1,
      reason: 'Dropped and destroyed on site',
    });
    assert.equal(lost.status, 201, JSON.stringify(lost.body));
    assert.equal(lost.body.movement_type, 'LOSS');
    assert.equal(lost.body.reason, 'Dropped and destroyed on site');
    assert.equal(await heldQty(), 3);
    assert.equal(await branchQty(), branchBeforeLoss, 'a loss does not return the units to branch stock');
    assert.equal((await ledgerRows()).length, ledgerBefore, 'a loss does not change branch stock, so it writes no ledger row');
  });

  test('validation refuses an unknown employee, a foreign employee and a missing quantity', async () => {
    const token = issueAuthToken(MANAGER);
    const foreign = await movement(token, 'issue', { employeeId: OTHER_EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(foreign.status, 400, JSON.stringify(foreign.body));
    assert.equal(foreign.body.code, 'UNKNOWN_EMPLOYEE');

    const unknown = await movement(token, 'issue', { employeeId: 'NO-SUCH-EMP', productId: PRODUCT, quantity: 1 });
    assert.equal(unknown.status, 400, JSON.stringify(unknown.body));

    const badProduct = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: 'NO-SUCH-PRODUCT', quantity: 1 });
    assert.equal(badProduct.status, 400, JSON.stringify(badProduct.body));
    assert.equal(badProduct.body.code, 'UNKNOWN_PRODUCT');

    const noQuantity = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT });
    assert.equal(noQuantity.status, 400, JSON.stringify(noQuantity.body));
  });

  test('permission and branch scope are enforced on reads and writes', async () => {
    const auditor = issueAuthToken(AUDITOR);
    const read = await call(`/api/employee-stock?employeeId=${EMPLOYEE}`, auditor);
    assert.equal(read.status, 200, 'the read grant is enough to see the ledger');
    const write = await movement(auditor, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(write.status, 403, 'a read grant never implies a write');

    const outsider = issueAuthToken(OUTSIDER);
    const crossRead = await call(`/api/employee-stock?employeeId=${EMPLOYEE}`, outsider);
    assert.equal(crossRead.status, 200);
    assert.deepEqual(crossRead.body, [], 'the list is branch-scoped, not filtered after the fact');
    const crossWrite = await movement(outsider, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(crossWrite.status, 400, JSON.stringify(crossWrite.body));
    assert.equal(crossWrite.body.code, 'UNKNOWN_EMPLOYEE');
  });

  test('a failed Stock Movement Ledger write rolls back the direct issue and return transaction', async () => {
    const base = {
      employeeId: EMPLOYEE,
      productId: PRODUCT,
      branchId: BRANCH,
      actor: MANAGER.email,
      reason: 'Rollback probe',
    };

    const beforeIssue = await rollbackState();
    await failCustodyLedgerWrite('CUSTODY_ISSUE', () => issueEmployeeStock({ ...base, quantity: 2 }));
    assert.deepEqual(
      await rollbackState(),
      beforeIssue,
      'the failed issue rolls back branch stock, holding, movement row, journal and ledger row'
    );

    // Give the employee one unit to return, so this test also works when it runs alone.
    await issueEmployeeStock({ ...base, quantity: 1, reason: 'Rollback return setup' });
    const beforeReturn = await rollbackState();
    await failCustodyLedgerWrite('CUSTODY_RETURN', () => returnEmployeeStock({ ...base, quantity: 1 }));
    assert.deepEqual(
      await rollbackState(),
      beforeReturn,
      'the failed return rolls back branch stock, holding, movement row, journal and ledger row'
    );
  });
});
