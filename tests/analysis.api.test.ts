/**
 * Item-level analysis API — real Express app against a throwaway PostgreSQL.
 *
 * The three registers (`/analysis/sales`, `/analysis/purchase`,
 * `/analysis/products`) are the only figures in the product that aggregate
 * invoice LINES rather than documents, so this suite pins the arithmetic the
 * screens show, on a fixture whose every number can be checked by hand:
 *
 *   1. ROLLUPS — a group row is exactly the sum of its product children
 *      (`includeProducts=1`), the grand total is exactly the sum of the group
 *      rows, and net = gross − returns at every level.
 *   2. POSTING — a CANCELLED sales invoice and DRAFT/CANCELLED returns
 *      contribute nothing; a purchase invoice (which has no status column)
 *      always counts; the valued figure is the line's PRE-TAX subtotal, not
 *      the tax-inclusive document total.
 *   3. PRODUCTS — sold vs purchased movement on one row, the weighted average
 *      purchase cost (with the `products.cost_price` fallback when nothing was
 *      bought in the window), gross margin and margin %.
 *   4. VALIDATION / SCOPE — unsupported groupings and a missing end date are
 *      400s; a branch-bound user can neither widen to ALL nor read another
 *      branch; the branch filter isolates totals; gl-view gates all three.
 *
 * A throwaway database is deliberate: the fixture spans two branches and a
 * cancelled document, which must never leak into another suite's company-wide
 * statements. See tests/fixtures/throwawayDatabase.ts.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_analysis_test';
const BR_A = 'ANBR';
const BR_B = 'ANB2';
const FROM = '2026-08-01';
const TO = '2026-08-31';

const ROUTER = 'an-prod-router';
const CPE = 'an-prod-cpe';
const CABLE = 'an-prod-cable';
const CUST_A = 'an-cust-1';
const CUST_B = 'an-cust-2';
const SUP_A = 'an-sup-1';
const SUP_B = 'an-sup-2';

// Cheap reachability probe so a database-less environment skips instead of
// failing on CREATE DATABASE. The throwaway itself is created in before().
let appDbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({ connectionString: testDatabaseConnectionString() ?? undefined, connectionTimeoutMillis: 2000 });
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
  super: { id: 'an-super', email: 'an-super@example.com', name: 'AN Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountantA: { id: 'an-accountant-a', email: 'an-accountant-a@example.com', name: 'AN Accountant A', role: 'ACCOUNTANT', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  frontdesk: { id: 'an-frontdesk', email: 'an-frontdesk@example.com', name: 'AN Front Desk', role: 'FRONT_DESK', branchId: BR_A, allowedBranchIds: [BR_A], canSwitchUser: false },
  empty: { id: 'an-empty', email: 'an-empty@example.com', name: 'AN Empty', role: 'ACCOUNTANT', branchId: '', allowedBranchIds: [], canSwitchUser: false },
} as const;

type ProductKey = 'router' | 'cpe' | 'cable';

const PRODUCTS: Record<ProductKey, { id: string; name: string; sku: string; unit: string }> = {
  router: { id: ROUTER, name: 'AN Router X', sku: 'AN-RX', unit: 'Pcs' },
  cpe: { id: CPE, name: 'AN CPE Y', sku: 'AN-CY', unit: 'Pcs' },
  cable: { id: CABLE, name: 'AN Cable Z', sku: 'AN-CZ', unit: 'Mtr' },
};

interface LineOptions {
  discount?: number;
  /** `null` omits the key so the SQL's qty × price − discount fallback is used. */
  subtotal?: number | null;
  total?: number;
}

function line(key: ProductKey, quantity: number, unitPrice: number, opts: LineOptions = {}) {
  const product = PRODUCTS[key];
  const discount = opts.discount ?? 0;
  const derived = quantity * unitPrice - discount;
  const subtotal = opts.subtotal === null ? undefined : opts.subtotal ?? derived;
  return {
    productId: product.id,
    productName: product.name,
    sku: product.sku,
    unit: product.unit,
    quantity,
    unitPrice,
    discount,
    ...(subtotal === undefined ? {} : { subtotal }),
    total: opts.total ?? subtotal ?? derived,
  };
}

