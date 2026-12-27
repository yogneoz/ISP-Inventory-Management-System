/**
 * Custody value — the journals behind the custody ledger.
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. an issue posts exactly one `CUSTODY_ISSUE` journal (Dr stock expense /
 *      Cr inventory) at the branch's weighted average;
 *   2. a partial return reverses only the units that came back, at the same
 *      cost the issue used, and two partial returns together reverse the issue
 *      exactly once — never more, never less;
 *   3. a consume records its cost but posts nothing (the value was expensed at
 *      issue), and a loss reclassifies `Dr stock loss / Cr stock expense`
 *      instead of expensing the same units a second time;
 *   4. no movement ever owns more than one journal: the source id is the
 *      movement, and the registry makes the posting idempotent.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setUsers } from '../server/src/state/runtimeState';

dotenv.config();

const BRANCH = 'CV-TEST-BR';
const EMPLOYEE = 'CV-TEST-EMP';
const PRODUCT = 'CV-TEST-PROD';
const UNIT_COST = 50;
const START_QTY = 20;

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (custody postings)';

const MANAGER = {
  id: 'cv-manager', email: 'cv-manager@example.com', name: 'Custody Manager',
  role: 'BRANCH_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;

let server: http.Server | null = null;
let port = 0;
/** Set when this test had to create the write-off default in the chart. */
let createdLossAccount: string | null = null;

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

async function stockQty(): Promise<number> {
  const { rows } = await pool!.query(
    'SELECT quantity_on_hand FROM inventory_stock WHERE product_id = $1 AND branch_id = $2',
    [PRODUCT, BRANCH]
  );
  return Number(rows[0]?.quantity_on_hand ?? 0);
}

async function journals(sourceType: string) {
  // Journal ids are `glj-<uuid>`, so ORDER BY id is a random order: the
  // assertions below talk about "the first return" and "the second return" by
  // position. Order by the movement the journal was posted from (its id is the
  // serial), which is creation order by construction.
  const { rows } = await pool!.query(
    `SELECT id, source_id, status FROM gl_journals
      WHERE source_type = $1 AND branch_id = $2
      ORDER BY NULLIF(split_part(source_id, ':', 2), '')::bigint NULLS LAST,
               created_at, id`,
    [sourceType, BRANCH]
  );
  return rows;
}

async function lines(journalId: string) {
  const { rows } = await pool!.query(
    `SELECT a.posting_role AS role, l.debit, l.credit
       FROM gl_journal_lines l
       JOIN gl_accounts a ON a.id = l.account_id
      WHERE l.journal_id = $1
      ORDER BY l.line_no`,
    [journalId]
  );
  return rows.map((row: any) => ({
    role: String(row.role),
    debit: Number(row.debit),
    credit: Number(row.credit),
  }));
}

function side(rows: { role: string; debit: number; credit: number }[], role: string) {
  const line = rows.find((row) => row.role === role);
  return { debit: line?.debit ?? 0, credit: line?.credit ?? 0 };
}

