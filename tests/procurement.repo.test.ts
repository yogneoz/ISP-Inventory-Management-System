/**
 * Unit tests for the procurement repo query builders (node:test).
 * Verifies SQL text and param ordering without a live database.
 */
import { businessDateAD } from '../shared/businessDate';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPoListSql,
  poUpsertParams,
  poUpdateParams,
  poIncomingStockParams,
  buildPiListSql,
  buildPurchaseOrderPagedQuery,
  buildPurchaseOrderAggregateQuery,
  buildPurchaseOrderStatusCountQuery,
  buildPurchaseInvoicePagedQuery,
  buildPurchaseInvoiceAggregateQuery,
  buildPurchaseInvoiceStatusCountQuery,
  piUpsertParams,
  piReceiveStockParams,
  piTxnLogParams,
  PI_RECEIVE_STOCK_SQL,
  PI_REVERSE_STOCK_SQL,
  buildVendorPaymentWhere,
  vpInsertParams,
  ledgerNameParams,
  PO_SELECT_COLUMNS,
} from '../server/src/models/procurement.repo';

describe('buildPoListSql', () => {
  test('adds a branch filter and one param for a concrete branchId', () => {
    const { sql, params } = buildPoListSql('WH001');
    assert.match(sql, / WHERE branch_id = \$1 ORDER BY created_at DESC$/);
    assert.deepEqual(params, ['WH001']);
  });

  test('no filter for ALL or missing branchId', () => {
    for (const branchId of ['ALL', undefined]) {
      const { sql, params } = buildPoListSql(branchId);
      assert.match(sql, / ORDER BY created_at DESC$/);
      assert.ok(!sql.includes(' WHERE '));
      assert.deepEqual(params, []);
    }
  });

  test('selects all aliased columns', () => {
    const { sql } = buildPoListSql();
    for (const alias of ['"poNumber"', '"orderDateAD"', '"expectedDeliveryDateBS"', '"subtotalAmount"', PO_SELECT_COLUMNS.split(' ')[0]]) {
      assert.ok(sql.includes(alias), `missing ${alias}`);
    }
  });
});

describe('poUpsertParams', () => {
  test('fills 15 columns with documented defaults', () => {
    const po = {
      id: 'po-1', poNumber: 'PO-1', branchId: 'WH001',
      orderDateAd: '2026-01-01', orderDateBs: '2083-04-10 BS',
      subtotalAmount: 100, taxAmount: 13, totalAmount: 113,
    };
    assert.deepEqual(poUpsertParams(po, '[]'), [
      'po-1', 'PO-1', null, 'Vendor', 'WH001', '2026-01-01', '2083-04-10 BS',
      null, null, 'DRAFT', 100, 13, 113, '', '[]',
    ]);
  });

  test('keeps provided supplier and status; accepts both expectedDelivery spellings', () => {
    const base = { id: 'p', poNumber: 'n', subtotalAmount: 0, taxAmount: 0, totalAmount: 0, orderDateAd: '', orderDateBs: '' };
    assert.equal(poUpsertParams({ ...base, supplierId: 's1', supplierName: 'Acme', status: 'APPROVED' }, '[]')[3], 'Acme');
    assert.equal(poUpsertParams({ ...base, expectedDeliveryDateAD: '2026-02-01' }, '[]')[7], '2026-02-01');
    assert.equal(poUpsertParams({ ...base, expectedDeliveryDateAd: '2026-02-02' }, '[]')[7], '2026-02-02');
    assert.equal(poUpsertParams({ ...base, expectedDeliveryDateBS: '2082-10-21 BS' }, '[]')[8], '2082-10-21 BS');
  });

  test('poUpdateParams appends the id last', () => {
    const po = { supplierName: 'Acme', branchId: 'WH001', status: 'APPROVED', subtotalAmount: 1, taxAmount: 0, totalAmount: 1, notes: 'n' };
    assert.deepEqual(poUpdateParams(po, '[{}]', 'po-9'), ['Acme', 'WH001', 'APPROVED', 1, 0, 1, 'n', '[{}]', 'po-9']);
  });

  test('poIncomingStockParams builds deterministic stock id and coerces quantity', () => {
    assert.deepEqual(
      poIncomingStockParams('WH001', { productId: 'p1', quantity: '5' }),
      ['stk-wh001-p1', 'p1', 'WH001', 5]
    );
    assert.equal(poIncomingStockParams('WH001', { productId: 'p1' })[3], 0);
  });
});

