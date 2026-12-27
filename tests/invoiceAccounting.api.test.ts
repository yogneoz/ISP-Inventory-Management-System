import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
import { purgeAuditLogs } from './support/purgeAuditLogs';
/**
 * Invoice → ledger integration, driven through the real HTTP routes against
 * PostgreSQL.
 *
 * This is the gate for the pass that made the ledger matter: until an invoice
 * writes a journal, the accounting module is only exercised by manual entries.
 * The claims pinned here are transactional, so repository-level tests cannot
 * see a half-written document:
 *
 *   1. a purchase bill debits inventory + input VAT and credits AP, and raises
 *      the moving weighted-average cost by the bill's actual unit price;
 *   2. a sales invoice debits AR at the grand total, credits revenue + output
 *      VAT, and expenses COGS / relieves inventory at that weighted average;
 *   3. the invoice's customer/supplier subledger rows reconcile to the control
 *      account, and the create audit row commits with the invoice;
 *   4. voiding the sales invoice posts a linked contra journal, so every
 *      control balance returns to zero without deleting the original rows;
 *   5. deleting the purchase bill does the same for inventory/VAT/AP and
 *      rewinds the average cost;
 *   6. a journal rejected after the document writes (the ledger amount limit)
 *      rolls the invoice, stock, journal and audit row all back together.
 *
 * The last case is deliberately NOT a missing-default manipulation: the chart
 * is shared by every suite in the run, so disabling a posting role here could
 * fail an unrelated invoice test running in parallel. Missing defaults are
 * still refused by the same service and covered by the chart/role validation in
 * accounting.api.test.ts.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { ensureReferenceData } from './fixtures/referenceData';
import { postSalesInvoiceLedger } from '../server/src/services/invoicePosting.service';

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

const BR = 'ia-branch';
const PRODUCT = 'ia-prod';
const FAIL_PRODUCT = 'ia-fail-prod';
const today = new Date().toISOString().split('T')[0];

const ADMIN = {
  id: 'ia-admin',
  email: 'ia-admin@example.com',
  name: 'IA Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;

describe('invoice ledger posting (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const token = issueAuthToken(ADMIN);
  let arAccountId = '';

  async function request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        authorization: 'Bearer ' + token,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* non-JSON is itself a finding */ }
    return { status: res.status, json };
  }

  const get = (path: string) => request('GET', path);
  const post = (path: string, body: unknown) => request('POST', path, body);
  const del = (path: string) => request('DELETE', path);

  async function cleanup() {
    const cleanupQuery = (text: string, params: unknown[] = []) =>
      replayOnContention('Invoice ledger fixture cleanup', () => pool!.query(text, params as any[]));
    // Journals first: their branch FK blocks deleting the test branch.
    await cleanupQuery("DELETE FROM gl_journals WHERE source_id LIKE 'ia-%'");
    await cleanupQuery(
      `DELETE FROM gl_journals
        WHERE source_type = 'VENDOR_PAYMENT'
          AND source_id IN (SELECT id FROM vendor_payments WHERE branch_id = $1)`,
      [BR]
    );
    await cleanupQuery('DELETE FROM vendor_payments WHERE branch_id = $1', [BR]);
    await cleanupQuery("DELETE FROM sales_returns WHERE id LIKE 'ia-%'");
    await cleanupQuery("DELETE FROM sales_invoices WHERE id LIKE 'ia-%'");
    await cleanupQuery("DELETE FROM purchase_invoices WHERE id LIKE 'ia-%'");
    await cleanupQuery("DELETE FROM customer_records WHERE id LIKE 'ia-%'");
    await cleanupQuery("DELETE FROM inventory_stock WHERE product_id LIKE 'ia-%'");
    await cleanupQuery("DELETE FROM transaction_logs WHERE product_id LIKE 'ia-%'");
    await replayOnContention('Invoice ledger fixture cleanup (audit purge)', () =>
      purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%IA-SI-%' OR details LIKE '%IA-PI-%'")
    );
    await cleanupQuery('DELETE FROM document_number_retirements WHERE branch_id = $1', [BR]);
    await cleanupQuery("DELETE FROM products WHERE id LIKE 'ia-%'");
    await cleanupQuery('DELETE FROM branches WHERE id = $1', [BR]);
  }

  async function journalFor(sourceType: string, sourceId: string) {
    const { rows } = await pool!.query(
      `SELECT id, journal_no AS "journalNo", status, branch_id AS "branchId",
              source_type AS "sourceType", source_id AS "sourceId",
              reversal_of_id AS "reversalOfId", journal_date_ad AS "journalDateAD"
         FROM gl_journals
        WHERE source_type = $1 AND source_id = $2
        ORDER BY posted_at ASC, journal_no ASC`,
      [sourceType, sourceId]
    );
    return rows;
  }

  async function journalLines(journalId: string) {
    const { rows } = await pool!.query(
      `SELECT a.code, a.name, l.debit::numeric AS debit, l.credit::numeric AS credit
         FROM gl_journal_lines l
         JOIN gl_accounts a ON a.id = l.account_id
        WHERE l.journal_id = $1
        ORDER BY l.line_no ASC`,
      [journalId]
    );
    return rows.map((row) => ({ ...row, debit: Number(row.debit), credit: Number(row.credit) }));
  }

  async function journalTotals(journalId: string) {
    const { rows } = await pool!.query(
      `SELECT COALESCE(SUM(debit), 0)::numeric AS debit, COALESCE(SUM(credit), 0)::numeric AS credit
         FROM gl_journal_lines WHERE journal_id = $1`,
      [journalId]
    );
    return { debit: Number(rows[0]?.debit || 0), credit: Number(rows[0]?.credit || 0) };
  }

  async function subledgerRows(journalId: string) {
    const { rows } = await pool!.query(
      `SELECT subledger_type AS "subledgerType", party_id AS "partyId", party_name AS "partyName",
              debit::numeric AS debit, credit::numeric AS credit
         FROM gl_subledger_entries
        WHERE journal_id = $1
        ORDER BY created_at ASC`,
      [journalId]
    );
    return rows.map((row) => ({ ...row, debit: Number(row.debit), credit: Number(row.credit) }));
  }

  async function reconcile(accountId: string) {
    const res = await get(`/api/accounting/reconciliations?accountId=${encodeURIComponent(accountId)}&branchId=${BR}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json;
  }

  function invoiceLine(overrides: Record<string, any> = {}) {
    return {
      productId: PRODUCT,
      productName: 'IA Router',
      sku: 'IA-SKU',
      unit: 'Pcs',
      quantity: 1,
      unitPrice: 100,
      discount: 0,
      taxRate: 13,
      isTaxExempt: false,
      ...overrides,
    };
  }

  before(async () => {
    await ensureReferenceData(pool!, today);
    await cleanup();

    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'IAB', 'IA Ledger Branch', 'Test')`,
      [BR]
    );
    await pool!.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, status)
       VALUES ('ia-customer', 'ia-customer', 'IA Customer', '9800000000', $1, 'ACTIVE')`,
      [BR]
    );
    for (const [id, sku, name] of [
      [PRODUCT, 'IA-SKU', 'IA Router'],
      [FAIL_PRODUCT, 'IA-FAIL-SKU', 'IA Ledger-Limit Router'],
    ]) {
      await pool!.query(
        `INSERT INTO products
          (id, name, sku, category, product_group, unit, cost_price, selling_price,
           requires_serial_tracking, tracking_type)
         VALUES ($1, $2, $3, 'Equipment', 'Product Item', 'Pcs', 90, 150, FALSE, 'QUANTITY_ONLY')`,
        [id, name, sku]
      );
    }
    // The failing invoice needs enough stock for its 1000-unit line. Its
    // average cost is deliberately positive so a rollback that loses the stock
    // value would be visible.
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
       VALUES ('stk-ia-fail', $1, $2, 1000, 10, 1)`,
      [FAIL_PRODUCT, BR]
    );

    const ar = await pool!.query("SELECT id FROM gl_accounts WHERE posting_role = 'AR_CONTROL' AND is_active = TRUE LIMIT 1");
    arAccountId = ar.rows[0]?.id;
    assert.ok(arAccountId, 'the default chart must expose an AR control account');

    const matrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX));
    setPermissionMatrix(matrix);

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

  test('operator/import overrides are validated, unique, and cannot reuse a retired number', async () => {
    // A purchase invoice is the import-created document path: its explicit
    // number must pass the same prefix/period checks as a journal and cannot
    // duplicate an existing bill.
    const purchase = await post('/api/purchase-invoices', {
      id: 'ia-pi-ovr',
      invoiceNumber: 'PI-2083-IA-OVR',
      branchId: BR,
      invoiceDateAD: today,
      supplierName: 'IA Override Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.json));
    assert.equal(purchase.json.invoiceNumber, 'PI-2083-IA-OVR');

    const duplicate = await post('/api/purchase-invoices', {
      id: 'ia-pi-ovr-duplicate',
      invoiceNumber: 'PI-2083-IA-OVR',
      branchId: BR,
      invoiceDateAD: today,
      supplierName: 'IA Override Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));
    const duplicateRows = await pool!.query("SELECT count(*)::int AS n FROM purchase_invoices WHERE invoice_number = 'PI-2083-IA-OVR'");
    assert.equal(Number(duplicateRows.rows[0].n), 1, 'a duplicate override must not create a second bill');

    const wrongPrefix = await post('/api/sales-invoices', {
      id: 'ia-si-wrong-prefix',
      invoiceNumber: 'PI-2083-IA-WRONG-PREFIX',
      branchId: BR,
      invoiceDateAD: today,
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(wrongPrefix.status, 400, JSON.stringify(wrongPrefix.json));
    assert.match(String(wrongPrefix.json?.message), /INV- prefix/);

    const wrongPeriod = await post('/api/sales-invoices', {
      id: 'ia-si-wrong-period',
      invoiceNumber: 'INV-2082-IA-WRONG-PERIOD',
      branchId: BR,
      invoiceDateAD: today,
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(wrongPeriod.status, 400, JSON.stringify(wrongPeriod.json));
    assert.match(String(wrongPeriod.json?.message), /period 2082/);

    // A cancelled document retires its number: even after the row still
    // exists (CANCELLED), a new document may not claim the same number.
    const sale = await post('/api/sales-invoices', {
      id: 'ia-si-ovr',
      invoiceNumber: 'INV-2083-IA-OVR',
      branchId: BR,
      invoiceDateAD: today,
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));
    const cancelled = await post('/api/sales-invoices/ia-si-ovr/cancel', { reason: 'retirement test' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));

    const retired = await post('/api/sales-invoices', {
      id: 'ia-si-retired-reuse',
      invoiceNumber: 'INV-2083-IA-OVR',
      branchId: BR,
      invoiceDateAD: today,
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(retired.status, 409, JSON.stringify(retired.json));
    assert.match(String(retired.json?.message), /retired/i);

    // Remove the override purchase bill so the weighted-average fixtures below
    // start from the empty stock they expect. Its number is retired too.
    const deleted = await del('/api/purchase-invoices/ia-pi-ovr');
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));

    const deletedNumberReuse = await post('/api/purchase-invoices', {
      id: 'ia-pi-retired-reuse',
      invoiceNumber: 'PI-2083-IA-OVR',
      branchId: BR,
      invoiceDateAD: today,
      supplierName: 'IA Override Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 1, unitPrice: 100 })],
    });
    assert.equal(deletedNumberReuse.status, 409, JSON.stringify(deletedNumberReuse.json));
    assert.match(String(deletedNumberReuse.json?.message), /retired/i);
  });

  test('a purchase bill posts inventory + input VAT / AP and sets weighted-average cost', async () => {
    const res = await post('/api/purchase-invoices', {
      id: 'ia-pi-1',
      invoiceNumber: 'PI-2083-IA-PI-1',
      branchId: BR,
      invoiceDateAD: today,
      supplierName: 'IA Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      // A bill-level discount must lower the capitalised stock value, not just
      // the AP total: 1000 gross − 100 discount = 900 net, VAT 117, AP 1017.
      totalDiscount: 100,
      items: [invoiceLine({ quantity: 10, unitPrice: 100 })],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.grandTotal, 1017, 'the existing response body is unchanged');
    assert.equal(res.json.vatAmount, 117);

    const stock = await pool!.query(
      "SELECT quantity_on_hand::int AS qty, average_cost::numeric AS avg FROM inventory_stock WHERE product_id = $1 AND branch_id = $2",
      [PRODUCT, BR]
    );
    assert.equal(stock.rows[0].qty, 10);
    assert.equal(Number(stock.rows[0].avg), 90, 'the moving average is the net cost after the bill discount');

    const [journal] = await journalFor('PURCHASE_INVOICE', 'ia-pi-1');
    assert.ok(journal, 'the bill must write a journal in its own transaction');
    assert.equal(journal.status, 'POSTED');
    assert.equal(journal.branchId, BR);
    const totals = await journalTotals(journal.id);
    assert.equal(totals.debit, 1017);
    assert.equal(totals.credit, 1017);

    const lines = await journalLines(journal.id);
    const inventory = lines.find((line) => line.code === '2030');
    const inputVat = lines.find((line) => line.code === '2210');
    const payable = lines.find((line) => line.code === '5010');
    assert.equal(inventory?.debit, 900, 'inventory is debited at the net bill value');
    assert.equal(inputVat?.debit, 117);
    assert.equal(payable?.credit, 1017, 'AP is credited at the grand total');

    const subledger = await subledgerRows(journal.id);
    assert.equal(subledger.length, 1);
    assert.equal(subledger[0].subledgerType, 'SUPPLIER');
    assert.equal(subledger[0].partyName, 'IA Supplier');
    assert.equal(subledger[0].credit, 1017);

    const audit = await pool!.query(
      "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'CREATE_PURCHASE_INVOICE' AND details LIKE '%IA-PI-1%'"
    );
    assert.equal(Number(audit.rows[0].n), 1, 'the create audit row commits with the bill');
  });

  test('a sales invoice posts AR / revenue / output VAT and COGS at weighted-average cost', async () => {
    const res = await post('/api/sales-invoices', {
      id: 'ia-si-1',
      invoiceNumber: 'INV-2083-IA-SI-1',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine({ quantity: 2, unitPrice: 150 })],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.grandTotal, 339, 'the existing response body is unchanged');

    const stock = await pool!.query(
      "SELECT quantity_on_hand::int AS qty, average_cost::numeric AS avg FROM inventory_stock WHERE product_id = $1 AND branch_id = $2",
      [PRODUCT, BR]
    );
    assert.equal(stock.rows[0].qty, 8);
    assert.equal(Number(stock.rows[0].avg), 90);

    const [journal] = await journalFor('SALES_INVOICE', 'ia-si-1');
    assert.ok(journal, 'the invoice must write a journal in its own transaction');
    assert.equal(journal.status, 'POSTED');
    assert.equal(journal.branchId, BR);
    const totals = await journalTotals(journal.id);
    assert.equal(totals.debit, 519, 'AR 339 + COGS 180');
    assert.equal(totals.credit, 519, 'revenue 300 + VAT 39 + inventory 180');

    const lines = await journalLines(journal.id);
    assert.equal(lines.find((line) => line.code === '2110')?.debit, 339);
    assert.equal(lines.find((line) => line.code === '6010')?.credit, 300);
    assert.equal(lines.find((line) => line.code === '5210')?.credit, 39);
    assert.equal(lines.find((line) => line.code === '7000')?.debit, 180, '2 × 90 weighted average');
    assert.equal(lines.find((line) => line.code === '2030')?.credit, 180);

    const subledger = await subledgerRows(journal.id);
    assert.equal(subledger.length, 1);
    assert.equal(subledger[0].subledgerType, 'CUSTOMER');
    assert.equal(subledger[0].partyId, 'ia-customer');
    assert.equal(subledger[0].debit, 339);

    const reconciled = await reconcile(arAccountId);
    assert.equal(reconciled.glBalance, 339);
    assert.equal(reconciled.subledgerBalance, 339);
    assert.equal(reconciled.difference, 0);
    assert.equal(reconciled.status, 'RECONCILED');

    const audit = await pool!.query(
      "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'CREATE_SALES_INVOICE' AND details LIKE '%IA-SI-1%'"
    );
    assert.equal(Number(audit.rows[0].n), 1, 'the create audit row commits with the invoice');
  });

  test('voiding the sales invoice posts a linked contra journal and zeroes the control account', async () => {
    const res = await post('/api/sales-invoices/ia-si-1/cancel', { reason: 'IA reversal test' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.status, 'CANCELLED');

    const originals = await journalFor('SALES_INVOICE', 'ia-si-1');
    const reversals = await journalFor('SALES_INVOICE_REVERSAL', 'ia-si-1');
    assert.equal(originals.length, 1);
    assert.equal(reversals.length, 1);
    assert.equal(originals[0].status, 'POSTED', 'the original rows stay for the audit trail');
    assert.equal(reversals[0].status, 'POSTED');
    assert.equal(reversals[0].reversalOfId, originals[0].id);

    const originalLines = await journalLines(originals[0].id);
    const reversalLines = await journalLines(reversals[0].id);
    assert.equal(reversalLines.length, originalLines.length);
    const ar = reversalLines.find((line) => line.code === '2110');
    assert.equal(ar?.credit, 339, 'the contra journal swaps debit and credit');
    assert.equal(reversalLines.find((line) => line.code === '7000')?.credit, 180);

    const reversalSubledger = await subledgerRows(reversals[0].id);
    assert.equal(reversalSubledger[0].subledgerType, 'CUSTOMER');
    assert.equal(reversalSubledger[0].partyId, 'ia-customer');
    assert.equal(reversalSubledger[0].credit, 339);

    const reconciled = await reconcile(arAccountId);
    assert.equal(reconciled.glBalance, 0);
    assert.equal(reconciled.subledgerBalance, 0);
    assert.equal(reconciled.difference, 0);
    assert.equal(reconciled.status, 'RECONCILED');

    const stock = await pool!.query(
      "SELECT quantity_on_hand::int AS qty FROM inventory_stock WHERE product_id = $1 AND branch_id = $2",
      [PRODUCT, BR]
    );
    assert.equal(stock.rows[0].qty, 10, 'the void restored every sold unit');
  });

  test('deleting the purchase bill reverses its journal and rewinds the average cost', async () => {
    const res = await del('/api/purchase-invoices/ia-pi-1');
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const originals = await journalFor('PURCHASE_INVOICE', 'ia-pi-1');
    const reversals = await journalFor('PURCHASE_INVOICE_REVERSAL', 'ia-pi-1');
    assert.equal(originals.length, 1);
    assert.equal(reversals.length, 1);
    assert.equal(reversals[0].reversalOfId, originals[0].id);

    const stock = await pool!.query(
      "SELECT quantity_on_hand::int AS qty, average_cost::numeric AS avg FROM inventory_stock WHERE product_id = $1 AND branch_id = $2",
      [PRODUCT, BR]
    );
    assert.equal(stock.rows[0].qty, 0);
    assert.equal(Number(stock.rows[0].avg), 0, 'the last removal resets the average instead of keeping a stale cost');

    const inventoryBalance = await pool!.query(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0)::numeric AS balance
         FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id
        WHERE a.code = '2030' AND l.branch_id = $1`,
      [BR]
    );
    assert.equal(Number(inventoryBalance.rows[0].balance), 0);

    const ap = await pool!.query("SELECT id FROM gl_accounts WHERE posting_role = 'AP_CONTROL' AND is_active = TRUE LIMIT 1");
    const reconciled = await reconcile(ap.rows[0].id);
    assert.equal(reconciled.glBalance, 0);
    assert.equal(reconciled.subledgerBalance, 0);
    assert.equal(reconciled.difference, 0);
  });

  test('a missing posting default refuses the posting and names every missing role', async () => {
    // A fake client returning no accounts isolates the configuration refusal:
    // it must happen before any journal/line write, not be a silent skip.
    const emptyChart = { query: async () => ({ rows: [] }) };
    await assert.rejects(
      postSalesInvoiceLedger(emptyChart as any, {
        invoice: {
          id: 'ia-no-chart',
          invoiceNumber: 'PI-2083-IA-NO-CHART',
          branchId: BR,
          invoiceDateAD: today,
          grandTotal: 100,
          vatAmount: 13,
        },
        cogs: [],
      }),
      /no active account has the AR_CONTROL, SALES, TAX_OUTPUT, COGS, INVENTORY posting default/
    );
  });

  test('a posting failure after the document writes rolls the invoice, stock, journal and audit back together', async () => {
    const res = await post('/api/sales-invoices', {
      id: 'ia-si-fail',
      invoiceNumber: 'INV-2083-IA-SI-FAIL',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({
        productId: FAIL_PRODUCT,
        productName: 'IA Ledger-Limit Router',
        sku: 'IA-FAIL-SKU',
        quantity: 1000,
        unitPrice: 200_000_000,
      })],
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.match(String(res.json?.message), /ledger limit/i);

    const invoice = await pool!.query("SELECT count(*)::int AS n FROM sales_invoices WHERE id = 'ia-si-fail'");
    assert.equal(Number(invoice.rows[0].n), 0, 'no half-written invoice may survive');
    const stock = await pool!.query(
      "SELECT quantity_on_hand::int AS qty FROM inventory_stock WHERE product_id = $1 AND branch_id = $2",
      [FAIL_PRODUCT, BR]
    );
    assert.equal(stock.rows[0].qty, 1000, 'the deducted stock was rolled back');
    const journal = await pool!.query("SELECT count(*)::int AS n FROM gl_journals WHERE source_id = 'ia-si-fail'");
    assert.equal(Number(journal.rows[0].n), 0, 'no journal may survive');
    const audit = await pool!.query("SELECT count(*)::int AS n FROM audit_logs WHERE details LIKE '%IA-SI-FAIL%'");
    assert.equal(Number(audit.rows[0].n), 0, 'no audit row may claim the refused invoice was created');
  });
  test('a cash purchase settles the bill with a vendor payment in the same transaction', async () => {
    const res = await post('/api/purchase-invoices', {
      id: 'ia-pi-cash',
      invoiceNumber: 'PI-2083-IA-CASH',
      branchId: BR,
      invoiceDateAD: today,
      supplierName: 'IA Supplier',
      paymentMethod: 'CASH',
      amountPaid: 226,
      items: [invoiceLine({ quantity: 2, unitPrice: 100 })],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.paymentStatus, 'PAID', 'the response carries the settled state');
    assert.equal(Number(res.json.amountPaid), 226);

    const inv = (
      await pool!.query(
        `SELECT amount_paid::numeric AS paid, payment_status, payment_method
           FROM purchase_invoices WHERE id = 'ia-pi-cash'`
      )
    ).rows[0];
    assert.equal(Number(inv.paid), 226);
    assert.equal(inv.payment_status, 'PAID');
    assert.equal(inv.payment_method, 'CASH');

    const payment = (
      await pool!.query(
        `SELECT id, amount::numeric AS amount, payment_method
           FROM vendor_payments WHERE invoice_id = 'ia-pi-cash'`
      )
    ).rows[0];
    assert.ok(payment, 'the counter payment is its own document, not a hidden flag');
    assert.equal(Number(payment.amount), 226);
    assert.equal(payment.payment_method, 'CASH');

    const [paymentJournal] = await journalFor('VENDOR_PAYMENT', payment.id);
    assert.ok(paymentJournal, 'the payment posts AP / cash');
    const lines = await journalLines(paymentJournal.id);
    const payable = lines.find((line) => line.code === '5010');
    const cash = lines.find((line) => line.credit === 226 && line.debit === 0);
    assert.equal(payable?.debit, 226, 'AP is debited by the settled amount');
    assert.ok(cash, 'cash is credited for the same amount');
    const totals = await journalTotals(paymentJournal.id);
    assert.equal(totals.debit, 226);
    assert.equal(totals.credit, 226);
  });

  test('refuses to settle a cash purchase for more than the bill total', async () => {
    const res = await post('/api/purchase-invoices', {
      id: 'ia-pi-cash-over',
      invoiceNumber: 'PI-2083-IA-CASH-OVER',
      branchId: BR,
      invoiceDateAD: today,
      supplierName: 'IA Supplier',
      paymentMethod: 'CASH',
      amountPaid: 9999,
      items: [invoiceLine({ quantity: 2, unitPrice: 100 })],
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.match(res.json.message, /cannot be more than the bill total/);
    const rows = await pool!.query(
      "SELECT count(*)::int AS n FROM purchase_invoices WHERE id = 'ia-pi-cash-over'"
    );
    assert.equal(Number(rows.rows[0].n), 0, 'a refused overpayment writes nothing');
  });

  test('a mixed telecom + router invoice posts TSC to its own account and keeps VAT clean', async () => {
    // One plan (1000 net) and one router (500 net): the statutory cascade is
    // 100 TSC and 143 VAT on the plan, 65 VAT on the router — 1243 + 565 = 1808.
    for (const [id, sku, name, category] of [
      ['ia-tsc-plan', 'IA-TSC-PLAN', '100 Mbps Home Plan', 'TELECOM_SERVICE'],
      ['ia-tsc-router', 'IA-TSC-ROUTER', 'IA TSC Router', 'STANDARD_VAT'],
    ]) {
      await pool!.query(
        `INSERT INTO products
          (id, name, sku, category, product_group, unit, cost_price, selling_price,
           requires_serial_tracking, tracking_type, tax_category)
         VALUES ($1, $2, $3, 'ISP Service', 'Product Item', 'Pcs', 50, 100, FALSE, 'QUANTITY_ONLY', $4)
         ON CONFLICT (id) DO NOTHING`,
        [id, name, sku, category]
      );
      await pool!.query(
        `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
         VALUES ('stk-' || $1, $1, $2, 20, 50, 1)
         ON CONFLICT (id) DO NOTHING`,
        [id, BR]
      );
    }

    const res = await post('/api/sales-invoices', {
      id: 'ia-si-tsc',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [
        invoiceLine({
          productId: 'ia-tsc-plan',
          productName: '100 Mbps Home Plan',
          sku: 'IA-TSC-PLAN',
          unitPrice: 1000,
          taxCategory: 'TELECOM_SERVICE',
        }),
        invoiceLine({
          productId: 'ia-tsc-router',
          productName: 'IA TSC Router',
          sku: 'IA-TSC-ROUTER',
          unitPrice: 500,
          taxCategory: 'STANDARD_VAT',
        }),
      ],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.tscAmount, 100, '1000 net → 100 TSC');
    assert.equal(res.json.vatAmount, 208, '143 VAT on net + TSC, plus 65 on the router');
    assert.equal(res.json.grandTotal, 1808);

    const stored = (
      await pool!.query(
        `SELECT vat_amount::numeric AS vat, tsc_amount::numeric AS tsc
           FROM sales_invoices WHERE id = 'ia-si-tsc'`
      )
    ).rows[0];
    assert.equal(Number(stored.tsc), 100);
    assert.equal(Number(stored.vat), 208, 'TSC never lands in the VAT column');

    const [journal] = await journalFor('SALES_INVOICE', 'ia-si-tsc');
    assert.ok(journal, 'the invoice posts a journal');
    const legs = (
      await pool!.query(
        `SELECT a.posting_role AS role, l.debit::numeric AS debit, l.credit::numeric AS credit
           FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id
          WHERE l.journal_id = $1`,
        [journal.id]
      )
    ).rows.map((entry: any) => ({ ...entry, debit: Number(entry.debit), credit: Number(entry.credit) }));
    const byRole = new Map(legs.map((leg: any) => [leg.role, leg]));
    assert.equal(byRole.get('AR_CONTROL').debit, 1808);
    assert.equal(byRole.get('SALES').credit, 1500);
    assert.equal(byRole.get('TSC_PAYABLE').credit, 100);
    assert.equal(byRole.get('TAX_OUTPUT').credit, 208);
    const totals = await journalTotals(journal.id);
    assert.equal(totals.debit, totals.credit, 'the journal balances');

    // The VAT return reports `vat_amount`: our document contributes 208, not 308.
    const vatReturn = await get(`/api/accounting/vat-return?periodKey=${today.slice(0, 7)}&branchId=${BR}`);
    assert.equal(vatReturn.status, 200, JSON.stringify(vatReturn.json));
    const annex = (vatReturn.json.annex?.rows || []).find(
      (row: any) => row.docNumber === res.json.invoiceNumber
    );
    assert.ok(annex, 'the invoice appears in the VAT return annex');
    assert.equal(annex.vat, 208, 'the VAT return excludes TSC');
    assert.equal(annex.taxable, 1500);
    assert.equal(annex.total, 1808);

    // The TSC register reads the other column and splits telecom from equipment.
    const register = await get(
      `/api/accounting/tsc-register?fromAD=${today}&toAD=${today}&branchId=${BR}`
    );
    assert.equal(register.status, 200, JSON.stringify(register.json));
    assert.equal(register.json.totals.tsc, 100);
    assert.equal(register.json.totals.vat, 208);
    assert.equal(register.json.totals.telecomRevenue, 1000);
    assert.equal(register.json.totals.equipmentRevenue, 500);
    assert.equal(register.json.rows.length, 1);
    assert.match(register.json.rows[0].filingDueBS, /^\d{4}-\d{2}-25$/);
  });

  const money = (value: number) => Number(value.toFixed(2));
  const registerTotals = async () => {
    const res = await get(`/api/accounting/tsc-register?fromAD=${today}&toAD=${today}&branchId=${BR}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.totals;
  };
  const creditLine = (overrides: Record<string, any> = {}) => ({
    productId: 'ia-tsc-plan',
    productName: '100 Mbps Home Plan',
    sku: 'IA-TSC-PLAN',
    unit: 'Pcs',
    quantity: 1,
    unitPrice: 1000,
    ...overrides,
  });

  test('a full credit note on a TSC invoice reverses exactly 100 TSC and 143 VAT', async () => {
    const invoice = await post('/api/sales-invoices', {
      id: 'ia-si-tsc-full',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine({
        productId: 'ia-tsc-plan',
        productName: '100 Mbps Home Plan',
        sku: 'IA-TSC-PLAN',
        unitPrice: 1000,
        taxCategory: 'TELECOM_SERVICE',
      })],
    });
    assert.equal(invoice.status, 201, JSON.stringify(invoice.json));
    assert.equal(invoice.json.tscAmount, 100);
    assert.equal(invoice.json.vatAmount, 143);
    assert.equal(invoice.json.grandTotal, 1243);

    const before = await registerTotals();

    // The caller sends no tax category: the credit inherits it from the invoice.
    const credit = await post('/api/sales-returns', {
      id: 'ia-sr-tsc-full',
      originalInvoiceId: 'ia-si-tsc-full',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      returnDateAD: today,
      reason: 'OTHER',
      restockable: false,
      items: [creditLine()],
    });
    assert.equal(credit.status, 201, JSON.stringify(credit.json));
    assert.equal(credit.json.tscAmount, 100, 'the invoice category is inherited');
    assert.equal(credit.json.vatAmount, 143, 'VAT is rounded on net + TSC');
    assert.equal(credit.json.grandTotal, 1243);

    const stored = (
      await pool!.query(
        `SELECT vat_amount::numeric AS vat, tsc_amount::numeric AS tsc, grand_total::numeric AS total
           FROM sales_returns WHERE id = 'ia-sr-tsc-full'`
      )
    ).rows[0];
    assert.equal(Number(stored.tsc), 100);
    assert.equal(Number(stored.vat), 143);
    assert.equal(Number(stored.total), 1243);

    const [journal] = await journalFor('SALES_RETURN', 'ia-sr-tsc-full');
    assert.ok(journal, 'the credit note posts a journal');
    const legs = (
      await pool!.query(
        `SELECT a.posting_role AS role, l.debit::numeric AS debit, l.credit::numeric AS credit
           FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id
          WHERE l.journal_id = $1`,
        [journal.id]
      )
    ).rows.map((entry: any) => ({ ...entry, debit: Number(entry.debit), credit: Number(entry.credit) }));
    const byRole = new Map(legs.map((leg: any) => [leg.role, leg]));
    assert.equal(byRole.get('SALES_RETURNS').debit, 1000);
    assert.equal(byRole.get('TSC_PAYABLE').debit, 100, 'the TSC leg is debited, mirroring the invoice credit');
    assert.equal(byRole.get('TAX_OUTPUT').debit, 143);
    assert.equal(byRole.get('AR_CONTROL').credit, 1243);

    // The VAT return reports both documents and they net to zero.
    const vatReturn = await get(`/api/accounting/vat-return?periodKey=${today.slice(0, 7)}&branchId=${BR}`);
    assert.equal(vatReturn.status, 200, JSON.stringify(vatReturn.json));
    const pair = (vatReturn.json.annex?.rows || []).filter(
      (row: any) => row.docNumber === invoice.json.invoiceNumber || row.docNumber === credit.json.returnNumber
    );
    assert.equal(pair.length, 2, 'the invoice and its credit both appear');
    assert.equal(money(pair.reduce((sum: number, row: any) => sum + row.vat * row.sign, 0)), 0, 'VAT nets to zero');
    assert.equal(money(pair.reduce((sum: number, row: any) => sum + row.taxable * row.sign, 0)), 0);
    assert.equal(money(pair.reduce((sum: number, row: any) => sum + row.total * row.sign, 0)), 0);

    // The TSC register reports the netted revenue and TSC for the month.
    const after = await registerTotals();
    assert.equal(money(after.tsc - before.tsc), -100);
    assert.equal(money(after.telecomRevenue - before.telecomRevenue), -1000);
    assert.equal(money(after.vat - before.vat), -143);
  });

  test('a partial TSC credit reverses pro-rata on the same cascade', async () => {
    const invoice = await post('/api/sales-invoices', {
      id: 'ia-si-tsc-partial',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine({
        productId: 'ia-tsc-plan',
        productName: '100 Mbps Home Plan',
        sku: 'IA-TSC-PLAN',
        quantity: 4,
        unitPrice: 250,
        taxCategory: 'TELECOM_SERVICE',
      })],
    });
    assert.equal(invoice.status, 201, JSON.stringify(invoice.json));
    const before = await registerTotals();

    // Return 1 of 4 units at the invoice unit price: 25 TSC, 35.75 VAT
    // (13% of 275), 310.75 total.
    const credit = await post('/api/sales-returns', {
      id: 'ia-sr-tsc-partial',
      originalInvoiceId: 'ia-si-tsc-partial',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      returnDateAD: today,
      reason: 'OTHER',
      restockable: false,
      items: [creditLine({ unitPrice: 250 })],
    });
    assert.equal(credit.status, 201, JSON.stringify(credit.json));
    assert.equal(credit.json.tscAmount, 25);
    assert.equal(credit.json.vatAmount, 35.75);
    assert.equal(credit.json.grandTotal, 310.75);

    const after = await registerTotals();
    assert.equal(money(after.tsc - before.tsc), -25);
    assert.equal(money(after.telecomRevenue - before.telecomRevenue), -250);
  });

  test('a mixed service + router invoice is credited in full, TSC and VAT together', async () => {
    const credit = await post('/api/sales-returns', {
      id: 'ia-sr-tsc-mixed',
      originalInvoiceId: 'ia-si-tsc',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      returnDateAD: today,
      reason: 'OTHER',
      restockable: false,
      items: [
        creditLine(),
        creditLine({
          productId: 'ia-tsc-router',
          productName: 'IA TSC Router',
          sku: 'IA-TSC-ROUTER',
          unitPrice: 500,
        }),
      ],
    });
    assert.equal(credit.status, 201, JSON.stringify(credit.json));
    assert.equal(credit.json.tscAmount, 100);
    assert.equal(credit.json.vatAmount, 208);
    assert.equal(credit.json.grandTotal, 1808);

    const [journal] = await journalFor('SALES_RETURN', 'ia-sr-tsc-mixed');
    const roles = (
      await pool!.query(
        `SELECT a.posting_role AS role, l.debit::numeric AS debit
           FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id
          WHERE l.journal_id = $1`,
        [journal.id]
      )
    ).rows.map((entry: any) => ({ role: entry.role, debit: Number(entry.debit) }));
    const byRole = new Map(roles.map((entry: any) => [entry.role, entry.debit]));
    assert.equal(byRole.get('SALES_RETURNS'), 1500);
    assert.equal(byRole.get('TSC_PAYABLE'), 100);
    assert.equal(byRole.get('TAX_OUTPUT'), 208);
  });

  test('STANDARD_VAT and EXEMPT returns reverse only what they charged', async () => {
    const routerInvoice = await post('/api/sales-invoices', {
      id: 'ia-si-tsc-goods',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine({
        productId: 'ia-tsc-router',
        productName: 'IA TSC Router',
        sku: 'IA-TSC-ROUTER',
        unitPrice: 500,
        taxCategory: 'STANDARD_VAT',
      })],
    });
    assert.equal(routerInvoice.status, 201, JSON.stringify(routerInvoice.json));
    const routerCredit = await post('/api/sales-returns', {
      id: 'ia-sr-tsc-goods',
      originalInvoiceId: 'ia-si-tsc-goods',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      returnDateAD: today,
      reason: 'OTHER',
      restockable: false,
      items: [creditLine({
        productId: 'ia-tsc-router',
        productName: 'IA TSC Router',
        sku: 'IA-TSC-ROUTER',
        unitPrice: 500,
      })],
    });
    assert.equal(routerCredit.status, 201, JSON.stringify(routerCredit.json));
    assert.equal(routerCredit.json.tscAmount, 0, 'goods carry no TSC');
    assert.equal(routerCredit.json.vatAmount, 65);
    assert.equal(routerCredit.json.grandTotal, 565);
    const [goodsJournal] = await journalFor('SALES_RETURN', 'ia-sr-tsc-goods');
    const goodsLegs = (
      await pool!.query(
        `SELECT a.posting_role AS role, l.debit::numeric AS debit
           FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id
          WHERE l.journal_id = $1`,
        [goodsJournal.id]
      )
    ).rows.map((entry: any) => ({ role: entry.role, debit: Number(entry.debit) }));
    const goodsByRole = new Map(goodsLegs.map((entry: any) => [entry.role, entry.debit]));
    assert.equal(goodsByRole.get('TAX_OUTPUT'), 65);
    assert.equal(goodsByRole.get('TSC_PAYABLE'), undefined, 'a goods-only credit has no TSC leg');

    // Exempt product: neither TSC nor VAT.
    await pool!.query(
      `INSERT INTO products
        (id, name, sku, category, product_group, unit, cost_price, selling_price,
         requires_serial_tracking, tracking_type, tax_category)
       VALUES ('ia-tsc-exempt', 'IA Exempt Item', 'IA-TSC-EXEMPT', 'Other', 'Product Item', 'Pcs', 10, 20, FALSE, 'QUANTITY_ONLY', 'EXEMPT')
       ON CONFLICT (id) DO NOTHING`
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
       VALUES ('stk-ia-tsc-exempt', 'ia-tsc-exempt', $1, 5, 10, 1)
       ON CONFLICT (id) DO NOTHING`,
      [BR]
    );
    const exemptInvoice = await post('/api/sales-invoices', {
      id: 'ia-si-tsc-exempt',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      invoiceDateAD: today,
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine({
        productId: 'ia-tsc-exempt',
        productName: 'IA Exempt Item',
        sku: 'IA-TSC-EXEMPT',
        unitPrice: 300,
        taxRate: 0,
        isTaxExempt: true,
        taxCategory: 'EXEMPT',
      })],
    });
    assert.equal(exemptInvoice.status, 201, JSON.stringify(exemptInvoice.json));
    const exemptCredit = await post('/api/sales-returns', {
      id: 'ia-sr-tsc-exempt',
      originalInvoiceId: 'ia-si-tsc-exempt',
      customerId: 'ia-customer',
      customerName: 'IA Customer',
      branchId: BR,
      returnDateAD: today,
      reason: 'OTHER',
      restockable: false,
      items: [creditLine({
        productId: 'ia-tsc-exempt',
        productName: 'IA Exempt Item',
        sku: 'IA-TSC-EXEMPT',
        unitPrice: 300,
      })],
    });
    assert.equal(exemptCredit.status, 201, JSON.stringify(exemptCredit.json));
    assert.equal(exemptCredit.json.tscAmount, 0);
    assert.equal(exemptCredit.json.vatAmount, 0);
    assert.equal(exemptCredit.json.grandTotal, 300);
    const [exemptJournal] = await journalFor('SALES_RETURN', 'ia-sr-tsc-exempt');
    const exemptLegs = (
      await pool!.query(
        `SELECT a.posting_role AS role, l.debit::numeric AS debit, l.credit::numeric AS credit
           FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id
          WHERE l.journal_id = $1`,
        [exemptJournal.id]
      )
    ).rows.map((entry: any) => ({ ...entry, debit: Number(entry.debit), credit: Number(entry.credit) }));
    const exemptByRole = new Map(exemptLegs.map((entry: any) => [entry.role, entry]));
    assert.equal(exemptByRole.get('SALES_RETURNS').debit, 300);
    assert.equal(exemptByRole.get('AR_CONTROL').credit, 300);
    assert.equal(exemptByRole.get('TAX_OUTPUT'), undefined, 'an exempt credit reverses no VAT');
    assert.equal(exemptByRole.get('TSC_PAYABLE'), undefined, 'an exempt credit reverses no TSC');
  });

});