describe('custody value journals (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'CV1', 'Custody value branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1, 'CV-EMP-1', 'Custody Tech', $2)
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'CV-PROD-1', 'Custody router', 'Devices', 'Product Item', $2)
       ON CONFLICT (id) DO UPDATE SET cost_price = $2`,
      [PRODUCT, UNIT_COST]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (product_id, branch_id) DO UPDATE SET quantity_on_hand = $4, average_cost = $5`,
      [`stk-${BRANCH.toLowerCase()}-${PRODUCT}`, PRODUCT, BRANCH, START_QTY, UNIT_COST]
    );
    await replayOnContention('Custody posting fixture cleanup', async () => {
      await pool!.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
      await pool!.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
      await pool!.query(
        `DELETE FROM gl_journal_lines WHERE journal_id IN (SELECT id FROM gl_journals WHERE branch_id = $1)`,
        [BRANCH]
      );
      await pool!.query('DELETE FROM gl_journals WHERE branch_id = $1', [BRANCH]);
    });

    // A fresh install seeds 7060 with the STOCK_LOSS role; a database that
    // predates it needs one account mapped before a write-off can post. Create
    // it only when it is missing, and remove it again afterwards.
    const existing = await pool!.query("SELECT id FROM gl_accounts WHERE posting_role = 'STOCK_LOSS' LIMIT 1");
    if (existing.rows.length === 0) {
      createdLossAccount = 'cv-test-stock-loss';
      await pool!.query(
        `INSERT INTO gl_accounts (id, code, name, group_id, description, statutory_reference,
                                  is_control, subledger_type, posting_role, normal_balance, account_kind)
         VALUES ($1, '7060', 'Stock Loss (custody test)', 'glg-7000', 'Custody write-offs.', 'NAS 2',
                 FALSE, 'NONE', 'STOCK_LOSS', 'D', 'OTHER')`,
        [createdLossAccount]
      );
    }

    setUsers([MANAGER]);
    setPermissionMatrix({
      'employee-stock-view': { BRANCH_MANAGER: true },
      'stock-deploy': { BRANCH_MANAGER: true },
      'stock-out': { BRANCH_MANAGER: true },
      'consumable-issue-reverse': { BRANCH_MANAGER: true },
      'custody-writeoff': { BRANCH_MANAGER: true },
      'custody-clearance': { BRANCH_MANAGER: true },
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
      const client = await pool.connect();
      try {
        await client.query("SELECT set_config('inventory.allow_ledger_purge', 'on', false)");
        await replayOnContention('Custody posting fixture cleanup', async () => {
          await client.query(
            `DELETE FROM gl_journal_lines WHERE journal_id IN (SELECT id FROM gl_journals WHERE branch_id = $1)`,
            [BRANCH]
          );
          await client.query('DELETE FROM gl_journals WHERE branch_id = $1', [BRANCH]);
          await client.query('DELETE FROM employee_stock_movements WHERE employee_id = $1', [EMPLOYEE]);
          await client.query('DELETE FROM employee_stock_holdings WHERE employee_id = $1', [EMPLOYEE]);
          await client.query('DELETE FROM inventory_stock WHERE product_id = $1', [PRODUCT]);
          await client.query('DELETE FROM products WHERE id = $1', [PRODUCT]);
          await client.query('DELETE FROM employees WHERE id = $1', [EMPLOYEE]);
          await client.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
          if (createdLossAccount) {
            await client.query('DELETE FROM gl_accounts WHERE id = $1', [createdLossAccount]);
          }
        });
      } finally {
        client.release();
      }
      await pool.end();
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('an issue posts one expense journal and a partial return reverses its own units', async () => {
    const token = issueAuthToken(MANAGER);
    const issued = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 4, reason: 'Van stock' });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));

    const issueJournals = await journals('CUSTODY_ISSUE');
    assert.equal(issueJournals.length, 1, 'one journal for one issue');
    assert.equal(issueJournals[0].source_id, `movement:${issued.body.id}`);
    const issueLines = await lines(issueJournals[0].id);
    assert.deepEqual(side(issueLines, 'STOCK_EXPENSE'), { debit: 200, credit: 0 }, '4 units at the branch average');
    assert.deepEqual(side(issueLines, 'INVENTORY'), { debit: 0, credit: 200 });

    const firstReturn = await movement(token, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(firstReturn.status, 201, JSON.stringify(firstReturn.body));
    const afterFirst = await journals('CUSTODY_RETURN');
    assert.equal(afterFirst.length, 1);
    const firstLines = await lines(afterFirst[0].id);
    assert.deepEqual(side(firstLines, 'INVENTORY'), { debit: 50, credit: 0 }, 'one unit back at the issue cost');
    assert.deepEqual(side(firstLines, 'STOCK_EXPENSE'), { debit: 0, credit: 50 });

    const secondReturn = await movement(token, 'return', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 3 });
    assert.equal(secondReturn.status, 201, JSON.stringify(secondReturn.body));
    const allReturns = await journals('CUSTODY_RETURN');
    assert.equal(allReturns.length, 2, 'a second partial return is its own journal');
    const secondLines = await lines(allReturns[1].id);
    assert.deepEqual(side(secondLines, 'INVENTORY'), { debit: 150, credit: 0 });

    const reversed = [...firstLines, ...secondLines].reduce((sum, line) => sum + line.debit, 0);
    assert.equal(reversed, 200, 'the two returns reverse the issue exactly once');

    const flags = await pool!.query(
      `SELECT movement_type, unit_cost, value_posted FROM employee_stock_movements
        WHERE employee_id = $1 ORDER BY id`,
      [EMPLOYEE]
    );
    assert.deepEqual(
      flags.rows.map((row: any) => [row.movement_type, Number(row.unit_cost), row.value_posted]),
      [['ISSUE', 50, true], ['RETURN', 50, true], ['RETURN', 50, true]]
    );
  });

  test('a consume records its cost without posting a second journal', async () => {
    const token = issueAuthToken(MANAGER);
    const issue = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 2 });
    assert.equal(issue.status, 201, JSON.stringify(issue.body));
    const before = (await journals('CUSTODY_RETURN')).length;

    const consumed = await movement(token, 'consume', {
      employeeId: EMPLOYEE,
      productId: PRODUCT,
      quantity: 1,
      reason: 'Installed on a customer drop',
    });
    assert.equal(consumed.status, 201, JSON.stringify(consumed.body));
    assert.equal((await journals('CUSTODY_RETURN')).length, before, 'consume posts nothing');

    const row = await pool!.query(
      `SELECT unit_cost, value_posted FROM employee_stock_movements
        WHERE employee_id = $1 AND movement_type = 'CONSUME' ORDER BY id DESC LIMIT 1`,
      [EMPLOYEE]
    );
    assert.equal(Number(row.rows[0].unit_cost), 50, 'the cost is recorded for the remaining value');
    assert.equal(row.rows[0].value_posted, false, 'the issue already holds that expense');
  });

  test('a loss reclassifies to stock loss instead of expensing the units again', async () => {
    const token = issueAuthToken(MANAGER);
    const issue = await movement(token, 'issue', { employeeId: EMPLOYEE, productId: PRODUCT, quantity: 1 });
    assert.equal(issue.status, 201, JSON.stringify(issue.body));

    const lost = await movement(token, 'loss', {
      employeeId: EMPLOYEE,
      productId: PRODUCT,
      quantity: 1,
      reason: 'Handset dropped from a pole',
    });
    assert.equal(lost.status, 201, JSON.stringify(lost.body));

    const lossJournals = await journals('CUSTODY_LOSS');
    assert.equal(lossJournals.length, 1);
    const lossLines = await lines(lossJournals[0].id);
    assert.deepEqual(side(lossLines, 'STOCK_LOSS'), { debit: 50, credit: 0 });
    assert.deepEqual(side(lossLines, 'STOCK_EXPENSE'), { debit: 0, credit: 50 }, 'the value leaves ordinary stock expense');

    const row = await pool!.query(
      `SELECT unit_cost, value_posted FROM employee_stock_movements
        WHERE employee_id = $1 AND movement_type = 'LOSS' ORDER BY id DESC LIMIT 1`,
      [EMPLOYEE]
    );
    assert.equal(Number(row.rows[0].unit_cost), 50);
    assert.equal(row.rows[0].value_posted, true);
  });

  test('no movement owns more than one journal', async () => {
    const duplicated = await pool!.query(
      `SELECT source_id, count(*)::int AS n
         FROM gl_journals
        WHERE branch_id = $1 AND source_id LIKE 'movement:%'
        GROUP BY source_id HAVING count(*) > 1`,
      [BRANCH]
    );
    assert.deepEqual(duplicated.rows, [], 'the movement is the idempotent source id');
  });
});