describe('buildPiListSql', () => {
  test('filters by branch and orders by created_at DESC', () => {
    const { sql, params } = buildPiListSql('BR02');
    assert.match(sql, / FROM purchase_invoices WHERE branch_id = \$1 ORDER BY created_at DESC$/);
    assert.deepEqual(params, ['BR02']);
    const unfiltered = buildPiListSql('ALL');
    // Start at the outer FROM: a select column may carry a scalar subquery with its own WHERE.
    const unfilteredFrom = unfiltered.sql.indexOf(' FROM purchase_invoices');
    assert.ok(!unfiltered.sql.slice(unfilteredFrom).includes(' WHERE '));
    assert.deepEqual(unfiltered.params, []);
  });
});

describe('piUpsertParams', () => {
  test('fills 23 columns with documented defaults', () => {
    const inv = {
      id: 'inv-1', invoiceNumber: 'PI-1', branchId: 'WH001',
      invoiceDateAD: '2026-01-01', invoiceDateBS: '2083-04-10 BS',
      taxableAmount: 100, vatAmount: 13, nonTaxableAmount: 0, grandTotal: 113,
    };
    assert.deepEqual(piUpsertParams(inv, '[]'), [
      'inv-1', 'PI-1', null, null, null, null, undefined, 'Vendor', 'WH001',
      '2026-01-01', '2083-04-10 BS', null, null, null,
      100, 13, 0, 113, 'UNPAID', 'CREDIT', 0, '', '[]',
    ]);
  });

  test('passes supplierId through raw (controller resolves it before calling)', () => {
    assert.equal(piUpsertParams({ id: 'i', invoiceNumber: 'n', branchId: 'b', supplierId: 's1', invoiceDateBS: '2083-04-10 BS' }, '[]')[6], 's1');
  });

  test('resolves poReferenceId from poId fallback', () => {
    assert.equal(piUpsertParams({ id: 'i', invoiceNumber: 'n', branchId: 'b', poId: 'po-1', invoiceDateBS: '2083-04-10 BS' }, '[]')[2], 'po-1');
  });

  test('piReceiveStockParams builds deterministic stock id with min level 5 in SQL', () => {
    assert.deepEqual(
      piReceiveStockParams('BR01', { productId: 'p2', quantity: 3 }),
      ['stk-br01-p2', 'p2', 'BR01', 3]
    );
  });

  test('piTxnLogParams emits a PURCHASE_INVOICE log row with item defaults', () => {
    const inv = { invoiceNumber: 'PI-7', invoiceDateAD: '2026-03-01', invoiceDateBS: 'bs' };
    const params = piTxnLogParams(inv, { productId: 'p1' }, 'WH001');
    // 14 binds: before / changed / after are explicit ($8, $9, $10); the
    // placeholder fallback (no locked balance) keeps before 0 / after = changed.
    assert.equal(params.length, 14);
    assert.match(params[0] as string, /^txn-\d+-p1-0$/);
    assert.match(params[1] as string, /^TXN-\d{5}$/);
    assert.equal(params[6], 'PURCHASE_INVOICE');
    assert.equal(params[7], 0, 'placeholder before');
    assert.equal(params[8], 0, 'quantity defaults to 0 without item.quantity');
    assert.equal(params[9], 0, 'after = before + changed');
    assert.equal(params[11], 'PI-7');
    assert.equal(params[13], 'bs');
    const fallbackInv = { invoiceNumber: 'PI-8', invoiceDateBS: '2083-04-10 BS' };
    const fallback = piTxnLogParams(fallbackInv, { productId: 'p1' }, 'WH001');
    assert.match(fallback[12] as string, /^\d{4}-\d{2}-\d{2}$/, 'a missing invoice date is a date, not a timestamp');
    assert.equal(fallback[12], businessDateAD(), 'the fallback is the business date, not the UTC clock');
    assert.equal(fallback[13], '2083-04-10 BS');
    // Mandatory BS: a missing BS date must fail loudly instead of persisting
    // the old fictitious '2083-04-16 BS' fallback.
    assert.throws(
      () => piTxnLogParams({ invoiceNumber: 'PI-8' }, { productId: 'p1' }, 'WH001'),
      /requires invoiceDateBS/
    );
  });

  test('piTxnLogParams records the TRUE before/after from the locked balance', () => {
    const inv = { invoiceNumber: 'PI-10', invoiceDateBS: '2083-04-10 BS' };
    const p = piTxnLogParams(inv, { productId: 'p1', quantity: 5 }, 'WH001', 0, 12);
    assert.equal(p[7], 12, 'quantity_before = pre-receipt balance');
    assert.equal(p[8], 5, 'quantity_changed = received qty');
    assert.equal(p[9], 17, 'quantity_after = before + changed');
  });

  test('PI receive stock upsert RETURNING feeds the ledger balance', () => {
    assert.match(PI_RECEIVE_STOCK_SQL, /RETURNING quantity_on_hand/);
    assert.match(PI_REVERSE_STOCK_SQL, /RETURNING quantity_on_hand/);
  });

  test('piTxnLogParams ids stay unique when one invoice repeats a product', () => {
    const inv = { invoiceNumber: 'PI-9', invoiceDateBS: '2083-04-10 BS' };
    const first = piTxnLogParams(inv, { productId: 'p1' }, 'WH001', 0)[0] as string;
    const second = piTxnLogParams(inv, { productId: 'p1' }, 'WH001', 1)[0] as string;
    assert.notEqual(first, second);
    assert.match(first, /-0$/);
    assert.match(second, /-1$/);
  });
});

