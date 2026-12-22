/**
 * Unit tests for the reports repo query builders (node:test).
 * Verifies SQL text, scope accumulation, and param ordering without a
 * live database.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFiscalYearScope,
  appendBranchScope,
  appendAdDateRangeScope,
  whereClause,
  buildInventoryValueQuery,
  buildFixedAssetValueQuery,
  buildPurchaseInvoiceTotalsQuery,
  buildVendorOpeningBalanceQuery,
  buildVendorPaymentsQuery,
  buildDamageLossQuery,
  buildTradingTotalsQuery,
  ANALYSIS_GROUPS,
  buildInvoiceAnalysisQuery,
  buildProductAnalysisQuery,
  isAnalysisGroupBy,
} from '../server/src/models/reports.repo';

describe('reports.repo', () => {
  describe('scope accumulators', () => {
    test('appendFiscalYearScope pushes the id and binds the next placeholder', () => {
      const conds: string[] = [];
      const params: unknown[] = [];
      appendFiscalYearScope(conds, params, 'FY-1');
      assert.deepEqual(conds, ['fiscal_year_id = $1']);
      assert.deepEqual(params, ['FY-1']);
    });

    test('appendBranchScope skips empty branch selections', () => {
      const conds: string[] = [];
      const params: unknown[] = [];
      appendBranchScope(conds, params, undefined);
      assert.deepEqual(conds, []);
      assert.deepEqual(params, []);
    });

    test('appendAdDateRangeScope binds start before end on the given column', () => {
      const conds: string[] = [];
      const params: unknown[] = [];
      appendAdDateRangeScope(conds, params, 'date_ad', '2082-01-01', '2082-12-30');
      assert.deepEqual(conds, ['date_ad >= $1', 'date_ad <= $2']);
      assert.deepEqual(params, ['2082-01-01', '2082-12-30']);
    });

    test('whereClause joins with AND and yields empty string unscoped', () => {
      assert.equal(whereClause([]), '');
      assert.equal(whereClause(['a = $1', 'b = $2']), ' WHERE a = $1 AND b = $2');
    });
  });

  describe('inventory value', () => {
    test('opening-stock path scopes fiscal_year_id first, then branch', () => {
      const { sql, params } = buildInventoryValueQuery({
        useOpeningStock: true,
        fiscalYearId: 'FY-9',
        branchId: 'BR-1',
      });
      assert.match(sql, /FROM fiscal_year_opening_stock os/);
      assert.match(sql, /WHERE os\.fiscal_year_id = \$1/);
      assert.match(sql, /AND os\.branch_id = \$2/);
      assert.deepEqual(params, ['FY-9', 'BR-1']);
    });

    test('live-stock path joins products and filters branch only', () => {
      const { sql, params } = buildInventoryValueQuery({ useOpeningStock: false, branchId: 'BR-2' });
      assert.match(sql, /FROM inventory_stock s/);
      assert.match(sql, /JOIN products p ON s\.product_id = p\.id/);
      assert.match(sql, /WHERE s\.branch_id = \$1/);
      assert.deepEqual(params, ['BR-2']);
    });

    test('unscoped live-stock path emits no WHERE clause', () => {
      const { sql, params } = buildInventoryValueQuery({ useOpeningStock: false });
      assert.doesNotMatch(sql, /WHERE/);
      assert.deepEqual(params, []);
    });
  });

  describe('fixed asset value', () => {
    test('branch scope adds a single placeholder', () => {
      const { sql, params } = buildFixedAssetValueQuery(true, 'BR-3');
      assert.equal(sql, 'SELECT SUM(net_book_value) AS total FROM fixed_assets WHERE branch_id = $1');
      assert.deepEqual(params, ['BR-3']);
    });

    test('unscoped variant passes no params', () => {
      const { sql, params } = buildFixedAssetValueQuery(false);
      assert.equal(sql, 'SELECT SUM(net_book_value) AS total FROM fixed_assets');
      assert.deepEqual(params, []);
    });
  });

  describe('accounts payable components', () => {
    test('purchase invoice totals scope FY then branch', () => {
      const { sql, params } = buildPurchaseInvoiceTotalsQuery({ fiscalYearId: 'FY-1', branchId: 'BR-1' });
      assert.match(sql, /SELECT SUM\(grand_total\) AS total_invoiced, SUM\(vat_amount\) AS total_vat FROM purchase_invoices/);
      assert.match(sql, /WHERE fiscal_year_id = \$1 AND branch_id = \$2 AND status = 'POSTED'/);
      assert.deepEqual(params, ['FY-1', 'BR-1']);
    });

    test('vendor opening balances use COALESCE with a float cast', () => {
      const { sql } = buildVendorOpeningBalanceQuery({ fiscalYearId: 'FY-1' });
      assert.match(sql, /COALESCE\(SUM\(opening_balance\), 0\)::float AS total_ob FROM vendor_opening_balances/);
      assert.match(sql, /WHERE fiscal_year_id = \$1/);
    });

    test('vendor payments filter the payment_date_ad range and POSTED status', () => {
      const { sql, params } = buildVendorPaymentsQuery({
        startDateAD: '2082-01-01',
        endDateAD: '2082-12-30',
        branchId: 'BR-5',
      });
      assert.match(sql, /payment_date_ad >= \$1/);
      assert.match(sql, /payment_date_ad <= \$2/);
      assert.match(sql, /branch_id = \$3/);
      assert.match(sql, /status = 'POSTED'/);
      assert.deepEqual(params, ['2082-01-01', '2082-12-30', 'BR-5']);
    });

    test('vendor payments without a range still require POSTED status', () => {
      const { sql, params } = buildVendorPaymentsQuery({});
      assert.equal(sql, "SELECT COALESCE(SUM(amount), 0)::float AS total_paid FROM vendor_payments WHERE status = 'POSTED'");
      assert.deepEqual(params, []);
    });
  });

  describe('damage loss and trading totals', () => {
    test('damage loss sums total_value over stock_operations in scope', () => {
      const { sql, params } = buildDamageLossQuery({ fiscalYearId: 'FY-2', branchId: 'BR-2' });
      assert.match(sql, /SELECT SUM\(total_value\) AS total FROM stock_operations/);
      assert.deepEqual(params, ['FY-2', 'BR-2']);
    });

    test('trading totals aggregate sale lines in SQL with the same scope', () => {
      const { sql, params } = buildTradingTotalsQuery({
        startDateAD: '2081-01-01',
        endDateAD: '2081-12-30',
        branchId: 'BR-1',
      });
      assert.match(sql, /FROM stock_operations op/);
      assert.match(sql, /type = 'STOCK_OUT'/);
      assert.match(sql, /op\.date_ad >= \$1/);
      assert.match(sql, /op\.date_ad <= \$2/);
      assert.match(sql, /branch_id = \$3/);
      assert.match(sql, /jsonb_to_recordset/);
      assert.match(sql, /LEFT JOIN products p ON p\.id::text = item\."productId"/);
      assert.match(sql, /total_revenue/);
      assert.match(sql, /total_cogs/);
      assert.doesNotMatch(sql, /SELECT items/);
      assert.deepEqual(params, ['2081-01-01', '2081-12-30', 'BR-1']);
    });

    test('trading totals keep the type and line filters fully unscoped', () => {
      const { sql, params } = buildTradingTotalsQuery({});
      assert.match(sql, /type = 'STOCK_OUT'/);
      assert.match(sql, /item\."totalValue" IS NOT NULL OR item\."sellingPrice" IS NOT NULL/);
      assert.deepEqual(params, []);
    });
  });
});

describe('analysis query builders', () => {
  test('sales analysis expands invoice lines and binds period then branch once', () => {
    const { sql, params } = buildInvoiceAnalysisQuery({
      side: 'SALES',
      groupBy: 'PRODUCT_GROUP',
      fromDateAD: '2026-07-17',
      toDateAD: '2026-07-31',
      branchId: 'BR-1',
    });
    assert.match(sql, /FROM sales_invoices i/);
    assert.match(sql, /FROM sales_returns r/);
    assert.match(sql, /jsonb_to_recordset/);
    assert.match(sql, /WHERE i\.status = 'POSTED'/);
    assert.match(sql, /r\.status = 'POSTED'/);
    assert.match(sql, /i\.invoice_date_ad >= \$1/);
    assert.match(sql, /i\.invoice_date_ad <= \$2/);
    assert.match(sql, /i\.branch_id = \$3/);
    assert.match(sql, /LEFT JOIN product_groups pg ON pg\.name = line\.product_group/);
    assert.match(sql, /FILTER \(WHERE line\.kind = 'MAIN'\)/);
    assert.match(sql, /FILTER \(WHERE line\.kind = 'RETURN'\)/);
    assert.deepEqual(params, ['2026-07-17', '2026-07-31', 'BR-1']);
  });

  test('the return branch reuses the invoice placeholders instead of doubling params', () => {
    const { sql, params } = buildInvoiceAnalysisQuery({
      side: 'SALES',
      groupBy: 'PRODUCT',
      fromDateAD: '2026-07-01',
      toDateAD: '2026-07-31',
    });
    assert.match(sql, /r\.return_date_ad >= \$1/);
    assert.match(sql, /r\.return_date_ad <= \$2/);
    assert.deepEqual(params, ['2026-07-01', '2026-07-31']);
  });

  test('purchase analysis reads purchase documents and offers no sales-agent grouping', () => {
    assert.deepEqual(ANALYSIS_GROUPS.PURCHASE, ['PRODUCT_GROUP', 'PRODUCT', 'SUPPLIER', 'BRANCH', 'NONE']);
    assert.equal(isAnalysisGroupBy('AGENT', 'PURCHASE'), false);
    assert.equal(isAnalysisGroupBy('SUPPLIER', 'SALES'), false);
    assert.equal(isAnalysisGroupBy('PRODUCT_GROUP', 'SALES'), true);

    const { sql } = buildInvoiceAnalysisQuery({ side: 'PURCHASE', groupBy: 'SUPPLIER' });
    assert.match(sql, /FROM purchase_invoices i/);
    assert.match(sql, /FROM purchase_returns r/);
    assert.doesNotMatch(sql, /FROM sales_invoices/);
    assert.match(sql, /COALESCE\(NULLIF\(line\.party_id, ''\), 'NO_SUPPLIER'\) AS group_key/);
  });

  test('a product-group filter binds last and leaves the grouping untouched', () => {
    const { sql, params } = buildInvoiceAnalysisQuery({
      side: 'SALES',
      groupBy: 'PRODUCT_GROUP',
      toDateAD: '2026-07-31',
      productGroup: 'FIXED_ASSET',
    });
    assert.match(sql, /WHERE line\.product_group = \$2/);
    assert.deepEqual(params, ['2026-07-31', 'FIXED_ASSET']);
    assert.match(sql, /GROUP BY 1, 2, 3, 4, 5, 6, 7/);
  });

  test('group keys keep the id so unnamed parties do not collapse into one bucket', () => {
    const customer = buildInvoiceAnalysisQuery({ side: 'SALES', groupBy: 'CUSTOMER' }).sql;
    assert.match(customer, /COALESCE\(NULLIF\(line\.party_id, ''\), 'WALK_IN'\) AS group_key/);
    assert.match(customer, /COALESCE\(NULLIF\(line\.party_name, ''\), 'Walk-in customer'\) AS group_name/);

    const total = buildInvoiceAnalysisQuery({ side: 'SALES', groupBy: 'NONE' }).sql;
    assert.match(total, /'ALL'::text AS group_key/);
  });

  test('product analysis unions all four movements and reads the live stock balance', () => {
    const { sql, params } = buildProductAnalysisQuery({
      fromDateAD: '2026-07-17',
      toDateAD: '2026-07-31',
      branchId: 'BR-9',
    });
    assert.match(sql, /'SALE'::text AS kind/);
    assert.match(sql, /'SALES_RETURN'/);
    assert.match(sql, /'PURCHASE'/);
    assert.match(sql, /'PURCHASE_RETURN'/);
    assert.match(sql, /SUM\(s\.quantity_on_hand\)/);
    assert.match(sql, /s\.branch_id = \$3/);
    assert.match(sql, /line\.product_id <> ''/);
    assert.match(sql, /GROUP BY line\.product_id/);
    assert.deepEqual(params, ['2026-07-17', '2026-07-31', 'BR-9']);
  });
});