describe('item-level analysis API (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let tokens = {} as Record<keyof typeof USERS, string>;

  async function request(method: 'GET' | 'POST', pathName: string, token?: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  const get = (pathName: string, token?: string) => request('GET', pathName, token);

  const analysis = (register: 'sales' | 'purchase' | 'products', query: string, token?: string) =>
    get(`/api/accounting/analysis/${register}?${query}`, token);

  const rowByKey = (rows: any[], key: string) => {
    const row = rows.find((entry) => entry.key === key);
    assert.ok(row, `expected a row keyed ${key} in ${JSON.stringify(rows.map((r: any) => r.key))}`);
    return row;
  };

  const productByKey = (rows: any[], key: string) => {
    const row = rows.find((entry) => entry.productId === key);
    assert.ok(row, `expected a product row for ${key} in ${JSON.stringify(rows.map((r: any) => r.productId))}`);
    return row;
  };

  async function insertFixtures() {
    const db = throwaway!.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Analysis Branch A', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Analysis Branch B', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO product_groups (id, code, name, behavior, sort_order, active, is_system)
       VALUES ('an-pg-router', 'ANGRP1', 'AN Router', 'STOCK_ITEM', 10, TRUE, FALSE),
              ('an-pg-cpe', 'ANGRP2', 'AN CPE', 'STOCK_ITEM', 20, TRUE, FALSE)`
    );
    await db.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price)
       VALUES ($1, 'AN-RX', 'AN Router X', 'Network', 'AN Router', 'Pcs', 500),
              ($2, 'AN-CY', 'AN CPE Y', 'Network', 'AN CPE', 'Pcs', 1000),
              ($3, 'AN-CZ', 'AN Cable Z', 'Cabling', 'AN CPE', 'Mtr', 100)`,
      [ROUTER, CPE, CABLE]
    );
    await db.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id)
       VALUES ($1, 'AN-C1', 'AN Customer One', '9800000001', $3),
              ($2, 'AN-C2', 'AN Customer Two', '9800000002', $4)`,
      [CUST_A, CUST_B, BR_A, BR_B]
    );
    await db.query(
      `INSERT INTO suppliers (id, supplier_code, name)
       VALUES ($1, 'AN-SUP-1', 'AN Supplier One'), ($2, 'AN-SUP-2', 'AN Supplier Two')`,
      [SUP_A, SUP_B]
    );
    await db.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand)
       VALUES ('an-stock-1', $1, $3, 19),
              ('an-stock-2', $1, $4, 4),
              ('an-stock-3', $2, $3, 5),
              ('an-stock-4', $5, $3, 3)`,
      [ROUTER, CPE, BR_A, BR_B, CABLE]
    );

    // Sales, period under test. The router line carries a tax-inclusive total
    // of 11,300 against a 10,000 pre-tax subtotal; the cable line omits
    // `subtotal` entirely so value must come from qty × price − discount.
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs, status, taxable_amount, vat_amount, grand_total, items)
       VALUES ('an-si-1', 'AN-SI-1', $1, 'AN Customer One', $2, '2026-08-10', '2083-04-25', 'POSTED', 20000, 2600, 23600, $3::jsonb)`,
      [CUST_A, BR_A, JSON.stringify([
        line('router', 10, 1000, { subtotal: 10000, total: 11300 }),
        line('cpe', 5, 2000, { subtotal: 10000, total: 11300 }),
        line('cable', 5, 200, { subtotal: null, total: 1130 }),
      ])]
    );
    // A CANCELLED invoice must not be revenue, and a September sale must not
    // appear in the August window.
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs, status, grand_total, items)
       VALUES ('an-si-cancel', 'AN-SI-CANCEL', $1, 'AN Customer One', $2, '2026-08-12', '2083-04-27', 'CANCELLED', 7910, $3::jsonb)`,
      [CUST_A, BR_A, JSON.stringify([line('router', 7, 1000, { total: 7910 })])]
    );
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs, status, grand_total, items)
       VALUES ('an-si-later', 'AN-SI-LATER', $1, 'AN Customer One', $2, '2026-09-02', '2083-05-17', 'POSTED', 56500, $3::jsonb)`,
      [CUST_A, BR_A, JSON.stringify([line('router', 50, 1000, { total: 56500 })])]
    );
    await db.query(
      `INSERT INTO sales_invoices
         (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs, status, grand_total, items)
       VALUES ('an-si-2', 'AN-SI-2', $1, 'AN Customer Two', $2, '2026-08-15', '2083-04-30', 'POSTED', 4520, $3::jsonb)`,
      [CUST_B, BR_B, JSON.stringify([line('router', 4, 1000, { total: 4520 })])]
    );

    // Sales returns: one POSTED (2 routers), one DRAFT and one CANCELLED that
    // must both be ignored.
    const insertSalesReturn = (id: string, number: string, date: string, status: string, items: unknown[]) =>
      db.query(
        `INSERT INTO sales_returns
           (id, return_number, customer_id, customer_name, branch_id, return_date_ad, return_date_bs, status, grand_total, items)
         VALUES ($1, $2, $3, 'AN Customer One', $4, $5, '2083-05-02', $6, 0, $7::jsonb)`,
        [id, number, CUST_A, BR_A, date, status, JSON.stringify(items)]
      );
    await insertSalesReturn('an-sr-1', 'AN-SR-1', '2026-08-20', 'POSTED', [line('router', 2, 1000)]);
    await insertSalesReturn('an-sr-draft', 'AN-SR-DRAFT', '2026-08-21', 'DRAFT', [line('router', 3, 1000)]);
    await insertSalesReturn('an-sr-cancel', 'AN-SR-CANCEL', '2026-08-22', 'CANCELLED', [line('router', 4, 1000)]);

    // Purchases: the voucher total is tax-inclusive, the line value is not.
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, taxable_amount, vat_amount, grand_total, items)
       VALUES ('an-pi-1', 'AN-PI-1', $1, 'AN Supplier One', $2, '2026-08-05', '2083-04-20', 12000, 1560, 13560, $3::jsonb)`,
      [SUP_A, BR_A, JSON.stringify([line('router', 20, 600, { subtotal: 12000, total: 13560 })])]
    );
    // Outside the window on the early side: 100 routers at 600 would move the
    // weighted average cost if the from-date were ignored.
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, grand_total, items)
       VALUES ('an-pi-july', 'AN-PI-JULY', $1, 'AN Supplier One', $2, '2026-07-01', '2083-03-17', 67800, $3::jsonb)`,
      [SUP_A, BR_A, JSON.stringify([line('router', 100, 600)])]
    );
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, grand_total, items)
       VALUES ('an-pi-2', 'AN-PI-2', $1, 'AN Supplier Two', $2, '2026-08-16', '2083-04-31', 3390, $3::jsonb)`,
      [SUP_B, BR_B, JSON.stringify([line('router', 5, 600)])]
    );

    const insertPurchaseReturn = (id: string, number: string, date: string, status: string, items: unknown[]) =>
      db.query(
        `INSERT INTO purchase_returns
           (id, return_number, supplier_id, supplier_name, branch_id, return_date_ad, return_date_bs, status, grand_total, items)
         VALUES ($1, $2, $3, 'AN Supplier One', $4, $5, '2083-05-03', $6, 0, $7::jsonb)`,
        [id, number, SUP_A, BR_A, date, status, JSON.stringify(items)]
      );
    await insertPurchaseReturn('an-pr-1', 'AN-PR-1', '2026-08-18', 'POSTED', [line('router', 1, 600)]);
    await insertPurchaseReturn('an-pr-draft', 'AN-PR-DRAFT', '2026-08-19', 'DRAFT', [line('router', 3, 600)]);
    await insertPurchaseReturn('an-pr-cancel', 'AN-PR-CANCEL', '2026-08-23', 'CANCELLED', [line('router', 2, 600)]);
  }

  before(async () => {
    const base = testDatabaseConnectionString();
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);

    // Repoint the server at the throwaway BEFORE importing it: db.ts builds its
    // pool from DATABASE_URL at module load.
    pointDatabaseAt(throwaway.url);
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
      /* best effort — the drop below forces the issue if this fails */
    }
    if (throwaway) {
      await throwaway.pool.end().catch(() => undefined);
      await dropThrowawayDatabase(throwaway.adminPool, TEST_DB);
    }
  });

  test('sales analysis rolls group totals up from their products and nets returns', async () => {
    const res = await analysis('sales', `from=${FROM}&to=${TO}&includeProducts=1`, tokens.super);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const body = res.json;

    assert.equal(body.side, 'SALES');
    assert.equal(body.groupBy, 'PRODUCT_GROUP');
    assert.equal(body.branchId, null, 'a company-level call names no branch');
    assert.equal(body.from, FROM);
    assert.equal(body.to, TO);
    assert.equal(body.includeProducts, true);
    assert.equal(typeof body.generatedAt, 'string');

    // 10 + 5 + 5 routers/CPE/cable sold, 2 routers returned; 21,000 gross,
    // 2,000 returned, 19,000 net. Only the router line's 10,000 subtotal is
    // counted, never its 11,300 tax-inclusive total.
    assert.deepEqual(
      {
        qty: body.totals.qty,
        value: body.totals.value,
        returnQty: body.totals.returnQty,
        returnValue: body.totals.returnValue,
        netQty: body.totals.netQty,
        netValue: body.totals.netValue,
        avgRate: body.totals.avgRate,
      },
      { qty: 24, value: 25000, returnQty: 2, returnValue: 2000, netQty: 22, netValue: 23000, avgRate: 1045.4545 }
    );

    // Two product groups, and branch B's sale is inside the company roll-up.
    const routerGroup = rowByKey(body.rows, 'ANGRP1');
    assert.equal(routerGroup.name, 'AN Router');
    assert.equal(routerGroup.qty, 14);
    assert.equal(routerGroup.value, 14000);
    assert.equal(routerGroup.returnQty, 2);
    assert.equal(routerGroup.returnValue, 2000);
    assert.equal(routerGroup.netQty, 12);
    assert.equal(routerGroup.netValue, 12000);
    assert.equal(routerGroup.avgRate, 1000);
    assert.equal(routerGroup.lastDate, '2026-08-15');

    const cpeGroup = rowByKey(body.rows, 'ANGRP2');
    assert.equal(cpeGroup.qty, 10);
    assert.equal(cpeGroup.value, 11000);
    assert.equal(cpeGroup.netQty, 10);
    assert.equal(cpeGroup.netValue, 11000);
    assert.equal(cpeGroup.avgRate, 1100);

    // Every group is exactly the sum of the product rows it expands into.
    for (const group of body.rows) {
      assert.ok(Array.isArray(group.children) && group.children.length > 0, `${group.key} must expand`);
      const sums = group.children.reduce(
        (acc: any, child: any) => ({
          qty: acc.qty + child.qty,
          value: acc.value + child.value,
          returnQty: acc.returnQty + child.returnQty,
          returnValue: acc.returnValue + child.returnValue,
          netQty: acc.netQty + child.netQty,
          netValue: acc.netValue + child.netValue,
        }),
        { qty: 0, value: 0, returnQty: 0, returnValue: 0, netQty: 0, netValue: 0 }
      );
      assert.equal(sums.qty, group.qty, `${group.key} qty`);
      assert.equal(sums.value, group.value, `${group.key} value`);
      assert.equal(sums.returnQty, group.returnQty, `${group.key} return qty`);
      assert.equal(sums.returnValue, group.returnValue, `${group.key} return value`);
      assert.equal(sums.netQty, group.netQty, `${group.key} net qty`);
      assert.equal(sums.netValue, group.netValue, `${group.key} net value`);
    }

    const cableChild = rowByKey(cpeGroup.children, 'ANGRP2::' + CABLE);
    assert.equal(cableChild.name, 'AN Cable Z');
    assert.equal(cableChild.unit, 'Mtr');
    assert.equal(cableChild.qty, 5);
    assert.equal(cableChild.value, 1000, 'qty x price - discount is the value when no subtotal is stored');

    // Group rows add up to the grand total.
    const rowSum = body.rows.reduce(
      (acc: any, row: any) => ({
        qty: acc.qty + row.qty,
        value: acc.value + row.value,
        returnQty: acc.returnQty + row.returnQty,
        returnValue: acc.returnValue + row.returnValue,
        netQty: acc.netQty + row.netQty,
        netValue: acc.netValue + row.netValue,
      }),
      { qty: 0, value: 0, returnQty: 0, returnValue: 0, netQty: 0, netValue: 0 }
    );
    for (const key of ['qty', 'value', 'returnQty', 'returnValue', 'netQty', 'netValue']) {
      assert.equal(rowSum[key], body.totals[key], `grand total ${key} equals the sum of the groups`);
    }

    // Grouped by product, the same lines come back with no children at all.
    const byProduct = await analysis('sales', `from=${FROM}&to=${TO}&groupBy=PRODUCT&includeProducts=1`, tokens.super);
    assert.equal(byProduct.status, 200, JSON.stringify(byProduct.json));
    assert.equal(byProduct.json.rows.length, 3);
    for (const row of byProduct.json.rows) {
      assert.equal(row.children, undefined, 'a product-level grouping has nothing to expand');
    }
    assert.equal(rowByKey(byProduct.json.rows, ROUTER).netQty, 12);
    assert.equal(rowByKey(byProduct.json.rows, CPE).netValue, 10000);
    assert.equal(rowByKey(byProduct.json.rows, CABLE).netValue, 1000);

    // Customer grouping separates the two customers and keeps the branch B sale.
    const byCustomer = await analysis('sales', `from=${FROM}&to=${TO}&groupBy=CUSTOMER`, tokens.super);
    assert.equal(byCustomer.status, 200, JSON.stringify(byCustomer.json));
    assert.equal(byCustomer.json.rows.length, 2);
    const customerA = rowByKey(byCustomer.json.rows, CUST_A);
    assert.equal(customerA.name, 'AN Customer One');
    assert.equal(customerA.value, 21000);
    assert.equal(customerA.returnValue, 2000);
    assert.equal(customerA.netValue, 19000);
    const customerB = rowByKey(byCustomer.json.rows, CUST_B);
    assert.equal(customerB.netQty, 4);
    assert.equal(customerB.netValue, 4000);
  });

  test('sales and purchase analysis count only POSTED documents and pre-tax line values', async () => {
    // The cancelled invoice (7 routers) and the draft/cancelled returns (3 and
    // 4 routers) are absent: 14 sold, not 28; 2 returned, not 9.
    const sales = await analysis('sales', `from=${FROM}&to=${TO}&groupBy=PRODUCT`, tokens.super);
    assert.equal(sales.status, 200, JSON.stringify(sales.json));
    const router = rowByKey(sales.json.rows, ROUTER);
    assert.equal(router.qty, 14);
    assert.equal(router.value, 14000, 'the 13% VAT inside grand_total is not part of the analysis value');
    assert.equal(router.returnQty, 2);
    assert.equal(router.returnValue, 2000);

    // A window that contains only the cancelled and draft paperwork is empty.
    const empty = await analysis('sales', 'from=2026-08-12&to=2026-08-12&groupBy=PRODUCT', tokens.super);
    assert.equal(empty.status, 200, JSON.stringify(empty.json));
    assert.deepEqual(empty.json.rows, []);
    assert.equal(empty.json.totals.netValue, 0);

    // Purchases have no document status: the 20-unit invoice counts, while the
    // draft and cancelled debit notes do not.
    const purchase = await analysis('purchase', `from=${FROM}&to=${TO}&includeProducts=1`, tokens.super);
    assert.equal(purchase.status, 200, JSON.stringify(purchase.json));
    const purchaseRouter = rowByKey(purchase.json.rows, 'ANGRP1');
    assert.equal(purchaseRouter.qty, 25);
    assert.equal(purchaseRouter.value, 15000, 'the 13,560 voucher total is not the 12,000 line value');
    assert.equal(purchaseRouter.returnQty, 1);
    assert.equal(purchaseRouter.returnValue, 600);
    assert.equal(purchaseRouter.netQty, 24);
    assert.equal(purchaseRouter.netValue, 14400);
    assert.equal(purchaseRouter.avgRate, 600);

    // Supplier grouping keeps the second supplier's purchase.
    const bySupplier = await analysis('purchase', `from=${FROM}&to=${TO}&groupBy=SUPPLIER`, tokens.super);
    assert.equal(bySupplier.status, 200, JSON.stringify(bySupplier.json));
    assert.equal(bySupplier.json.rows.length, 2);
    assert.equal(rowByKey(bySupplier.json.rows, SUP_A).netValue, 11400);
    assert.equal(rowByKey(bySupplier.json.rows, SUP_B).netValue, 3000);

    // The early July purchase is outside the window, so it cannot move the
    // purchase totals or the weighted average cost in August.
    const july = await analysis('purchase', 'from=2026-07-01&to=2026-07-31&groupBy=PRODUCT', tokens.super);
    assert.equal(july.status, 200, JSON.stringify(july.json));
    assert.equal(rowByKey(july.json.rows, ROUTER).qty, 100);
    assert.equal(july.json.totals.returnQty, 0);
  });

  test('product analysis pairs sold and purchased movement with weighted-cost margin', async () => {
    const res = await analysis('products', `from=${FROM}&to=${TO}`, tokens.super);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const body = res.json;
    assert.equal(body.branchId, null);

    const router = productByKey(body.rows, ROUTER);
    assert.equal(router.code, 'AN-RX');
    assert.equal(router.name, 'AN Router X');
    assert.equal(router.productGroup, 'AN Router');
    assert.equal(router.unit, 'Pcs');
    assert.equal(router.soldQty, 14);
    assert.equal(router.soldValue, 14000);
    assert.equal(router.returnQty, 2);
    assert.equal(router.returnValue, 2000);
    assert.equal(router.netQty, 12);
    assert.equal(router.netValue, 12000);
    assert.equal(router.avgRate, 1000);
    assert.equal(router.purchasedQty, 25);
    assert.equal(router.purchasedValue, 15000);
    assert.equal(router.purchaseReturnQty, 1);
    assert.equal(router.purchaseReturnValue, 600);
    assert.equal(router.netPurchaseQty, 24);
    assert.equal(router.netPurchaseValue, 14400);
    assert.equal(router.avgCost, 600, 'weighted average purchase cost, not the catalogue cost');
    assert.equal(router.stockOnHand, 23);
    assert.equal(router.grossMargin, 4800);
    assert.equal(router.marginPct, 40);
    assert.equal(router.lastSoldDate, '2026-08-15');
    assert.equal(router.lastPurchasedDate, '2026-08-16');

    // Nothing was bought in the window: the margin falls back to cost_price.
    const cpe = productByKey(body.rows, CPE);
    assert.equal(cpe.purchasedQty, 0);
    assert.equal(cpe.netPurchaseQty, 0);
    assert.equal(cpe.avgCost, 1000);
    assert.equal(cpe.grossMargin, 5000);
    assert.equal(cpe.marginPct, 50);
    assert.equal(cpe.stockOnHand, 5);

    const cable = productByKey(body.rows, CABLE);
    assert.equal(cable.avgCost, 100);
    assert.equal(cable.grossMargin, 500);
    assert.equal(cable.marginPct, 50);
    assert.equal(cable.stockOnHand, 3);

    assert.deepEqual(
      {
        soldQty: body.totals.soldQty,
        soldValue: body.totals.soldValue,
        returnValue: body.totals.returnValue,
        netQty: body.totals.netQty,
        netValue: body.totals.netValue,
        purchasedQty: body.totals.purchasedQty,
        purchasedValue: body.totals.purchasedValue,
        stockOnHand: body.totals.stockOnHand,
        grossMargin: body.totals.grossMargin,
        marginPct: body.totals.marginPct,
      },
      {
        soldQty: 24,
        soldValue: 25000,
        returnValue: 2000,
        netQty: 22,
        netValue: 23000,
        purchasedQty: 25,
        purchasedValue: 15000,
        stockOnHand: 31,
        grossMargin: 10300,
        marginPct: 44.78,
      }
    );

    // The period scopes movement, not the live stock balance, and the
    // September sale is the only row when the window moves.
    const september = await analysis('products', 'from=2026-09-01&to=2026-09-30', tokens.super);
    assert.equal(september.status, 200, JSON.stringify(september.json));
    assert.equal(september.json.rows.length, 1);
    const septemberRouter = productByKey(september.json.rows, ROUTER);
    assert.equal(septemberRouter.soldQty, 50);
    assert.equal(septemberRouter.soldValue, 50000);
    assert.equal(septemberRouter.purchasedQty, 0);
    assert.equal(septemberRouter.avgCost, 500, 'no purchase in the window falls back to cost_price');
    assert.equal(septemberRouter.grossMargin, 25000);
    assert.equal(septemberRouter.stockOnHand, 23, 'stock on hand is the live balance, not period movement');

    // The product-group filter uses the stored group NAME.
    const byGroup = await analysis('products', `from=${FROM}&to=${TO}&productGroup=${encodeURIComponent('AN CPE')}`, tokens.super);
    assert.equal(byGroup.status, 200, JSON.stringify(byGroup.json));
    assert.deepEqual(byGroup.json.rows.map((row: any) => row.productId).sort(), [CPE, CABLE].sort());
    assert.equal(byGroup.json.totals.netValue, 11000);
  });

  test('a BS period reads the same days as its AD twin, and its comparison stays AD', async () => {
    // The month dimension is a fixture: scripts/schema.sql carries `bs_months`
    // but no calendar, so this suite seeds the one month its documents fall in.
    // Its bounds are the real calendar's 2083-04 = 2026-07-17 → 2026-08-16, the
    // month every August document's `*_date_bs` in this fixture already names.
    const bsFrom = '2026-07-17';
    const bsTo = '2026-08-16';
    await throwaway!.pool.query(
      `INSERT INTO bs_months
         (bs_year, bs_month, bs_date, ad_date, ad_end_date, bs_end_date,
          bs_month_name, bs_month_name_np, fiscal_year, fiscal_year_id, quarter)
       VALUES (2083, 4, '2083-04-01', $1::date, $2::date, '2083-04-31',
               'Shrawan', 'Shrawan', '2083-84', NULL, 'Q1')
       ON CONFLICT (bs_year, bs_month) DO NOTHING`,
      [bsFrom, bsTo]
    );
    const { invalidateBsMonthDimension } = await import('../server/src/models/bsPeriod.repo');
    invalidateBsMonthDimension();

    // A plain AD read names the window it read, like every statement does.
    const ad = await analysis('sales', `from=${FROM}&to=${TO}&groupBy=PRODUCT`, tokens.super);
    assert.equal(ad.status, 200, JSON.stringify(ad.json));
    assert.equal(ad.json.window.calendar, 'AD');
    assert.equal(ad.json.window.fromAd, FROM);
    assert.equal(ad.json.window.toAd, TO);
    assert.equal(ad.json.from, FROM);
    assert.equal(ad.json.to, TO);

    for (const register of ['sales', 'purchase', 'products'] as const) {
      const byBs = await analysis(register, 'calendar=BS&bsMonth=2083-04', tokens.super);
      assert.equal(byBs.status, 200, register + ' ' + JSON.stringify(byBs.json));
      const byAd = await analysis(register, `from=${bsFrom}&to=${bsTo}`, tokens.super);
      assert.equal(byAd.status, 200, register + ' ' + JSON.stringify(byAd.json));

      // Generated-at is a clock reading, not a figure.
      const { window: bsWindow, generatedAt: _bsAt, ...bsFigures } = byBs.json;
      const { window: _adWindow, generatedAt: _adAt, ...adFigures } = byAd.json;
      assert.deepEqual(
        bsFigures,
        adFigures,
        register + ': a BS month must read the same days as its AD twin'
      );
      assert.equal(bsWindow.calendar, 'BS', register + ' names the calendar it read');
      assert.equal(bsWindow.fromAd, bsFrom);
      assert.equal(bsWindow.toAd, bsTo);
      assert.equal(bsWindow.bsMonth, 4);
      assert.equal(bsWindow.bsYear, 2083);
    }

    // The comparison is the AD range the operator picked, under a BS preset too,
    // and it reads those days — not the BS window's.
    const compared = await analysis(
      'sales',
      'calendar=BS&bsMonth=2083-04&groupBy=PRODUCT&compareFrom=2026-09-01&compareTo=2026-09-30',
      tokens.super
    );
    assert.equal(compared.status, 200, JSON.stringify(compared.json));
    assert.deepEqual(
      { from: compared.json.comparison.from, to: compared.json.comparison.to },
      { from: '2026-09-01', to: '2026-09-30' }
    );
    assert.equal(
      compared.json.comparison.totals.netValue,
      50000,
      'the September sale is the comparison, so it must not be the primary window'
    );

    // A month the dimension does not carry is a coded refusal, not an ignored
    // parameter that silently reads the AD default.
    const unseeded = await analysis('sales', 'calendar=BS&bsMonth=2050-01', tokens.super);
    assert.equal(unseeded.status, 400, JSON.stringify(unseeded.json));
    assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');
  });

  test('analysis rejects unsupported groupings and missing or malformed dates', async () => {
    const purchaseAgent = await analysis('purchase', `from=${FROM}&to=${TO}&groupBy=AGENT`, tokens.super);
    assert.equal(purchaseAgent.status, 400, JSON.stringify(purchaseAgent.json));
    assert.match(purchaseAgent.json.message, /AGENT is not a purchase analysis grouping/i);
    assert.match(purchaseAgent.json.message, /SUPPLIER/);

    const salesSupplier = await analysis('sales', `from=${FROM}&to=${TO}&groupBy=SUPPLIER`, tokens.super);
    assert.equal(salesSupplier.status, 400, JSON.stringify(salesSupplier.json));
    assert.match(salesSupplier.json.message, /SUPPLIER is not a sales analysis grouping/i);

    const missingTo = await analysis('sales', `from=${FROM}`, tokens.super);
    assert.equal(missingTo.status, 400, JSON.stringify(missingTo.json));
    assert.match(missingTo.json.message, /to date is required/i);

    const missingToProducts = await analysis('products', '', tokens.super);
    assert.equal(missingToProducts.status, 400, JSON.stringify(missingToProducts.json));

    const reversed = await analysis('purchase', 'from=2026-08-31&to=2026-08-01', tokens.super);
    assert.equal(reversed.status, 400, JSON.stringify(reversed.json));
    assert.match(reversed.json.message, /must not be after/i);

    const malformed = await analysis('sales', 'from=2026-8-1&to=2026-08-31', tokens.super);
    assert.equal(malformed.status, 400, JSON.stringify(malformed.json));
    assert.match(malformed.json.message, /YYYY-MM-DD/);

    const badMonthDay = await analysis('products', 'from=2026-02-31&to=2026-02-28', tokens.super);
    assert.equal(badMonthDay.status, 400, JSON.stringify(badMonthDay.json));
  });

  test('branch scope filters totals and bars cross-branch reads', async () => {
    // A branch-bound accountant reads branch A by default, and its figures
    // exclude branch B's sale and purchase.
    const scopedSales = await analysis('sales', `from=${FROM}&to=${TO}`, tokens.accountantA);
    assert.equal(scopedSales.status, 200, JSON.stringify(scopedSales.json));
    assert.equal(scopedSales.json.branchId, BR_A);
    assert.deepEqual(
      {
        qty: scopedSales.json.totals.qty,
        value: scopedSales.json.totals.value,
        returnQty: scopedSales.json.totals.returnQty,
        netQty: scopedSales.json.totals.netQty,
        netValue: scopedSales.json.totals.netValue,
      },
      { qty: 20, value: 21000, returnQty: 2, netQty: 18, netValue: 19000 }
    );
    assert.equal(rowByKey(scopedSales.json.rows, 'ANGRP1').qty, 10, 'branch A alone sold 10 routers');

    const scopedPurchase = await analysis('purchase', `from=${FROM}&to=${TO}`, tokens.accountantA);
    assert.equal(scopedPurchase.status, 200, JSON.stringify(scopedPurchase.json));
    assert.equal(scopedPurchase.json.branchId, BR_A);
    assert.equal(scopedPurchase.json.totals.qty, 20);
    assert.equal(scopedPurchase.json.totals.value, 12000);
    assert.equal(scopedPurchase.json.totals.returnQty, 1);
    assert.equal(scopedPurchase.json.totals.netValue, 11400);
    assert.equal(scopedPurchase.json.rows.length, 1, 'branch B purchases stay out');

    const scopedProducts = await analysis('products', `from=${FROM}&to=${TO}`, tokens.accountantA);
    assert.equal(scopedProducts.status, 200, JSON.stringify(scopedProducts.json));
    assert.equal(scopedProducts.json.totals.netQty, 18);
    assert.equal(scopedProducts.json.totals.netValue, 19000);
    assert.equal(scopedProducts.json.totals.stockOnHand, 27);
    assert.equal(scopedProducts.json.totals.grossMargin, 8700);
    assert.equal(scopedProducts.json.totals.marginPct, 45.79);
    assert.equal(productByKey(scopedProducts.json.rows, ROUTER).stockOnHand, 19);

    // The explicit branch filter isolates branch B for a user allowed to ask.
    const branchB = await analysis('sales', `from=${FROM}&to=${TO}&branchId=${BR_B}`, tokens.super);
    assert.equal(branchB.status, 200, JSON.stringify(branchB.json));
    assert.equal(branchB.json.branchId, BR_B);
    assert.equal(branchB.json.totals.qty, 4);
    assert.equal(branchB.json.totals.netValue, 4000);

    // A branch user may neither widen to ALL nor read another branch.
    const widen = await analysis('sales', `from=${FROM}&to=${TO}&branchId=ALL`, tokens.accountantA);
    assert.equal(widen.status, 403, JSON.stringify(widen.json));
    const foreign = await analysis('products', `from=${FROM}&to=${TO}&branchId=${BR_B}`, tokens.accountantA);
    assert.equal(foreign.status, 403, JSON.stringify(foreign.json));

    // An account with no branch at all reads an empty register, not the company.
    const empty = await analysis('sales', `from=${FROM}&to=${TO}`, tokens.empty);
    assert.equal(empty.status, 200, JSON.stringify(empty.json));
    assert.deepEqual(empty.json.rows, []);
    assert.equal(empty.json.totals.value, 0);
    assert.equal(empty.json.totals.netValue, 0);
    const emptyProducts = await analysis('products', `from=${FROM}&to=${TO}`, tokens.empty);
    assert.equal(emptyProducts.status, 200, JSON.stringify(emptyProducts.json));
    assert.deepEqual(emptyProducts.json.rows, []);
    assert.equal(emptyProducts.json.totals.grossMargin, 0);
  });

  test('a comparison window reports the previous period without changing the current rows', async () => {
    // September holds one 50-router sale (50,000). Comparing August with it must
    // leave August's own rows untouched and report September separately.
    const res = await analysis(
      'sales',
      `from=${FROM}&to=${TO}&compareFrom=2026-09-01&compareTo=2026-09-30`,
      tokens.super
    );
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.from, FROM);
    assert.equal(res.json.to, TO);
    assert.equal(res.json.totals.qty, 24, 'the current window is unchanged by the comparison');
    assert.equal(res.json.totals.netValue, 23000);
    assert.ok(res.json.comparison, 'a comparison window is reported');
    assert.equal(res.json.comparison.from, '2026-09-01');
    assert.equal(res.json.comparison.to, '2026-09-30');
    assert.equal(res.json.comparison.totals.qty, 50);
    assert.equal(res.json.comparison.totals.value, 50000);
    assert.equal(res.json.comparison.totals.returnQty, 0);
    assert.equal(res.json.comparison.totals.netValue, 50000);

    // July holds a 100-router purchase at 600 (60,000); the August purchase
    // figures stay as they were.
    const purchase = await analysis(
      'purchase',
      `from=${FROM}&to=${TO}&compareFrom=2026-07-01&compareTo=2026-07-31`,
      tokens.super
    );
    assert.equal(purchase.status, 200, JSON.stringify(purchase.json));
    assert.equal(purchase.json.totals.netValue, 14400);
    assert.equal(purchase.json.comparison.totals.qty, 100);
    assert.equal(purchase.json.comparison.totals.value, 60000);

    // No comparison requested: the field is explicitly null, not absent.
    const plain = await analysis('sales', `from=${FROM}&to=${TO}`, tokens.super);
    assert.equal(plain.json.comparison, null);

    // Half a window, an inverted window and a malformed bound are all 400s.
    assert.equal(
      (await analysis('sales', `from=${FROM}&to=${TO}&compareFrom=2026-07-01`, tokens.super)).status,
      400
    );
    assert.equal(
      (await analysis('sales', `from=${FROM}&to=${TO}&compareFrom=2026-08-01&compareTo=2026-07-01`, tokens.super)).status,
      400
    );
    assert.equal(
      (await analysis('sales', `from=${FROM}&to=${TO}&compareFrom=2026-07-01&compareTo=2026-13-01`, tokens.super)).status,
      400
    );
  });

  test('all three registers require authentication and gl-view', async () => {
    for (const register of ['sales', 'purchase', 'products'] as const) {
      assert.equal((await analysis(register, `from=${FROM}&to=${TO}`)).status, 401, register);
      assert.equal((await analysis(register, `from=${FROM}&to=${TO}`, tokens.frontdesk)).status, 403, register);
      assert.equal((await analysis(register, `from=${FROM}&to=${TO}`, tokens.super)).status, 200, register);
    }
  });
});