describe('buildVendorPaymentWhere', () => {
  test('empty filters produce no WHERE clause', () => {
    const { where, params } = buildVendorPaymentWhere({});
    assert.equal(where, '');
    assert.deepEqual(params, []);
  });

  test('equality filters are positional and skip empty values', () => {
    const { where, params } = buildVendorPaymentWhere({
      supplierId: 's1', invoiceId: '', branchId: 'ALL', status: 'POSTED', fiscalYearId: undefined,
    });
    assert.equal(where, ' WHERE supplier_id = $1 AND status = $2');
    assert.deepEqual(params, ['s1', 'POSTED']);
  });

  test('date range conditions are appended after equality filters', () => {
    const { where, params } = buildVendorPaymentWhere({
      branchId: 'WH001', fromAd: '2026-01-01T10:00:00Z', toAd: '2026-01-31T00:00:00Z',
    });
    assert.equal(where, ' WHERE branch_id = $1 AND payment_date_ad >= $2 AND payment_date_ad <= $3');
    assert.deepEqual(params, ['WH001', '2026-01-01', '2026-01-31']);
  });
});

describe('vendor payment params', () => {
  test('vpInsertParams passes 22 values with isDemo handled in SQL as FALSE', () => {
    const p = {
      id: 'vp-1', paymentNumber: 'CP-1', supplierName: 'Acme', branchId: 'WH001',
      paymentDateAD: '2026-01-01', paymentDateBS: 'bs', amount: 500, paymentMethod: 'CASH', status: 'POSTED', createdBy: 'a@b',
    };
    const params = vpInsertParams(p);
    assert.equal(params.length, 22);
    assert.deepEqual(params, [
      'vp-1', 'CP-1', null, 'Acme', 'WH001', undefined, undefined,
      '2026-01-01', 'bs', 500, 'CASH', undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, null, undefined, 'POSTED', 'a@b',
    ]);
  });

  test('ledgerNameParams builds the id/name/like triple', () => {
    assert.deepEqual(ledgerNameParams({ id: 's1', name: 'Acme' }), ['s1', 'Acme', '%Acme%']);
  });
});

