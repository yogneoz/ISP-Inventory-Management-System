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
import { resolveNarrationTemplate } from '../server/src/services/narrationTemplate.service';
import { ensureReferenceData, todayAd } from './fixtures/referenceData';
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
const TYPES = ['SALE', 'PURCHASE', 'PAYROLL', 'CASH', 'TRANSFER'];
const TEMPLATES: Record<string, string> = {
  SALE: 'Sales invoice {invoice} for {customer}',
  PURCHASE: 'Purchase invoice {invoice} from {supplier}',
  PAYROLL: 'Payroll posting for {period}',
  CASH: 'Daily cash close for {branch} on {date}',
  TRANSFER: 'Stock transfer {tracking} from {source} to {destination}',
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
});
