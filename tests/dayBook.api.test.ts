/**
 * Day Book API — real Express app against a throwaway PostgreSQL.
 *
 * The register is a union of five document tables, so the suite pins the three
 * things a union can get wrong:
 *
 *   1. COVERAGE — a sales invoice, purchase bill, posted credit note, posted
 *      debit note and posted voucher all appear once, with their own number and
 *      total; a DRAFT return is listed with its status; a CANCELLED document is
 *      not listed at all.
 *   2. ORDER — rows are newest first across the whole union, not grouped by
 *      table.
 *   3. SCOPE — the branch filter isolates one branch, a branch-bound user
 *      cannot widen to ALL or read another branch, and gl-view gates the read.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_daybook_test';
const BR_A = 'DBBR';
const BR_B = 'DBB2';
const FROM = '2026-08-01';
const TO = '2026-08-31';

let appDbReachable = false;
if (process.env.DATABASE_URL) {
  const probe = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    appDbReachable = true;
  } catch {
    appDbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !appDbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const USERS = {
  super: { id: 'db-super', email: 'db-super@example.com', name: 'DB Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'db-accountant-a', email: 'db-accountant-a@example.com', name: 'DB Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  frontdesk: { id: 'db-frontdesk', email: 'db-frontdesk@example.com', name: 'DB Front Desk', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
} as const;

function documentLine(quantity: number, unitPrice: number) {
  return {
    productId: 'db-prod',
    productName: 'DB Item',
    sku: 'DB-1',
    unit: 'Pcs',
    quantity,
    unitPrice,
    discount: 0,
    subtotal: quantity * unitPrice,
    total: quantity * unitPrice,
  };
}

describe('day book API (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;

  async function request(pathName: string, token?: string) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  const dayBook = (query: string, token?: string) =>
    request(`/api/accounting/day-book?${query}`, token);

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Day Book Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Day Book Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO product_groups (id, code, name, behavior, sort_order, active, is_system)
       VALUES ('db-pg', 'DBPG', 'DB Group', 'STOCK_ITEM', 10, TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price)
       VALUES ('db-prod', 'DB-1', 'DB Item', 'Test', 'DB Group', 'Pcs', 100)`
    );
    await db.query(
      `INSERT INTO suppliers (id, supplier_code, name) VALUES ('db-sup', 'DB-SUP', 'DB Supplier')`
    );
    await db.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id)
       VALUES ('db-cust', 'DB-C1', 'DB Customer', '9800000000', $1)`,
      [BR_A]
    );

    const items = JSON.stringify([documentLine(1, 100)]);
    // Branch A: invoice, purchase bill, posted credit note, posted debit note,
    // a draft credit note, and a cancelled invoice that must never appear.
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs, status, grand_total, items)
       VALUES ('db-si', 'DB-SI-1', 'db-cust', 'DB Customer', $1, '2026-08-10', '2083-04-25', 'POSTED', 1000, $2::jsonb),
              ('db-si-cancel', 'DB-SI-X', 'db-cust', 'DB Customer', $1, '2026-08-11', '2083-04-26', 'CANCELLED', 9999, $2::jsonb)`,
      [BR_A, items]
    );
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, grand_total, items)
       VALUES ('db-pi', 'DB-PI-1', 'db-sup', 'DB Supplier', $1, '2026-08-12', '2083-04-27', 2000, $2::jsonb)`,
      [BR_A, items]
    );
    await db.query(
      `INSERT INTO sales_returns
         (id, return_number, customer_id, customer_name, branch_id, return_date_ad, return_date_bs, status, grand_total, items)
       VALUES ('db-sr', 'DB-SR-1', 'db-cust', 'DB Customer', $1, '2026-08-15', '2083-04-30', 'POSTED', 300, $2::jsonb),
              ('db-sr-draft', 'DB-SR-D', 'db-cust', 'DB Customer', $1, '2026-08-16', '2083-04-31', 'DRAFT', 150, $2::jsonb)`,
      [BR_A, items]
    );
    await db.query(
      `INSERT INTO purchase_returns
         (id, return_number, supplier_id, supplier_name, branch_id, return_date_ad, return_date_bs, status, grand_total, items)
       VALUES ('db-pr', 'DB-PR-1', 'db-sup', 'DB Supplier', $1, '2026-08-17', '2083-05-01', 'POSTED', 400, $2::jsonb)`,
      [BR_A, items]
    );

    // A posted voucher needs a fiscal year, a period, an account pair and legs.
    await db.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ('db-fy', 'DBFY', '2026-07-17', '2027-07-16', '2083-04-01', '2084-03-31', TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
       VALUES ('db-period', 'db-fy', 'DB-P', '2026-07-17', '2083-04-01', '2027-07-16', '2084-03-31', 'OPEN')`
    );
    await db.query(
      `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
       VALUES ('db-grp-asset', 'DBGA', 'DB Current Assets', 'ASSET', 'CURRENT_ASSET', 'DEBIT'),
              ('db-grp-rev', 'DBGR', 'DB Revenue', 'INCOME', 'REVENUE', 'CREDIT')`
    );
    await db.query(
      `INSERT INTO gl_accounts (id, code, name, group_id)
       VALUES ('db-acc-cash', 'DB-1000', 'DB Cash', 'db-grp-asset'),
              ('db-acc-rev', 'DB-4000', 'DB Revenue', 'db-grp-rev')`
    );
    await db.query(
      `INSERT INTO gl_journals
         (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id, voucher_type, status, memo)
       VALUES ('db-j', 'DB-JV-1', '2026-08-20', '2083-05-04', 'db-fy', 'db-period', $1, 'CASH_RECEIPT', 'POSTED', 'DB memo')`,
      [BR_A]
    );
    await db.query(
      `INSERT INTO gl_journal_lines
         (id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit)
       VALUES ('db-jl-1', 'db-j', '2026-08-20', '2083-05-04', 1, 'db-acc-cash', $1, 500, 0),
              ('db-jl-2', 'db-j', '2026-08-20', '2083-05-04', 2, 'db-acc-rev', $1, 0, 500)`,
      [BR_A]
    );

    // Branch B: one invoice, used by the scope tests.
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs, status, grand_total, items)
       VALUES ('db-si-b', 'DB-SI-B', 'db-cust', 'DB Customer', $1, '2026-08-25', '2083-05-09', 'POSTED', 7000, $2::jsonb)`,
      [BR_B, items]
    );
  }

  before(async () => {
    const base = process.env.DATABASE_URL;
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);
    process.env.DATABASE_URL = throwaway.url;
    const { createApp, registerAllRoutes } = await import('../server/src/app');
    const { realPoolInstance, ensurePostgresConnection } = await import('../server/db');
    realPoolInstance?.on?.('error', () => undefined);
    assert.equal(await ensurePostgresConnection(), true, 'the throwaway database must be reachable');

    const { issueAuthToken } = await import('../server/src/middleware/auth');
    const { setPermissionMatrix } = await import('../server/src/state/runtimeState');
    const { DEFAULT_PERMISSIONS_MATRIX } = await import('../client/src/utils/permissionMatrixData');

    await insertFixtures();

    tokens = Object.fromEntries(
      Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
    ) as Record<keyof typeof USERS, string>;
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    closeServer = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });
  });

  after(async () => {
    if (closeServer) await closeServer();
    try {
      const db = await import('../server/db');
      if (db.realPoolInstance) await db.realPoolInstance.end();
    } catch {
      /* best effort */
    }
    if (throwaway) {
      await throwaway.pool.end().catch(() => undefined);
      await dropThrowawayDatabase(throwaway.adminPool, TEST_DB);
    }
  });

  test('lists every non-cancelled document once, newest first', async () => {
    const res = await dayBook(`from=${FROM}&to=${TO}`, tokens.super);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const body = res.json;

    assert.equal(body.from, FROM);
    assert.equal(body.to, TO);
    assert.equal(body.branchId, null);
    assert.equal(body.kind, null);

    const numbers = body.rows.map((row: any) => row.documentNo);
    // Cancelled DB-SI-X never appears.
    assert.ok(!numbers.includes('DB-SI-X'), 'a cancelled invoice must not reach the day book');
    assert.deepEqual(
      [...numbers].sort(),
      ['DB-JV-1', 'DB-PI-1', 'DB-PR-1', 'DB-SI-1', 'DB-SI-B', 'DB-SR-1', 'DB-SR-D']
    );
    // Newest first across the whole union.
    assert.deepEqual(
      numbers,
      ['DB-SI-B', 'DB-JV-1', 'DB-PR-1', 'DB-SR-D', 'DB-SR-1', 'DB-PI-1', 'DB-SI-1']
    );

    const byNumber = Object.fromEntries(body.rows.map((row: any) => [row.documentNo, row]));
    assert.equal(byNumber['DB-SI-1'].kind, 'SALES_INVOICE');
    assert.equal(byNumber['DB-SI-1'].party, 'DB Customer');
    assert.equal(byNumber['DB-SI-1'].amount, 1000);
    assert.equal(byNumber['DB-SI-1'].status, 'POSTED');
    assert.equal(byNumber['DB-PR-1'].kind, 'PURCHASE_RETURN');
    assert.equal(byNumber['DB-PR-1'].amount, 400);
    assert.equal(byNumber['DB-JV-1'].kind, 'JOURNAL');
    assert.equal(byNumber['DB-JV-1'].amount, 500, 'a voucher is its debit total, not a doubled sum');

    // Each document carries the ledger lines it posted, with account names.
    assert.deepEqual(
      byNumber['DB-JV-1'].lines.map((line: any) => [line.accountName, line.debit, line.credit]),
      [
        ['DB Cash', 500, 0],
        ['DB Revenue', 0, 500],
      ]
    );
    assert.equal(byNumber['DB-SI-1'].lines.length, 0, 'an unposted invoice has no ledger lines');
    assert.equal(byNumber['DB-SR-D'].status, 'DRAFT', 'a draft return is visible with its status');

    assert.equal(body.totals.documents, 7);
    assert.equal(body.totals.amount, 1000 + 7000 + 2000 + 300 + 150 + 400 + 500);
    assert.deepEqual(body.totals.byKind, {
      SALES_INVOICE: 2,
      SALES_RETURN: 2,
      PURCHASE_INVOICE: 1,
      PURCHASE_RETURN: 1,
      JOURNAL: 1,
    });
  });

  test('filters by document kind and by branch', async () => {
    const onlyReturns = await dayBook(`from=${FROM}&to=${TO}&kind=SALES_RETURN`, tokens.super);
    assert.equal(onlyReturns.status, 200, JSON.stringify(onlyReturns.json));
    assert.deepEqual(
      onlyReturns.json.rows.map((row: any) => row.kind),
      ['SALES_RETURN', 'SALES_RETURN']
    );

    const branchB = await dayBook(`from=${FROM}&to=${TO}&branchId=${BR_B}`, tokens.super);
    assert.equal(branchB.status, 200, JSON.stringify(branchB.json));
    assert.deepEqual(branchB.json.rows.map((row: any) => row.documentNo), ['DB-SI-B']);
    assert.equal(branchB.json.totals.amount, 7000);

    const noDocs = await dayBook('from=2026-09-01&to=2026-09-30', tokens.super);
    assert.equal(noDocs.status, 200, JSON.stringify(noDocs.json));
    assert.deepEqual(noDocs.json.rows, []);
    assert.equal(noDocs.json.totals.documents, 0);
  });

  test('rejects a missing, malformed or inverted range and an unknown kind', async () => {
    const missingTo = await dayBook(`from=${FROM}`, tokens.super);
    assert.equal(missingTo.status, 400);
    const badDate = await dayBook('from=2026-13-01&to=2026-12-31', tokens.super);
    assert.equal(badDate.status, 400);
    const inverted = await dayBook('from=2026-09-01&to=2026-08-01', tokens.super);
    assert.equal(inverted.status, 400);
    const badKind = await dayBook(`from=${FROM}&to=${TO}&kind=RECEIPT`, tokens.super);
    assert.equal(badKind.status, 400);
  });

  test('a branch-bound user cannot widen or read another branch', async () => {
    const all = await dayBook(`from=${FROM}&to=${TO}&branchId=ALL`, tokens.accountantA);
    assert.equal(all.status, 403, JSON.stringify(all.json));

    const other = await dayBook(`from=${FROM}&to=${TO}&branchId=${BR_B}`, tokens.accountantA);
    assert.equal(other.status, 403, JSON.stringify(other.json));

    const own = await dayBook(`from=${FROM}&to=${TO}`, tokens.accountantA);
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.equal(own.json.branchId, BR_A);
    assert.ok(own.json.rows.every((row: any) => row.branchId === BR_A));
  });

  test('gl-view gates the read and a signed-out request is refused', async () => {
    const frontdesk = await dayBook(`from=${FROM}&to=${TO}`, tokens.frontdesk);
    assert.equal(frontdesk.status, 403, JSON.stringify(frontdesk.json));
    const anonymous = await dayBook(`from=${FROM}&to=${TO}`);
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.json));
  });
});