describe('paged purchase-order queries', () => {
  test('WHERE builder filters branch, status, supplier, dates and searches items JSONB', () => {
    const { sql, params } = buildPurchaseOrderPagedQuery({
      branchId: 'WH001',
      status: 'SENT',
      supplier: 'acme pvt',
      query: 'onu',
      dateFromAD: '2026-09-01',
      dateToAD: '2026-09-30',
    }, { page: 2, pageSize: 20 });
    assert.match(sql, /WHERE 1=1 AND branch_id = \$1 AND status = \$2 AND LOWER\(supplier_name\) = \$3/);
    assert.match(sql, /AND search_text LIKE \$4/);
    assert.ok(!sql.includes('items::text'), 'the search must use the generated projection, not a per-column OR');
    assert.match(sql, /AND order_date_ad >= \$5::date AND order_date_ad <= \$6::date/);
    assert.match(sql, / ORDER BY created_at DESC LIMIT 20 OFFSET 20$/);
    assert.deepEqual(params, ['WH001', 'SENT', 'acme pvt', '%onu%', '2026-09-01', '2026-09-30']);
    assert.ok(!buildPurchaseOrderPagedQuery({}).sql.includes('LIMIT'));
    const clamped = buildPurchaseOrderPagedQuery({}, { page: -3, pageSize: 0 });
    assert.match(clamped.sql, /LIMIT 1 OFFSET 0$/);
  });

  test('comma-separated statuses become one ANY predicate (pending-alerts scope)', () => {
    const { sql, params } = buildPurchaseOrderPagedQuery({ status: 'SENT, APPROVED' });
    assert.match(sql, /WHERE 1=1 AND status = ANY\(\$1::text\[\]\)/);
    assert.deepEqual(params, [['SENT', 'APPROVED']]);
    // One status keeps the equality shape every existing caller relies on.
    const single = buildPurchaseOrderPagedQuery({ status: 'SENT' });
    assert.match(single.sql, /AND status = \$1/);
    assert.deepEqual(single.params, ['SENT']);
  });

  test('aggregate sums pending/received values; status counts group by status', () => {
    const opts = { branchId: 'WH001', status: 'SENT' };
    const agg = buildPurchaseOrderAggregateQuery(opts);
    assert.match(agg.sql, /COUNT\(\*\)::int AS count/);
    assert.match(agg.sql, /SUM\(total_amount\) FILTER \(WHERE status <> 'RECEIVED' AND status <> 'CANCELLED'\)/);
    assert.match(agg.sql, /SUM\(total_amount\) FILTER \(WHERE status = 'RECEIVED'\)/);
    assert.deepEqual(agg.params, ['WH001', 'SENT']);
    const statusCount = buildPurchaseOrderStatusCountQuery(opts);
    assert.match(statusCount.sql, /FROM purchase_orders WHERE 1=1 AND branch_id = \$1 AND status = \$2 GROUP BY status$/);
    assert.deepEqual(statusCount.params, ['WH001', 'SENT']);
  });
});

describe('paged purchase-invoice queries', () => {
  test('WHERE builder filters payment status, supplier, dates and searches items JSONB', () => {
    const { sql, params } = buildPurchaseInvoicePagedQuery({
      branchId: 'BRH01',
      paymentStatus: 'PARTIAL',
      supplier: 'acme pvt',
      query: 'bill 42',
      dateFromAD: '2026-09-01',
    }, { page: 3, pageSize: 10 });
    assert.match(sql, /WHERE 1=1 AND branch_id = \$1 AND payment_status = \$2 AND status <> 'CANCELLED' AND LOWER\(supplier_name\) = \$3/);
    assert.match(sql, /AND search_text LIKE \$4/);
    assert.ok(!sql.includes('items::text'), 'the search must use the generated projection, not a per-column OR');
    assert.match(sql, /AND invoice_date_ad >= \$5::date/);
    assert.match(sql, / ORDER BY created_at DESC LIMIT 10 OFFSET 20$/);
    assert.deepEqual(params, ['BRH01', 'PARTIAL', 'acme pvt', '%bill 42%', '2026-09-01']);
  });

  test('aggregate sums exclude cancelled bills; status counts separate them', () => {
    const opts = { branchId: 'WH001' };
    const agg = buildPurchaseInvoiceAggregateQuery(opts);
    assert.match(agg.sql, /COALESCE\(SUM\(taxable_amount\) FILTER \(WHERE status <> 'CANCELLED'\), 0\)::float AS taxable_sum/);
    assert.match(agg.sql, /COALESCE\(SUM\(vat_amount\) FILTER \(WHERE status <> 'CANCELLED'\), 0\)::float AS vat_sum/);
    assert.match(agg.sql, /COALESCE\(SUM\(grand_total\) FILTER \(WHERE status <> 'CANCELLED'\), 0\)::float AS grand_sum/);
    assert.match(agg.sql, /COALESCE\(SUM\(grand_total - amount_paid\) FILTER \(WHERE status <> 'CANCELLED'\), 0\)::float AS unpaid_sum/);
    assert.deepEqual(agg.params, ['WH001']);
    const statusCount = buildPurchaseInvoiceStatusCountQuery(opts);
    assert.match(statusCount.sql, /SELECT CASE WHEN status = 'CANCELLED' THEN 'CANCELLED' ELSE payment_status END AS status, COUNT\(\*\)::int AS count FROM purchase_invoices WHERE 1=1 AND branch_id = \$1 GROUP BY 1$/);
    assert.deepEqual(statusCount.params, ['WH001']);
  });
});
