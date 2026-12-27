/**
 * Return-posting guards (real HTTP + PostgreSQL).
 *
 * Pins the ledger-posting findings from docs/ledger-posting-audit-2026-12-23.md:
 *   L1 — sales return party comes from the invoice, never the request body;
 *   L2 — purchase return party comes from the invoice, never the request body;
 *   L3 — return lines use invoice unit price, discount share and tax;
 *   L4 — invoice lock, over-return check, insert/approval and posting share
 *        one transaction, proven with parallel HTTP calls;
 *   L5 — a sales return cannot use or approve against a cancelled invoice;
 *   L6 — the locked invoice is read from PostgreSQL first when connected,
 *        never from a stale in-memory mirror.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
import { purgeAuditLogs } from './support/purgeAuditLogs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  createApp,
  registerAllRoutes,
  setBranches,
  setInventoryStock,
  setProducts,
} from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setSalesInvoices } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { ensureReferenceData, todayAd } from './fixtures/referenceData';

dotenv.config();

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const BR = 'rpg-branch';
const CUSTOMER = 'rpg-customer';
const OTHER_CUSTOMER = 'rpg-other-customer';
const SUPPLIER = 'rpg-supplier';
const OTHER_SUPPLIER = 'rpg-other-supplier';
const PROD = 'rpg-prod';
const PROD2 = 'rpg-prod2';
const today = todayAd();

const ADMIN = {
  id: 'rpg-admin',
  email: 'rpg-admin@example.com',
  name: 'RPG Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;

describe('return posting guards (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const token = issueAuthToken(ADMIN);

  async function request(method: 'GET' | 'POST', path: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        authorization: 'Bearer ' + token,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }
  const post = (path: string, body?: unknown) => request('POST', path, body);

  async function cleanup() {
    await replayOnContention('Returns posting guards fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query('DELETE FROM gl_journals WHERE branch_id = $1', [BR]);
    await pool!.query('DELETE FROM document_number_retirements WHERE branch_id = $1', [BR]);
    await pool!.query("DELETE FROM sales_returns WHERE id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM purchase_returns WHERE id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM sales_invoices WHERE id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM purchase_invoices WHERE id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM transaction_logs WHERE product_id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM inventory_stock WHERE product_id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM warranty_coverages WHERE serial_number LIKE 'rpg-%'");
    await pool!.query("DELETE FROM customer_device_records WHERE device_serial LIKE 'rpg-%'");
    await purgeAuditLogs(pool!, 'DELETE FROM audit_logs WHERE branch_id = $1', [BR]);
    await pool!.query("DELETE FROM products WHERE id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM customer_records WHERE id LIKE 'rpg-%'");
    await pool!.query("DELETE FROM suppliers WHERE id LIKE 'rpg-%'");
    await pool!.query('DELETE FROM branches WHERE id = $1', [BR]);
  }

  function line(productId: string, quantity: number, unitPrice: number, extra: Record<string, any> = {}) {
    return {
      productId,
      productName: productId === PROD ? 'RPG Product' : 'RPG Product 2',
      sku: productId === PROD ? 'RPG-SKU' : 'RPG-SKU2',
      unit: 'Pcs',
      quantity,
      unitPrice,
      discount: 0,
      taxRate: 13,
      isTaxExempt: false,
      ...extra,
    };
  }

  async function makeSalesInvoice(id: string, items: any[]) {
    const res = await post('/api/sales-invoices', {
      id,
      invoiceNumber: `INV-2083-${id.toUpperCase()}`,
      customerId: CUSTOMER,
      customerName: 'RPG Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  }

  async function makePurchaseInvoice(id: string, items: any[]) {
    const res = await post('/api/purchase-invoices', {
      id,
      invoiceNumber: `PI-2083-${id.toUpperCase()}`,
      branchId: BR,
      invoiceDateAD: today,
      supplierId: SUPPLIER,
      supplierName: 'RPG Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json;
  }

  async function journalParty(sourceType: string, sourceId: string, subledgerType: string) {
    const { rows: journals } = await pool!.query(
      'SELECT id FROM gl_journals WHERE source_type = $1 AND source_id = $2',
      [sourceType, sourceId]
    );
    assert.equal(journals.length, 1, `one ${sourceType} journal for ${sourceId}`);
    const { rows } = await pool!.query(
      `SELECT party_id AS "partyId", party_name AS "partyName", subledger_type AS "type"
         FROM gl_subledger_entries
        WHERE journal_id = $1 AND subledger_type = $2`,
      [journals[0].id, subledgerType]
    );
    assert.equal(rows.length, 1, `one ${subledgerType} subledger leg for ${sourceId}`);
    return rows[0];
  }

  async function postedQty(table: 'sales_returns' | 'purchase_returns', invoiceId: string) {
    const { rows } = await pool!.query(
      `SELECT COALESCE(SUM(ABS((item->>'quantity')::numeric)), 0)::int AS qty
         FROM ${table}, jsonb_array_elements(items) AS item
        WHERE original_invoice_id = $1 AND status = 'POSTED'`,
      [invoiceId]
    );
    return Number(rows[0]?.qty || 0);
  }

  async function stockOf(productId: string) {
    const { rows } = await pool!.query(
      `SELECT quantity_on_hand::numeric AS qty, average_cost::numeric AS avg
         FROM inventory_stock WHERE product_id = $1 AND branch_id = $2`,
      [productId, BR]
    );
    return { qty: Number(rows[0]?.qty || 0), avg: Number(rows[0]?.avg || 0) };
  }

  before(async () => {
    await ensureReferenceData(pool!, today);
    await cleanup();

    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'RPGB', 'RPG Branch', 'Test')`,
      [BR]
    );
    await pool!.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, status)
       VALUES ($1, 'RPG-CUST', 'RPG Customer', '9800000001', $3, 'ACTIVE'),
              ($2, 'RPG-OCUST', 'RPG Other Customer', '9800000002', $3, 'ACTIVE')`,
      [CUSTOMER, OTHER_CUSTOMER, BR]
    );
    await pool!.query(
      `INSERT INTO suppliers (id, supplier_code, name, status)
       VALUES ($1, 'RPG-SUP', 'RPG Supplier', 'ACTIVE'),
              ($2, 'RPG-OSUP', 'RPG Other Supplier', 'ACTIVE')`,
      [SUPPLIER, OTHER_SUPPLIER]
    );
    await pool!.query(
      `INSERT INTO products
        (id, name, sku, category, product_group, unit, cost_price, selling_price,
         requires_serial_tracking, tracking_type)
       VALUES
        ($1, 'RPG Product', 'RPG-SKU', 'Equipment', 'Product Item', 'Pcs', 100, 150, FALSE, 'QUANTITY_ONLY'),
        ($2, 'RPG Product 2', 'RPG-SKU2', 'Equipment', 'Product Item', 'Pcs', 90, 140, FALSE, 'QUANTITY_ONLY')`,
      [PROD, PROD2]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
       VALUES ('rpg-stock-prod', $1, $2, 100, 100, 1)`,
      [PROD, BR]
    );

    setBranches([
      { id: BR, code: 'RPGB', name: 'RPG Branch', location: 'Test' },
      { id: 'WH001', code: 'WH001', name: 'Main', location: 'Test' },
    ] as any);
    setProducts([
      { id: PROD, name: 'RPG Product', sku: 'RPG-SKU', category: 'Equipment', productGroup: 'Product Item', unit: 'Pcs', costPrice: 100, sellingPrice: 150, requiresSerialTracking: false, trackingType: 'QUANTITY_ONLY' },
      { id: PROD2, name: 'RPG Product 2', sku: 'RPG-SKU2', category: 'Equipment', productGroup: 'Product Item', unit: 'Pcs', costPrice: 90, sellingPrice: 140, requiresSerialTracking: false, trackingType: 'QUANTITY_ONLY' },
    ] as any);
    setInventoryStock([]);
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  test('L1: a sales return refuses another customer and posts the invoice customer', async () => {
    const inv = await makeSalesInvoice('rpg-si-party', [line(PROD, 5, 150)]);

    const badId = await post('/api/sales-returns', {
      id: 'rpg-sr-party-bad-id',
      originalInvoiceId: inv.id,
      customerId: OTHER_CUSTOMER,
      branchId: BR,
      returnDateAD: today,
      restockable: false,
      items: [line(PROD, 1, 150)],
    });
    assert.equal(badId.status, 400, JSON.stringify(badId.json));
    assert.match(String(badId.json.message), /does not match the original invoice/);

    const badName = await post('/api/sales-returns', {
      id: 'rpg-sr-party-bad-name',
      originalInvoiceId: inv.id,
      customerName: 'RPG Other Customer',
      branchId: BR,
      returnDateAD: today,
      restockable: false,
      items: [line(PROD, 1, 150)],
    });
    assert.equal(badName.status, 400, JSON.stringify(badName.json));
    assert.match(String(badName.json.message), /does not match the original invoice/);

    const ok = await post('/api/sales-returns', {
      id: 'rpg-sr-party-ok',
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      restockable: false,
      items: [line(PROD, 1, 150)],
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.customerId, CUSTOMER);
    assert.equal(ok.json.customerName, 'RPG Customer');

    const party = await journalParty('SALES_RETURN', 'rpg-sr-party-ok', 'CUSTOMER');
    assert.equal(party.partyId, CUSTOMER);
    assert.equal(party.partyName, 'RPG Customer');
  });

  test('L2: a purchase return refuses another supplier and posts the invoice supplier', async () => {
    const inv = await makePurchaseInvoice('rpg-pi-party', [line(PROD, 3, 100)]);

    const badId = await post('/api/purchase-returns', {
      id: 'rpg-pr-party-bad-id',
      originalInvoiceId: inv.id,
      supplierId: OTHER_SUPPLIER,
      branchId: BR,
      returnDateAD: today,
      items: [line(PROD, 1, 100)],
    });
    assert.equal(badId.status, 400, JSON.stringify(badId.json));
    assert.match(String(badId.json.message), /does not match the original invoice/);

    const badName = await post('/api/purchase-returns', {
      id: 'rpg-pr-party-bad-name',
      originalInvoiceId: inv.id,
      supplierName: 'RPG Other Supplier',
      branchId: BR,
      returnDateAD: today,
      items: [line(PROD, 1, 100)],
    });
    assert.equal(badName.status, 400, JSON.stringify(badName.json));
    assert.match(String(badName.json.message), /does not match the original invoice/);

    const ok = await post('/api/purchase-returns', {
      id: 'rpg-pr-party-ok',
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      items: [line(PROD, 1, 100)],
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.supplierId, SUPPLIER);
    assert.equal(ok.json.supplierName, 'RPG Supplier');

    const party = await journalParty('PURCHASE_RETURN', 'rpg-pr-party-ok', 'SUPPLIER');
    assert.equal(party.partyId, SUPPLIER);
    assert.equal(party.partyName, 'RPG Supplier');
  });

  test('L3: a sales return uses the invoice price, discount share and tax', async () => {
    const inv = await makeSalesInvoice('rpg-si-value', [
      line(PROD, 2, 150, { discount: 10, taxRate: 13 }),
    ]);

    const res = await post('/api/sales-returns', {
      id: 'rpg-sr-value',
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      restockable: false,
      // Every money/tax field is deliberately wrong: the invoice must win.
      items: [line(PROD, 1, 999, { discount: 100, taxRate: 0, isTaxExempt: true, taxCategory: 'EXEMPT' })],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.taxableAmount, 145);
    assert.equal(res.json.vatAmount, 18.85);
    assert.equal(res.json.grandTotal, 163.85);
    assert.equal(res.json.items[0].unitPrice, 150);
    assert.equal(res.json.items[0].discount, 5);
    assert.equal(res.json.items[0].taxRate, 13);
    assert.equal(res.json.items[0].isTaxExempt, false);
    assert.equal(res.json.items[0].taxCategory, undefined);
  });

  test('L3: a purchase return uses the bill price, discount share and tax', async () => {
    const inv = await makePurchaseInvoice('rpg-pi-value', [
      line(PROD2, 5, 100, { discount: 50, taxRate: 13 }),
    ]);

    const res = await post('/api/purchase-returns', {
      id: 'rpg-pr-value',
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      items: [line(PROD2, 1, 1, { discount: 0, taxRate: 0, isTaxExempt: true })],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.taxableAmount, 90);
    assert.equal(res.json.vatAmount, 11.7);
    assert.equal(res.json.grandTotal, 101.7);
    assert.equal(res.json.items[0].unitPrice, 100);
    assert.equal(res.json.items[0].discount, 10);
    assert.equal(res.json.items[0].taxRate, 13);

    const stock = await stockOf(PROD2);
    assert.equal(stock.qty, 4, 'one unit went back to the supplier');
    assert.equal(stock.avg, 90, 'stock stays at the bill net cost');
  });

  test('L4: two parallel sales returns cannot both pass the over-return check', async () => {
    const inv = await makeSalesInvoice('rpg-si-race', [line(PROD, 2, 150)]);
    const body = (id: string) => ({
      id,
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      restockable: false,
      items: [line(PROD, 2, 150)],
    });
    const results = await Promise.all([
      post('/api/sales-returns', body('rpg-sr-race-a')),
      post('/api/sales-returns', body('rpg-sr-race-b')),
    ]);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 400], JSON.stringify(results.map((r) => ({ status: r.status, message: r.json?.message }))));
    assert.equal(await postedQty('sales_returns', inv.id), 2);
  });

  test('L4: two parallel purchase returns cannot both pass the over-return check', async () => {
    const inv = await makePurchaseInvoice('rpg-pi-race', [line(PROD2, 2, 100)]);
    const before = await stockOf(PROD2);
    const body = (id: string) => ({
      id,
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      items: [line(PROD2, 2, 100)],
    });
    const results = await Promise.all([
      post('/api/purchase-returns', body('rpg-pr-race-a')),
      post('/api/purchase-returns', body('rpg-pr-race-b')),
    ]);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 400], JSON.stringify(results.map((r) => ({ status: r.status, message: r.json?.message }))));
    assert.equal(await postedQty('purchase_returns', inv.id), 2);
    assert.equal((await stockOf(PROD2)).qty, before.qty - 2);
  });

  test('L4: two parallel draft sales-return approvals cannot over-return', async () => {
    const inv = await makeSalesInvoice('rpg-si-draft', [line(PROD, 1, 250000)]);
    for (const id of ['rpg-sr-draft-a', 'rpg-sr-draft-b']) {
      const draft = await post('/api/sales-returns', {
        id,
        originalInvoiceId: inv.id,
        branchId: BR,
        returnDateAD: today,
        restockable: false,
        items: [line(PROD, 1, 250000)],
      });
      assert.equal(draft.status, 201, JSON.stringify(draft.json));
      assert.equal(draft.json.status, 'DRAFT', 'the high-value draft waits for approval');
    }
    const results = await Promise.all([
      post('/api/sales-returns/rpg-sr-draft-a/post', {}),
      post('/api/sales-returns/rpg-sr-draft-b/post', {}),
    ]);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 400], JSON.stringify(results.map((r) => ({ status: r.status, message: r.json?.message }))));
    assert.equal(await postedQty('sales_returns', inv.id), 1);
  });

  test('L4: two parallel draft purchase-return approvals cannot over-return', async () => {
    const inv = await makePurchaseInvoice('rpg-pi-draft', [line(PROD2, 1, 250000)]);
    for (const id of ['rpg-pr-draft-a', 'rpg-pr-draft-b']) {
      const draft = await post('/api/purchase-returns', {
        id,
        originalInvoiceId: inv.id,
        branchId: BR,
        returnDateAD: today,
        items: [line(PROD2, 1, 250000)],
      });
      assert.equal(draft.status, 201, JSON.stringify(draft.json));
      assert.equal(draft.json.status, 'DRAFT', 'the high-value draft waits for approval');
    }
    const results = await Promise.all([
      post('/api/purchase-returns/rpg-pr-draft-a/post', {}),
      post('/api/purchase-returns/rpg-pr-draft-b/post', {}),
    ]);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 400], JSON.stringify(results.map((r) => ({ status: r.status, message: r.json?.message }))));
    assert.equal(await postedQty('purchase_returns', inv.id), 1);
  });

  test('L5: a sales return is refused when the original invoice is cancelled', async () => {
    const inv = await makeSalesInvoice('rpg-si-cancel', [line(PROD, 2, 150)]);
    const cancelled = await post(`/api/sales-invoices/${inv.id}/cancel`, { reason: 'RPG cancel before return' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    const stockBefore = await stockOf(PROD);

    const res = await post('/api/sales-returns', {
      id: 'rpg-sr-cancelled-create',
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      restockable: true,
      items: [line(PROD, 1, 150)],
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.match(String(res.json.message), /cancelled sales invoice/i);

    const rows = await pool!.query("SELECT count(*)::int AS n FROM sales_returns WHERE id = $1", ['rpg-sr-cancelled-create']);
    assert.equal(rows.rows[0].n, 0, 'no return row was written');
    const journals = await pool!.query(
      "SELECT count(*)::int AS n FROM gl_journals WHERE source_type = 'SALES_RETURN' AND source_id = $1",
      ['rpg-sr-cancelled-create']
    );
    assert.equal(journals.rows[0].n, 0, 'no contra-sale journal was posted');
    assert.equal((await stockOf(PROD)).qty, stockBefore.qty, 'a refused return does not restock');
  });

  test('L5: a draft sales return cannot be approved after its invoice is cancelled', async () => {
    const inv = await makeSalesInvoice('rpg-si-draft-cancel', [line(PROD, 1, 250000)]);
    const draft = await post('/api/sales-returns', {
      id: 'rpg-sr-draft-cancel',
      originalInvoiceId: inv.id,
      branchId: BR,
      returnDateAD: today,
      restockable: true,
      items: [line(PROD, 1, 250000)],
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.json));
    assert.equal(draft.json.status, 'DRAFT');

    await pool!.query("UPDATE sales_invoices SET status = 'CANCELLED' WHERE id = $1", [inv.id]);
    const stockBefore = await stockOf(PROD);

    const res = await post('/api/sales-returns/rpg-sr-draft-cancel/post', {});
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.match(String(res.json.message), /cancelled sales invoice/i);

    const row = await pool!.query('SELECT status FROM sales_returns WHERE id = $1', ['rpg-sr-draft-cancel']);
    assert.equal(row.rows[0]?.status, 'DRAFT', 'the draft is not flipped to POSTED');
    const journals = await pool!.query(
      "SELECT count(*)::int AS n FROM gl_journals WHERE source_type = 'SALES_RETURN' AND source_id = $1",
      ['rpg-sr-draft-cancel']
    );
    assert.equal(journals.rows[0].n, 0, 'no contra-sale journal was posted');
    assert.equal((await stockOf(PROD)).qty, stockBefore.qty, 'approval did not restock');
  });

  test('L6: a stale mirror saying POSTED cannot make a cancelled database invoice returnable', async () => {
    const inv = await makeSalesInvoice('rpg-si-stale-cancel', [line(PROD, 2, 150)]);
    const cancelled = await post(`/api/sales-invoices/${inv.id}/cancel`, { reason: 'RPG stale mirror cancel' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));

    setSalesInvoices([{
      id: inv.id,
      invoiceNumber: `INV-2083-${inv.id.toUpperCase()}`,
      branchId: BR,
      customerId: CUSTOMER,
      customerName: 'RPG Customer',
      status: 'POSTED',
      items: [line(PROD, 2, 150)],
    }] as any);
    try {
      const res = await post('/api/sales-returns', {
        id: 'rpg-sr-stale-cancel',
        originalInvoiceId: inv.id,
        branchId: BR,
        returnDateAD: today,
        restockable: true,
        items: [line(PROD, 1, 150)],
      });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.match(String(res.json.message), /cancelled sales invoice/i);
    } finally {
      setSalesInvoices([]);
    }
  });

  test('L6: a stale mirror cannot override database customer, branch or line values', async () => {
    const inv = await makeSalesInvoice('rpg-si-stale-values', [line(PROD, 2, 150)]);
    setSalesInvoices([{
      id: inv.id,
      invoiceNumber: `INV-2083-${inv.id.toUpperCase()}`,
      branchId: 'rpg-stale-branch',
      customerId: OTHER_CUSTOMER,
      customerName: 'RPG Other Customer',
      status: 'POSTED',
      items: [line(PROD, 99, 1)],
    }] as any);
    try {
      const res = await post('/api/sales-returns', {
        id: 'rpg-sr-stale-values',
        originalInvoiceId: inv.id,
        branchId: BR,
        returnDateAD: today,
        restockable: false,
        items: [line(PROD, 1, 999)],
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.customerId, CUSTOMER);
      assert.equal(res.json.customerName, 'RPG Customer');
      assert.equal(res.json.branchId, BR);
      assert.equal(res.json.taxableAmount, 150);
      assert.equal(res.json.vatAmount, 19.5);
      assert.equal(res.json.grandTotal, 169.5);
      assert.equal(res.json.items[0].unitPrice, 150);
      assert.equal(res.json.items[0].quantity, 1);
    } finally {
      setSalesInvoices([]);
    }
  });
});
