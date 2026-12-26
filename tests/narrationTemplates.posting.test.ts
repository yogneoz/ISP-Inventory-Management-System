/**
 * Narration templates in the posting flows — real PostgreSQL.
 *
 * A posting flow resolves the active template for its transaction type, fills
 * the placeholders with the document's real values, and saves the final text.
 * The journal (or the cash-close record, which posts no journal) stores that
 * text, never the template id. The test runs inside one transaction that is
 * rolled back, so it leaves no rows behind.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  hasUnfilledNarrationPlaceholder,
  renderNarrationTemplate,
} from '../shared/narrationTemplate';
import {
  resolveNarrationTemplate,
  runWithNarrationWarnings,
} from '../server/src/services/narrationTemplate.service';
import { ensureBsDayRecords, ensureReferenceData, todayAd } from './fixtures/referenceData';
import {
  postPurchaseInvoiceLedger,
  postSalesInvoiceLedger,
} from '../server/src/services/invoicePosting.service';
import { postPayrollRunJournal } from '../server/src/services/payrollPosting.service';
import {
  postTransferDispatchJournal,
  postTransferReceiptJournal,
} from '../server/src/services/transferPosting.service';
import { closeCashDay } from '../server/src/services/cashClose.service';
import {
  postCustomerReceiptLedger,
  postVendorPaymentLedger,
} from '../server/src/services/paymentPosting.service';
import {
  postPurchaseReturnJournal,
  postSalesReturnJournal,
} from '../server/src/services/returnPosting.service';
import { postChequeClearance } from '../server/src/services/chequePosting.service';
import { postServiceInvoiceLedger } from '../server/src/services/serviceInvoicePosting.service';
import { postCustodyLossJournal } from '../server/src/services/custodyPosting.service';
import { applyStockLevelAdjustment } from '../server/src/services/stockLevelAdjustment.service';
import {
  closeFiscalYear,
  postOpeningBalances,
} from '../server/src/services/accountingClosing.service';
import { postJournal } from '../server/src/services/accounting.service';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({
      connectionString: testDatabaseConnectionString() ?? undefined,
      max: 2,
      connectionTimeoutMillis: 2000,
    });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const BR = 'nrt-test-branch';
const DAY = todayAd();
const FY_ID = 'nrt-fy-2079-80';
const FY_CODE = '2079-80';
const FY_START = '2022-07-17';
const FY_END = '2023-07-16';
const FY_JOURNAL_DATE = '2022-08-01';
const STOCK_PRODUCT = 'nrt-prod-1';
const STOCK_RECORD = 'nrt-stk-1';
const TYPES = [
  'SALE',
  'PURCHASE',
  'PAYROLL',
  'CASH',
  'TRANSFER',
  'CUSTOMER_RECEIPT',
  'VENDOR_PAYMENT',
  'CREDIT_NOTE',
  'DEBIT_NOTE',
  'CHEQUE',
  'SERVICE_INVOICE',
  'CUSTODY',
  'STOCK_ADJUSTMENT',
  'OPENING_BALANCE',
  'CLOSING_ENTRY',
];
const TEMPLATES: Record<string, string> = {
  SALE: 'Sales invoice {invoice} for {customer}',
  PURCHASE: 'Purchase invoice {invoice} from {supplier}',
  PAYROLL: 'Payroll posting for {period}',
  CASH: 'Daily cash close for {branch} on {date}',
  TRANSFER: 'Stock transfer {tracking} from {source} to {destination}',
  CUSTOMER_RECEIPT: 'Receipt {receipt} from {customer} by {method} for {amount}',
  VENDOR_PAYMENT: 'Payment {payment} to {supplier} by {method} for {amount}',
  CREDIT_NOTE: 'Credit note {return} for {customer} worth {amount}',
  DEBIT_NOTE: 'Debit note {return} to {supplier} worth {amount}',
  CHEQUE: 'Cheque {cheque} {direction} for {party} worth {amount}',
  SERVICE_INVOICE: 'Service invoice {invoice} for {customer}',
  CUSTODY: 'Custody loss for {employee} on {product}: {reason}',
  STOCK_ADJUSTMENT: 'Stock adjustment {product} ({quantity}): {reason}',
  OPENING_BALANCE: 'Opening balances for {fiscal_year} at {branch}',
  CLOSING_ENTRY: 'Year-end close {fiscal_year} at {branch}',
};

test('renderNarrationTemplate fills known placeholders and keeps unknown ones', () => {
  assert.equal(
    renderNarrationTemplate('Sales invoice {invoice} for {customer}', {
      invoice: 'INV-1',
      customer: 'ACME',
    }),
    'Sales invoice INV-1 for ACME'
  );
  assert.equal(
    renderNarrationTemplate('Payroll {period} {run}', { period: '2026-11' }),
    'Payroll 2026-11 {run}'
  );
  assert.equal(
    renderNarrationTemplate('Cash close for {branch} on {date}', {
      branch: '   ',
      date: '2026-12-25',
    }),
    'Cash close for {branch} on 2026-12-25'
  );
  assert.equal(hasUnfilledNarrationPlaceholder('Sales invoice INV-1 for ACME'), false);
  assert.equal(hasUnfilledNarrationPlaceholder('Sales invoice INV-1 for {customer}'), true);
});

describe('narration templates in posting flows (real PostgreSQL)', { skip: skipNoDb }, () => {
  let client: pg.PoolClient | null = null;
  const accounts: Record<string, string> = {};

  before(async () => {
    await ensureReferenceData(pool!, DAY);
    client = await pool!.connect();
    await client.query('BEGIN');
    await client.query(
      'UPDATE narration_templates SET active = FALSE WHERE active = TRUE AND transaction_type = ANY($1::varchar[])',
      [TYPES]
    );
    for (const type of TYPES) {
      await client.query(
        'INSERT INTO narration_templates (id, code, text, transaction_type, active, is_demo) VALUES ($1, $2, $3, $4, TRUE, FALSE)',
        ['nrt-' + type.toLowerCase(), 'NRT-' + type, TEMPLATES[type], type]
      );
    }
    await client.query(
      'INSERT INTO branches (id, code, name, location) VALUES ($1, $2, $3, $4)',
      [BR, 'NRT', 'Narration Test Branch', 'Kathmandu']
    );
    // Stock fixture for the STOCK_ADJUSTMENT flow.
    await client.query(
      `INSERT INTO products (id, sku, name, category, product_group, cost_price)
       VALUES ($1, 'NRT-SKU-1', 'Narration Router', 'Devices', 'Product Item', 50)`,
      [STOCK_PRODUCT]
    );
    await client.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost)
       VALUES ($1, $2, $3, 10, 50)`,
      [STOCK_RECORD, STOCK_PRODUCT, BR]
    );
    // Dedicated fiscal year for the OPENING_BALANCE and CLOSING_ENTRY flows.
    await client.query(
      `INSERT INTO fiscal_years (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed, is_demo)
       VALUES ($1, $2, $3, $4, '2079-04-01 BS', '2080-03-32 BS', FALSE, FALSE, FALSE)`,
      [FY_ID, FY_CODE, FY_START, FY_END]
    );
    await ensureBsDayRecords(client, [FY_START, FY_JOURNAL_DATE, FY_END]);
    const accountRows = (
      await client.query(
        `SELECT posting_role AS role, id FROM gl_accounts
          WHERE posting_role IN ('CASH', 'RETAINED_EARNINGS', 'SALES')`
      )
    ).rows as Array<{ role: string; id: string }>;
    for (const row of accountRows) accounts[row.role] = row.id;
    assert.ok(accounts.CASH, 'the default chart must map the CASH role');
    assert.ok(accounts.RETAINED_EARNINGS, 'the default chart must map RETAINED_EARNINGS');
    assert.ok(accounts.SALES, 'the default chart must map the SALES role');
  });

  after(async () => {
    if (client) {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
      client = null;
    }
    if (pool) await pool.end();
  });

  function db(): pg.PoolClient {
    assert.ok(client, 'the test transaction must be open');
    return client;
  }

  async function journalMemo(sourceType: string, sourceId: string): Promise<string> {
    const { rows } = await db().query(
      'SELECT memo FROM gl_journals WHERE source_type = $1 AND source_id = $2',
      [sourceType, sourceId]
    );
    assert.equal(rows.length, 1, 'the flow must post one journal for ' + sourceId);
    return String(rows[0].memo);
  }

  test('resolveNarrationTemplate returns null when a placeholder cannot be filled', async () => {
    const text = await resolveNarrationTemplate(db() as any, 'SALE', { invoice: 'INV-X' });
    assert.equal(text, null);
  });

  test('resolveNarrationTemplate warns when a template is skipped for the default text', async () => {
    let warnings: string[] = [];
    const text = await runWithNarrationWarnings(
      (next) => {
        warnings = next;
      },
      () => resolveNarrationTemplate(db() as any, 'SALE', { invoice: 'INV-X' })
    );
    assert.equal(text, null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /NRT-SALE/);
    assert.match(warnings[0], /\{customer\}/);
    assert.match(warnings[0], /default text/i);
  });

  test('resolveNarrationTemplate stays silent when no template is configured', async () => {
    let warnings: string[] = [];
    const text = await runWithNarrationWarnings(
      (next) => {
        warnings = next;
      },
      () => resolveNarrationTemplate(db() as any, 'EXPENSE', {})
    );
    assert.equal(text, null);
    assert.equal(warnings.length, 0);
  });

  test('a sales invoice journal stores the filled SALE narration', async () => {
    await postSalesInvoiceLedger(db() as any, {
      invoice: {
        id: 'nrt-si-1',
        invoiceNumber: 'INV-NRT-1',
        branchId: BR,
        invoiceDateAD: DAY,
        customerId: 'NRT-CUST',
        customerName: 'Narration Customer',
        grandTotal: 113,
        vatAmount: 13,
      },
      cogs: [],
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('SALES_INVOICE', 'nrt-si-1'),
      'Sales invoice INV-NRT-1 for Narration Customer'
    );
  });

  test('a purchase invoice journal stores the filled PURCHASE narration', async () => {
    await postPurchaseInvoiceLedger(db() as any, {
      invoice: {
        id: 'nrt-pi-1',
        invoiceNumber: 'PI-NRT-1',
        branchId: BR,
        invoiceDateAD: DAY,
        supplierId: 'NRT-SUPP',
        supplierName: 'Narration Supplier',
        grandTotal: 113,
        vatAmount: 13,
      },
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('PURCHASE_INVOICE', 'nrt-pi-1'),
      'Purchase invoice PI-NRT-1 from Narration Supplier'
    );
  });

  test('a payroll run journal stores the filled PAYROLL narration', async () => {
    await postPayrollRunJournal(db() as any, {
      runId: 'nrt-pay-1',
      runNo: 'PR-NRT-1',
      branchId: BR,
      periodKey: '2026-11',
      dateAD: DAY,
      lines: [
        {
          employeeId: 'nrt-emp-1',
          employeeCode: 'EMP-NRT',
          employeeName: 'Narration Employee',
          gross: 1000,
          tds: 0,
          ssf: 0,
          advance: 0,
          loan: 0,
          net: 1000,
        },
      ],
      actor: 'nrt-actor',
    });
    assert.equal(await journalMemo('PAYROLL_RUN', 'nrt-pay-1'), 'Payroll posting for 2026-11');
  });

  test('transfer dispatch and receipt journals store the filled TRANSFER narration', async () => {
    const base = {
      shipmentId: 'nrt-ship-1',
      trackingCode: 'TRK-NRT-1',
      dateAD: DAY,
      sourceBranchId: BR,
      sourceBranchName: 'Narration Source Branch',
      destinationBranchId: 'WH001',
      destinationBranchName: 'Narration Destination Branch',
      actor: 'nrt-actor',
      lines: [{ productId: 'nrt-prod-1', quantity: 2, unitCost: 50 }],
    };
    await postTransferDispatchJournal(db() as any, base);
    await postTransferReceiptJournal(db() as any, base);
    const expected =
      'Stock transfer TRK-NRT-1 from Narration Source Branch to Narration Destination Branch';
    assert.equal(await journalMemo('TRANSFER_OUT', 'nrt-ship-1'), expected);
    assert.equal(await journalMemo('TRANSFER_IN', 'nrt-ship-1'), expected);
  });

  test('a daily cash close stores the filled CASH narration', async () => {
    const close = await closeCashDay(db() as any, {
      branchId: BR,
      dateAD: DAY,
      countedClosing: 0,
      actor: 'nrt-actor',
    });
    const expected = 'Daily cash close for Narration Test Branch on ' + DAY;
    assert.equal(close.narration, expected);
    const { rows } = await db().query(
      'SELECT narration FROM daily_cash_closes WHERE id = $1',
      [close.id]
    );
    assert.equal(rows[0]?.narration, expected);
  });

  test('a customer receipt journal stores the filled CUSTOMER_RECEIPT narration', async () => {
    await postCustomerReceiptLedger(db() as any, {
      receipt: {
        id: 'nrt-cr-1',
        paymentNumber: 'CR-NRT-1',
        branchId: BR,
        paymentDateAD: DAY,
        amount: 113,
        paymentMethod: 'CASH',
        customerId: 'NRT-CUST',
        customerName: 'Narration Customer',
      },
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('CUSTOMER_PAYMENT', 'nrt-cr-1'),
      'Receipt CR-NRT-1 from Narration Customer by CASH for 113.00'
    );
  });

  test('a vendor payment journal stores the filled VENDOR_PAYMENT narration', async () => {
    await postVendorPaymentLedger(db() as any, {
      payment: {
        id: 'nrt-vp-1',
        paymentNumber: 'CP-NRT-1',
        branchId: BR,
        paymentDateAD: DAY,
        amount: 113,
        paymentMethod: 'BANK',
        supplierId: 'NRT-SUPP',
        supplierName: 'Narration Supplier',
      },
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('VENDOR_PAYMENT', 'nrt-vp-1'),
      'Payment CP-NRT-1 to Narration Supplier by BANK for 113.00'
    );
  });

  test('a sales return journal stores the filled CREDIT_NOTE narration', async () => {
    await postSalesReturnJournal(db() as any, {
      ret: {
        id: 'nrt-sr-1',
        returnNumber: 'SR-NRT-1',
        branchId: BR,
        returnDateAD: DAY,
        customerId: 'NRT-CUST',
        customerName: 'Narration Customer',
        grandTotal: 113,
        vatAmount: 13,
      },
      cogs: [],
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('SALES_RETURN', 'nrt-sr-1'),
      'Credit note SR-NRT-1 for Narration Customer worth 113.00'
    );
  });

  test('a purchase return journal stores the filled DEBIT_NOTE narration', async () => {
    await postPurchaseReturnJournal(db() as any, {
      ret: {
        id: 'nrt-pr-1',
        returnNumber: 'PR-NRT-1',
        branchId: BR,
        returnDateAD: DAY,
        supplierId: 'NRT-SUPP',
        supplierName: 'Narration Supplier',
        grandTotal: 113,
        vatAmount: 13,
      },
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('PURCHASE_RETURN', 'nrt-pr-1'),
      'Debit note PR-NRT-1 to Narration Supplier worth 113.00'
    );
  });

  test('a cleared cheque journal stores the filled CHEQUE narration', async () => {
    await postChequeClearance(db() as any, {
      instrument: {
        id: 'nrt-chq-1',
        branchId: BR,
        chequeNo: 'CHQ-NRT-1',
        direction: 'RECEIVED',
        party: 'Narration Cheque Party',
        amount: 113,
      },
      postingDateAD: DAY,
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('CHEQUE_INSTRUMENT', 'nrt-chq-1'),
      'Cheque CHQ-NRT-1 received for Narration Cheque Party worth 113.00'
    );
  });

  test('a service invoice journal stores the filled SERVICE_INVOICE narration', async () => {
    await postServiceInvoiceLedger(db() as any, {
      invoice: {
        id: 'nrt-sinv-1',
        invoiceNumber: 'SINV-NRT-1',
        branchId: BR,
        invoiceDateAD: DAY,
        customerId: 'NRT-CUST',
        customerName: 'Narration Customer',
        subtotal: 100,
        taxAmount: 13,
        total: 113,
      },
      actor: 'nrt-actor',
    });
    assert.equal(
      await journalMemo('SERVICE_INVOICE', 'nrt-sinv-1'),
      'Service invoice SINV-NRT-1 for Narration Customer'
    );
  });

  test('a custody loss journal stores the filled CUSTODY narration', async () => {
    await postCustodyLossJournal(db() as any, {
      branchId: BR,
      journalDateAD: DAY,
      sourceId: 'movement:nrt-custody-1',
      memo: 'Custody write-off fallback',
      value: 50,
      actor: 'nrt-actor',
      employeeId: 'EMP-NRT',
      productId: 'PRD-NRT',
      reason: 'Damaged in field',
    });
    assert.equal(
      await journalMemo('CUSTODY_LOSS', 'movement:nrt-custody-1'),
      'Custody loss for EMP-NRT on PRD-NRT: Damaged in field'
    );
  });

  test('a stock adjustment journal stores the filled STOCK_ADJUSTMENT narration', async () => {
    const result = await applyStockLevelAdjustment(db() as any, {
      stockId: STOCK_RECORD,
      quantityOnHand: 8,
      reason: 'Cycle count correction',
      actor: 'nrt-actor',
      actorName: 'Narration Actor',
      journalDateAD: DAY,
      timestampBS: '2083-09-10',
      product: { id: STOCK_PRODUCT, sku: 'NRT-SKU-1', name: 'Narration Router', costPrice: 50 },
    });
    assert.equal(
      await journalMemo('STOCK_ADJUSTMENT', result.adjustmentId),
      'Stock adjustment Narration Router (-2): Cycle count correction'
    );
  });

  test('an opening balance journal stores the filled OPENING_BALANCE narration', async () => {
    await postOpeningBalances(db() as any, {
      branchId: BR,
      sourceKey: 'gl',
      fiscalYearId: FY_ID,
      actor: 'nrt-actor',
      lines: [
        { accountId: accounts.CASH, debit: 25, credit: 0 },
        { accountId: accounts.RETAINED_EARNINGS, debit: 0, credit: 25 },
      ],
    });
    assert.equal(
      await journalMemo('OPENING_BALANCE', `gl-opening:${BR}:${FY_ID}`),
      'Opening balances for 2079-80 at ' + BR
    );
  });

  test('a year-end close journal stores the filled CLOSING_ENTRY narration', async () => {
    await postJournal(db() as any, {
      journalDateAD: FY_JOURNAL_DATE,
      branchId: BR,
      memo: 'Narration close fixture journal',
      sourceType: 'MANUAL_JOURNAL',
      sourceId: 'nrt-close-fixture-1',
      lines: [
        { accountId: accounts.CASH, debit: 40, credit: 0 },
        { accountId: accounts.SALES, debit: 0, credit: 40 },
      ],
      actor: 'nrt-actor',
    });
    const result = await closeFiscalYear(db() as any, {
      fiscalYearId: FY_ID,
      actor: 'nrt-actor',
    });
    assert.ok(result.journalCount >= 1, 'the close must post a journal for the open P&L');
    assert.equal(
      await journalMemo('YEAR_END_CLOSE', FY_ID),
      'Year-end close 2079-80 at ' + BR
    );
  });
});
