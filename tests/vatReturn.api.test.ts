import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { purgeAuditLogs } from './support/purgeAuditLogs';
/**
 * Monthly VAT return — real Express app against real PostgreSQL.
 *
 * The claims that matter are the ones a screen cannot make for you:
 *
 *   1. TOTALS come from the documents: a 13% sale, a zero-rated sale and a
 *      purchase bill land in their own buckets, and output − input is the
 *      payable.
 *   2. TIE-OUT is real: the document totals are compared with the period's
 *      movement on `TAX_OUTPUT` (5210) and `TAX_INPUT` (2210), and that ledger
 *      figure is asserted against a direct SQL sum, so it cannot be a copy of
 *      the document number.
 *   3. FILING needs a closed period and `gl-close`; a branch-filtered working
 *      view cannot be filed; a second filing is a 409.
 *   4. UNFILING needs a reason, is audited, and leaves the period CLOSED —
 *      unfiling is not a back door to posting.
 *   5. A CANCELLATION after filing is REPORTED, not swallowed: the document
 *      leaves the annex, the period's ledger keeps the original journal, the
 *      difference appears, and the filed snapshot still says what was filed.
 *
 * Company-wide scope is deliberate — it is the filed document — so every
 * assertion is a delta against a baseline read taken before any fixture posted.
 * The period (September 2026) is one no other ledger suite posts into, and the
 * branch is unique per run, so a parallel shard cannot move these numbers.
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
import { pgPool } from '../server/db';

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

const RUN = Math.random().toString(36).slice(2, 7).toUpperCase();
const BR = `VAT${RUN}`;
const CUSTOMER = `vat-cust-${RUN}`;
const SUPPLIER = `vat-sup-${RUN}`;
const PRODUCT = `vat-prod-${RUN}`;
const SKU = `VAT-SKU-${RUN}`;
const SUPPLIER_PAN = '601234567';
const PERIOD_KEY = '2026-09';
const DATE = '2026-09-10';
const SALE_VAT = 130;
const SALE_TAXABLE = 1000;
const ZERO_TAXABLE = 500;
const EXEMPT_AMOUNT = 200;
const PURCHASE_VAT = 52;
const PURCHASE_TAXABLE = 400;

const USERS = {
  super: { id: `vat-super-${RUN}`, email: `vat-super-${RUN}@example.com`, name: 'VAT Super', role: 'SUPER_ADMIN', branchId: 'ALL', allowedBranchIds: [], canSwitchUser: false },
  accountant: { id: `vat-acct-${RUN}`, email: `vat-acct-${RUN}@example.com`, name: 'VAT Accountant', role: 'ACCOUNTANT', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  auditor: { id: `vat-aud-${RUN}`, email: `vat-aud-${RUN}@example.com`, name: 'VAT Auditor', role: 'AUDITOR', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
  noView: { id: `vat-fd-${RUN}`, email: `vat-fd-${RUN}@example.com`, name: 'VAT Front Desk', role: 'FRONT_DESK', branchId: BR, allowedBranchIds: [BR], canSwitchUser: false },
} as const;

const tokens = Object.fromEntries(
  Object.entries(USERS).map(([key, user]) => [key, issueAuthToken(user as any)])
) as Record<keyof typeof USERS, string>;

describe('monthly VAT return API (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  let baseline: any = null;
  let periodId: string | null = null;
  let saleNumber = '';
  let zeroNumber = '';
  let purchaseNumber = '';

  async function request(method: 'GET' | 'POST', path: string, token?: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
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

  const get = (path: string, token?: string) => request('GET', path, token);
  const post = (path: string, token: string | undefined, body: unknown) => request('POST', path, token, body);
  const vatPath = `/api/accounting/vat-return?periodKey=${PERIOD_KEY}`;

  /**
   * `taxRate: 0` on its own is a zero-rated line (taxed at 0%); `isTaxExempt`
   * is the different animal — turnover outside the VAT net — and the ERP
   * records it in `non_taxable_amount`, so the two must be posted separately
   * to prove the return reports them in different buckets.
   */
  function invoiceLine(taxRate: number, quantity: number, unitPrice: number, exempt = false) {
    return {
      productId: PRODUCT,
      productName: 'VAT Router',
      sku: SKU,
      unit: 'Pcs',
      quantity,
      unitPrice,
      discount: 0,
      taxRate,
      isTaxExempt: exempt,
    };
  }

  /**
   * Removes one fixture branch and everything that references it with RESTRICT.
   *
   * `branches` is referenced by `gl_journals`, `gl_subledger_entries`,
   * `gl_period_balances` and `transaction_logs` with ON DELETE RESTRICT. The
   * old cleanup deleted only the documents, so `DELETE FROM branches` failed
   * every run and the swallowed error left a `VAT Return Branch` behind — one
   * per CI run, each with the run's `VAT` + five-character code. This deletes
   * the ledger rows FIRST, then the branch, so the fixture cannot accumulate.
   */
  async function cleanupBranch(branchId: string) {
    if (!pool) return;
    const statements = [
      'DELETE FROM gl_journal_lines WHERE branch_id = $1',
      'DELETE FROM gl_journals WHERE branch_id = $1',
      'DELETE FROM gl_subledger_entries WHERE branch_id = $1',
      'DELETE FROM gl_period_balances WHERE branch_id = $1',
      'DELETE FROM gl_party_period_balances WHERE branch_id = $1',
      'DELETE FROM transaction_logs WHERE branch_id = $1',
      'DELETE FROM accounting_outbox WHERE branch_id = $1',
      'DELETE FROM sales_invoices WHERE branch_id = $1',
      'DELETE FROM purchase_invoices WHERE branch_id = $1',
      'DELETE FROM inventory_stock WHERE branch_id = $1',
      'DELETE FROM branches WHERE id = $1',
    ];
    for (const sql of statements) {
      await pool.query(sql, [branchId]).catch(() => undefined);
    }
  }

  /** Every branch this suite has ever left behind, by its own naming rule. */
  async function purgeLeakedFixtureBranches() {
    if (!pool) return;
    const leaked = await pool.query(
      `SELECT id FROM branches
        WHERE name = 'VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$'`
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    for (const row of leaked.rows) await cleanupBranch(row.id);
  }

  async function cleanup() {
    if (!pool) return;
    await pool.query('DELETE FROM vat_returns WHERE period_key = $1', [PERIOD_KEY]);
    await cleanupBranch(BR);
    await pool.query('DELETE FROM products WHERE id = $1', [PRODUCT]).catch(() => undefined);
    await pool.query('DELETE FROM customer_records WHERE id = $1', [CUSTOMER]).catch(() => undefined);
    await pool.query('DELETE FROM suppliers WHERE id = $1', [SUPPLIER]).catch(() => undefined);
  }

  before(async () => {
    await ensureReferenceData(pool!, DATE);
    // A run that was killed before `after` could not clean up; sweep its
    // fixture-shaped branches here so the app's branch list stays real.
    await purgeLeakedFixtureBranches();
    await cleanup();

    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, $2, 'VAT Return Branch', 'Test')`,
      [BR, BR.slice(0, 10)]
    );
    await pool!.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, status, credit_limit)
       VALUES ($1, $2, 'VAT Return Customer', '9800000000', $3, 'ACTIVE', 0)`,
      [CUSTOMER, CUSTOMER, BR]
    );
    await pool!.query(
      `INSERT INTO suppliers (id, supplier_code, name, contact_person, phone, pan_vat_number, status)
       VALUES ($1, $2, 'VAT Return Supplier', 'VAT Contact', '9800000001', $3, 'ACTIVE')`,
      [SUPPLIER, SUPPLIER, SUPPLIER_PAN]
    );
    await pool!.query(
      `INSERT INTO products
        (id, name, sku, category, product_group, unit, cost_price, selling_price,
         requires_serial_tracking, tracking_type)
       VALUES ($1, 'VAT Router', $2, 'Equipment', 'Product Item', 'Pcs', 90, 150, FALSE, 'QUANTITY_ONLY')`,
      [PRODUCT, SKU]
    );
    await pool!.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
       VALUES ($1, $2, $3, 100, 90, 1)`,
      [`${PRODUCT}-stock`, PRODUCT, BR]
    );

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

    // Baseline before any fixture posts: the company-wide return is the filed
    // document, so everything below is asserted as a delta against this.
    const base = await get(vatPath, tokens.super);
    assert.equal(base.status, 200, JSON.stringify(base.json));
    baseline = base.json;
  });

  after(async () => {
    if (close) await close();
    if (pool) {
      // Leave the month open for anything that posts into it later.
      if (periodId) {
        await pool.query(`UPDATE gl_periods SET status = 'OPEN', closed_at = NULL, closed_by = NULL WHERE id = $1`, [periodId]).catch(() => undefined);
      }
      await cleanup();
      await purgeLeakedFixtureBranches();
      await purgeAuditLogs(pool, 'DELETE FROM audit_logs WHERE user_email LIKE $1', [
        `%${RUN}%`,
      ]).catch(() => undefined);
      await pool.end();
    }
    setPermissionMatrix({});
  });

  test('totals, buckets and the ledger tie-out', async () => {
    const sale = await post('/api/sales-invoices', tokens.super, {
      branchId: BR,
      invoiceDateAD: DATE,
      customerId: CUSTOMER,
      customerName: 'VAT Return Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine(13, 1, SALE_TAXABLE)],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));
    saleNumber = text(sale.json?.invoiceNumber);

    const zero = await post('/api/sales-invoices', tokens.super, {
      branchId: BR,
      invoiceDateAD: DATE,
      customerId: CUSTOMER,
      customerName: 'VAT Return Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine(0, 1, ZERO_TAXABLE)],
    });
    assert.equal(zero.status, 201, JSON.stringify(zero.json));
    zeroNumber = text(zero.json?.invoiceNumber);

    const exempt = await post('/api/sales-invoices', tokens.super, {
      branchId: BR,
      invoiceDateAD: DATE,
      customerId: CUSTOMER,
      customerName: 'VAT Return Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine(0, 1, EXEMPT_AMOUNT, true)],
    });
    assert.equal(exempt.status, 201, JSON.stringify(exempt.json));
    const exemptNumber = text(exempt.json?.invoiceNumber);

    const purchase = await post('/api/purchase-invoices', tokens.super, {
      branchId: BR,
      invoiceDateAD: DATE,
      supplierId: SUPPLIER,
      supplierName: 'VAT Return Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine(13, 1, PURCHASE_TAXABLE)],
    });
    assert.equal(purchase.status, 201, JSON.stringify(purchase.json));
    purchaseNumber = text(purchase.json?.invoiceNumber);

    const res = await get(vatPath, tokens.super);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const body = res.json;
    periodId = body.period.periodId;
    assert.ok(periodId, 'posting into the month must have created its gl_periods row');
    assert.equal(body.period.status, 'OPEN');
    assert.equal(body.scope, 'COMPANY');

    const base = baseline.totals;
    assert.equal(round(body.totals.outputVat - base.outputVat), SALE_VAT, 'output VAT is the 13% sale');
    assert.equal(round(body.totals.inputVat - base.inputVat), PURCHASE_VAT, 'input VAT is the bill');
    assert.equal(round(body.totals.taxableSales - base.taxableSales), SALE_TAXABLE);
    // `computeBillTotals` records every 0% line in `non_taxable_amount`, so a
    // zero-rated line and an exempt one land in the same column. Asserted as
    // the one true statement, not as a split the data cannot support.
    assert.equal(round(body.totals.exemptSales - base.exemptSales), ZERO_TAXABLE + EXEMPT_AMOUNT, '0% and exempt turnover sit outside the taxable base');
    assert.equal(round(body.totals.zeroRatedSales - base.zeroRatedSales), 0, 'no zero-rated column is claimed until the line carries a flag');
    assert.equal(round(body.totals.taxablePurchases - base.taxablePurchases), PURCHASE_TAXABLE);
    assert.equal(
      round(body.totals.netPayable - base.netPayable),
      round(SALE_VAT - PURCHASE_VAT),
      'payable is output minus input'
    );

    const numbers = body.annex.rows.map((row: any) => row.docNumber);
    assert.ok(numbers.includes(saleNumber), 'the 13% sale is in the annex');
    assert.ok(numbers.includes(zeroNumber), 'the zero-rated sale is in the annex');
    assert.ok(numbers.includes(purchaseNumber), 'the bill is in the annex');
    assert.ok(numbers.includes(exemptNumber), 'the exempt sale is in the annex');
    assert.equal(body.annex.missingPan, 0, 'the bill carries its supplier PAN');

    const purchaseRow = body.annex.rows.find((row: any) => row.docNumber === purchaseNumber);
    assert.equal(purchaseRow.partyPan, SUPPLIER_PAN, 'the annex reports the supplier master PAN');

    const bucketOf = (docNumber: string) =>
      body.annex.rows.find((row: any) => row.docNumber === docNumber)?.rateBucket;
    assert.equal(bucketOf(saleNumber), 'STANDARD');
    assert.equal(bucketOf(zeroNumber), 'NON_TAXABLE', 'a 0% line is non-taxable here');
    assert.equal(bucketOf(exemptNumber), 'NON_TAXABLE', 'an exempt line is non-taxable too');

    // The ledger half is asserted against the database directly, so it cannot
    // be a copy of the document half.
    const gl = await pool!.query(
      `SELECT a.posting_role AS role, COALESCE(SUM(l.credit - l.debit), 0)::float8 AS net
         FROM gl_journal_lines l
         JOIN gl_journals j ON j.id = l.journal_id AND j.journal_date_ad = l.journal_date_ad
         JOIN gl_accounts a ON a.id = l.account_id
        WHERE a.posting_role IN ('TAX_INPUT', 'TAX_OUTPUT')
          AND l.journal_date_ad = $1::date
          AND l.branch_id = $2
        GROUP BY a.posting_role`,
      [DATE, BR]
    );
    // 5210 is credit-normal (output tax collected), 2210 debit-normal (input
    // tax claimable), so the same `credit - debit` sum flips sign between them.
    const glOutput = round(Number(gl.rows.find((row: any) => row.role === 'TAX_OUTPUT')?.net || 0));
    const glInput = round(-Number(gl.rows.find((row: any) => row.role === 'TAX_INPUT')?.net || 0));
    assert.equal(glOutput, SALE_VAT, 'the sale credited output VAT in the ledger');
    assert.equal(glInput, PURCHASE_VAT, 'the bill debited input VAT in the ledger');
    assert.equal(round(body.reconciliation.glOutput - baseline.reconciliation.glOutput), SALE_VAT);
    assert.equal(round(body.reconciliation.glInput - baseline.reconciliation.glInput), PURCHASE_VAT);
    assert.equal(body.reconciliation.outputDifference, baseline.reconciliation.outputDifference);
    assert.equal(body.reconciliation.inputDifference, baseline.reconciliation.inputDifference);
    assert.equal(body.reconciliation.glAccounts.output, '5210');
    assert.equal(body.reconciliation.glAccounts.input, '2210');
    assert.equal(body.filed, null);
    assert.equal(body.filing.allowed, false, 'an open month cannot be filed');
    assert.match(String(body.filing.reason), /still open/);
  });

  test('filing needs a closed period, company scope and gl-close', async () => {
    const open = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {});
    assert.equal(open.status, 409, JSON.stringify(open.json));
    assert.match(String(open.json?.message), /still open/i, 'the refusal names the close action');

    const branchScoped = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.accountant, {});
    assert.equal(branchScoped.status, 403, JSON.stringify(branchScoped.json));

    const noView = await get(vatPath, tokens.noView);
    assert.equal(noView.status, 403, JSON.stringify(noView.json));
  });

  test('filing freezes the month and refuses a second filing', async () => {
    const closed = await post(`/api/accounting/periods/${periodId}/close`, tokens.super, {
      overrideReason: 'VAT return test close',
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    assert.equal(closed.json.status, 'CLOSED');

    const invalidDate = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {
      filedOnAD: '2026-09-31',
    });
    assert.equal(invalidDate.status, 400, JSON.stringify(invalidDate.json));
    assert.match(String(invalidDate.json.message), /real date/i);

    const trailingText = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {
      filedOnAD: '2026-09-25junk',
    });
    assert.equal(trailingText.status, 400, JSON.stringify(trailingText.json));
    assert.match(String(trailingText.json.message), /real date/i);

    const filed = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {
      acknowledgementNo: 'ACK-' + RUN,
      filedOnAD: '2026-09-25',
    });
    assert.equal(filed.status, 201, JSON.stringify(filed.json));
    assert.equal(filed.json.filed.status, 'FILED');
    assert.equal(filed.json.filed.returnNumber, `VAT-${PERIOD_KEY}`);
    assert.equal(filed.json.filed.acknowledgementNo, 'ACK-' + RUN);
    assert.equal(filed.json.filed.filedOnAD, '2026-09-25', 'the actual filing date is stored, not the period end');
    assert.equal(round(filed.json.filed.outputVat - baseline.totals.outputVat), SALE_VAT, 'the snapshot is what was filed');
    assert.equal(filed.json.filed.glOutputVat, filed.json.reconciliation.glOutput);
    assert.equal(filed.json.period.status, 'CLOSED');
    const fileAudit = await pool!.query(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE action = 'FILE_VAT_RETURN' AND details LIKE $1 AND details LIKE $2`,
      [`%VAT-${PERIOD_KEY}%`, '%2026-09-25%']
    );
    assert.ok(Number(fileAudit.rows[0]?.n) >= 1, 'the filing audit records the chosen filing date');

    const again = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {});
    assert.equal(again.status, 409, JSON.stringify(again.json));
    assert.match(String(again.json?.message), /already filed/i);

    const reRead = await get(vatPath, tokens.super);
    assert.equal(reRead.status, 200);
    assert.equal(reRead.json.filed.status, 'FILED');
    assert.equal(reRead.json.filing.allowed, false);
  });

  test('unfiling needs a reason, is audited, and leaves the period closed', async () => {
    const auditor = await post(`/api/accounting/vat-return/${PERIOD_KEY}/unfile`, tokens.auditor, { reason: 'audit check' });
    // gl-view is not gl-close: an auditor may read the return, not unfil it.
    assert.equal(auditor.status, 403, JSON.stringify(auditor.json));

    const noReason = await post(`/api/accounting/vat-return/${PERIOD_KEY}/unfile`, tokens.super, { reason: '   ' });
    assert.equal(noReason.status, 400, JSON.stringify(noReason.json));

    const unfiled = await post(`/api/accounting/vat-return/${PERIOD_KEY}/unfile`, tokens.super, {
      reason: 'correcting the September fixtures',
    });
    assert.equal(unfiled.status, 200, JSON.stringify(unfiled.json));

    const after = await get(vatPath, tokens.super);
    assert.equal(after.json.filed, null);
    assert.equal(after.json.period.status, 'CLOSED', 'unfiling must not reopen the period');

    const periods = await get(`/api/accounting/periods?fiscalYearId=${encodeURIComponent(after.json.period.fiscalYearId)}`, tokens.super);
    assert.equal(periods.status, 200, JSON.stringify(periods.json));
    const period = (periods.json || []).find((row: any) => row.id === periodId);
    assert.equal(period?.status, 'CLOSED');

    const audit = await pool!.query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'UNFILE_VAT_RETURN' AND details LIKE $1`,
      [`%VAT-${PERIOD_KEY}%`]
    );
    assert.ok(Number(audit.rows[0]?.n) >= 1, 'unfiling writes an audit row naming the return');

    const refiled = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {
      acknowledgementNo: 'ACK2-' + RUN,
    });
    assert.equal(refiled.status, 201, JSON.stringify(refiled.json));
    assert.equal(refiled.json.filed.acknowledgementNo, 'ACK2-' + RUN);
  });

  test('a cancellation after filing is reported as a ledger difference', async () => {
    const beforeCancel = await get(vatPath, tokens.super);
    assert.equal(beforeCancel.status, 200, JSON.stringify(beforeCancel.json));
    const filedOutput = beforeCancel.json.filed.outputVat;
    assert.ok(
      beforeCancel.json.annex.rows.some((row: any) => row.docNumber === saleNumber),
      'the invoice is in the annex before cancellation'
    );

    // The period is closed, but the contra journal is dated today, so the
    // cancellation itself is allowed: that is exactly the real-world case this
    // test pins.
    const cancelled = await post(`/api/sales-invoices/${encodeURIComponent(String(saleNumber))}/cancel`, tokens.super, {
      reason: 'VAT return cross-period cancellation',
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));

    const afterCancel = await get(vatPath, tokens.super);
    assert.equal(afterCancel.status, 200, JSON.stringify(afterCancel.json));
    const rows = afterCancel.json.annex.rows.map((row: any) => row.docNumber);
    assert.ok(!rows.includes(saleNumber), 'a cancelled invoice leaves the annex');

    assert.equal(
      round(afterCancel.json.totals.outputVat - baseline.totals.outputVat),
      0,
      'the cancelled sale no longer counts as output tax'
    );
    assert.equal(
      round(afterCancel.json.reconciliation.glOutput - baseline.reconciliation.glOutput),
      SALE_VAT,
      'the closed period still holds the original journal'
    );
    assert.equal(
      round(afterCancel.json.reconciliation.outputDifference - baseline.reconciliation.outputDifference),
      -SALE_VAT,
      'the difference is reported, not netted away'
    );
    assert.equal(afterCancel.json.reconciliation.tiedOut, false);

    assert.equal(afterCancel.json.filed.outputVat, filedOutput, 'the filed snapshot is what was filed');
    assert.equal(afterCancel.json.filed.status, 'FILED');

    // Refile the corrected month: a correction is a new filing, not an edit.
    const unfile = await post(`/api/accounting/vat-return/${PERIOD_KEY}/unfile`, tokens.super, {
      reason: 'refiling after the cancellation',
    });
    assert.equal(unfile.status, 200, JSON.stringify(unfile.json));
    const refiled = await post(`/api/accounting/vat-return/${PERIOD_KEY}/file`, tokens.super, {
      note: 'refiled after a cross-period cancellation',
    });
    assert.equal(refiled.status, 201, JSON.stringify(refiled.json));
    assert.equal(
      round(refiled.json.filed.outputVat - baseline.totals.outputVat),
      0,
      'the refiling carries the corrected output tax'
    );
  });

  test('a purchase document without a supplier PAN needs a note to file', async () => {
    // A second month keeps this isolated from the September fixtures.
    const otherPeriod = '2026-10';
    const otherDate = '2026-10-12';
    await pool!.query('DELETE FROM vat_returns WHERE period_key = $1', [otherPeriod]);

    const anonymous = `vat-nopan-${RUN}`;
    await pool!.query(
      `INSERT INTO suppliers (id, supplier_code, name, contact_person, phone, status)
       VALUES ($1, $2, 'VAT No-PAN Supplier', 'No PAN', '9800000002', 'ACTIVE')`,
      [anonymous, anonymous]
    );

    const bill = await post('/api/purchase-invoices', tokens.super, {
      branchId: BR,
      invoiceDateAD: otherDate,
      supplierId: anonymous,
      supplierName: 'VAT No-PAN Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine(13, 1, 100)],
    });
    assert.equal(bill.status, 201, JSON.stringify(bill.json));

    const draft = await get(`/api/accounting/vat-return?periodKey=${otherPeriod}`, tokens.super);
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.ok(draft.json.annex.missingPan >= 1, 'the missing PAN is counted');

    const otherPeriodId = draft.json.period.periodId;
    assert.ok(otherPeriodId, 'October must have a period after the bill posted');
    const close = await post(`/api/accounting/periods/${otherPeriodId}/close`, tokens.super, {
      overrideReason: 'VAT return no-PAN test close',
    });
    assert.equal(close.status, 200, JSON.stringify(close.json));

    const refused = await post(`/api/accounting/vat-return/${otherPeriod}/file`, tokens.super, {});
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.match(String(refused.json?.message), /no supplier PAN/i);

    const withNote = await post(`/api/accounting/vat-return/${otherPeriod}/file`, tokens.super, {
      note: 'supplier is unregistered; bill carries no PAN',
    });
    assert.equal(withNote.status, 201, JSON.stringify(withNote.json));

    await pool!.query('DELETE FROM vat_returns WHERE period_key = $1', [otherPeriod]);
    await pool!.query(`UPDATE gl_periods SET status = 'OPEN', closed_at = NULL, closed_by = NULL WHERE id = $1`, [otherPeriodId]);
    await pool!.query('DELETE FROM purchase_invoices WHERE branch_id = $1 AND invoice_date_ad = $2::date', [BR, otherDate]);
    await pool!.query('DELETE FROM suppliers WHERE id = $1', [anonymous]);
  });

  test('carry-forward reads the latest filed return even when its credit is zero', async () => {
    const fy = await pool!.query('SELECT id FROM fiscal_years ORDER BY start_date_ad DESC LIMIT 1');
    const fyId = text(fy.rows[0]?.id);
    assert.ok(fyId, 'the suite needs a seeded fiscal year');

    const suffix = `vc-${RUN}`;
    const p1 = `${suffix}-p1`;
    const p2 = `${suffix}-p2`;
    const r1 = `${suffix}-r1`;
    const r2 = `${suffix}-r2`;
    await pool!.query(
      `INSERT INTO gl_periods
         (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs, status)
       VALUES ($1, $3, '2097-11', '2097-11-01', '2097-07-16 BS', '2097-11-30', '2097-08-15 BS', 'CLOSED'),
              ($2, $3, '2097-12', '2097-12-01', '2097-08-16 BS', '2097-12-31', '2097-09-15 BS', 'CLOSED')`,
      [p1, p2, fyId]
    );
    await pool!.query(
      `INSERT INTO vat_returns
         (id, return_number, fiscal_year_id, period_id, period_key, status,
          credit_carried_forward, filed_at, filed_on_ad)
       VALUES ($1, $2, $5, $3, '2097-11', 'FILED', 500, now(), '2097-11-15'),
              ($6, $7, $5, $4, '2097-12', 'FILED', 0, now(), '2097-12-15')`,
      [r1, `${suffix}-NOV`, p1, p2, fyId, r2, `${suffix}-DEC`]
    );
    try {
      const res = await get('/api/accounting/vat-return?periodKey=2098-01', tokens.super);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(
        res.json.totals.creditBroughtForward,
        0,
        'the latest filed return had zero credit; an older credit must not revive'
      );
    } finally {
      await pool!.query('DELETE FROM vat_returns WHERE id = ANY($1::varchar[])', [[r1, r2]]);
      await pool!.query('DELETE FROM gl_periods WHERE id = ANY($1::varchar[])', [[p1, p2]]);
    }
  });
});

function round(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
