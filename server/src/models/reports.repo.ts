/**
 * Repository for the reports domain — every SQL string and param-list
 * builder for the financial-summary report lives here, following the same
 * pattern as ./inventory.repo.ts and ./auth.repo.ts.
 *
 * reports.controller.ts keeps only HTTP concerns (request shaping, fiscal-
 * year selection, in-memory fallback, response bodies); query text and
 * column lists are defined once in this layer.
 */

// ---------------------------------------------------------------------------
// Shared scope accumulators (dynamic WHERE building, fiscal-year + branch)
// ---------------------------------------------------------------------------

export interface FiscalBranchScope {
  fiscalYearId?: string;
  branchId?: string;
}

export interface AdDateRangeScope {
  startDateAD?: string;
  endDateAD?: string;
  branchId?: string;
}

/** Adds `fiscal_year_id = $n` when a fiscal year is selected. */
export function appendFiscalYearScope(conds: string[], params: unknown[], fiscalYearId?: string): void {
  if (fiscalYearId) {
    params.push(fiscalYearId);
    conds.push(`fiscal_year_id = $${params.length}`);
  }
}

/** Adds `branch_id = $n` when a concrete branch is selected. */
export function appendBranchScope(conds: string[], params: unknown[], branchId?: string): void {
  if (branchId) {
    params.push(branchId);
    conds.push(`branch_id = $${params.length}`);
  }
}

/** Adds an inclusive `[start, end]` date range on an AD date/timestamp column. */
export function appendAdDateRangeScope(
  conds: string[],
  params: unknown[],
  column: string,
  startDateAD?: string,
  endDateAD?: string
): void {
  if (startDateAD && endDateAD) {
    params.push(startDateAD, endDateAD);
    conds.push(`${column} >= $${params.length - 1}`);
    conds.push(`${column} <= $${params.length}`);
  }
}

/** Joins accumulated conditions into the final WHERE clause (or none). */
export function whereClause(conds: string[]): string {
  return conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
}

// ---------------------------------------------------------------------------
// Inventory asset value
// ---------------------------------------------------------------------------

/**
 * Inventory Asset Value: SUM(quantity * cost_price). For any year OTHER than
 * the current fiscal year, inventory is valued from that year's opening-stock
 * ledger (fiscal_year_opening_stock) — the live inventory_stock balance only
 * represents the current fiscal year and must not be reported for past or
 * closed years.
 */
export function buildInventoryValueQuery(opts: {
  useOpeningStock: boolean;
  fiscalYearId?: string;
  branchId?: string;
}): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  if (opts.useOpeningStock) {
    let sql = `SELECT SUM(os.quantity_on_hand * p.cost_price) AS total
                  FROM fiscal_year_opening_stock os
                  JOIN products p ON os.product_id = p.id
                  WHERE os.fiscal_year_id = $1`;
    params.push(opts.fiscalYearId);
    if (opts.branchId) {
      params.push(opts.branchId);
      sql += ` AND os.branch_id = $${params.length}`;
    }
    return { sql, params };
  }
  const conds: string[] = [];
  let sql = `SELECT SUM(s.quantity_on_hand * p.cost_price) AS total
                  FROM inventory_stock s
                  JOIN products p ON s.product_id = p.id`;
  if (opts.branchId) {
    params.push(opts.branchId);
    conds.push(`s.branch_id = $${params.length}`);
  }
  if (conds.length) sql += ` WHERE ${conds.join(' AND ')}`;
  return { sql, params };
}

// ---------------------------------------------------------------------------
// Fixed asset value
// ---------------------------------------------------------------------------

/** Fixed Asset Value: net book value is a live snapshot; no per-FY history. */
export function buildFixedAssetValueQuery(
  hasBranch: boolean,
  branchId?: string
): { sql: string; params: unknown[] } {
  return {
    sql:
      `SELECT SUM(net_book_value) AS total FROM fixed_assets` + (hasBranch ? ' WHERE branch_id = $1' : ''),
    params: hasBranch ? [branchId] : [],
  };
}

// ---------------------------------------------------------------------------
// Accounts payable components
// ---------------------------------------------------------------------------

/**
 * Current-period invoiced totals + VAT input tax.
 *
 * Scoped by fiscal_year_id by default (the reports endpoint's long-standing
 * scope). Passing an explicit AD range scopes by invoice_date_ad instead —
 * that is the bootstrap's scope, so a summary slice can match the bootstrap's
 * own total row-for-row rather than relying on every row carrying the id.
 */
export function buildPurchaseInvoiceTotalsQuery(
  opts: FiscalBranchScope & { startDateAD?: string; endDateAD?: string }
): { sql: string; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (opts.startDateAD && opts.endDateAD) {
    appendAdDateRangeScope(conds, params, 'invoice_date_ad', opts.startDateAD, opts.endDateAD);
  } else {
    appendFiscalYearScope(conds, params, opts.fiscalYearId);
  }
  appendBranchScope(conds, params, opts.branchId);
  conds.push("status = 'POSTED'");
  return {
    sql:
      `SELECT SUM(grand_total) AS total_invoiced, SUM(vat_amount) AS total_vat FROM purchase_invoices` +
      whereClause(conds),
    params,
  };
}

/** Opening-balance carry-forward (same FY + branch scope). */
export function buildVendorOpeningBalanceQuery(opts: FiscalBranchScope): { sql: string; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  appendFiscalYearScope(conds, params, opts.fiscalYearId);
  appendBranchScope(conds, params, opts.branchId);
  return {
    sql:
      `SELECT COALESCE(SUM(opening_balance), 0)::float AS total_ob FROM vendor_opening_balances` +
      whereClause(conds),
    params,
  };
}

/**
 * Posted vendor payments in the same scope. Vendor payments are scoped by
 * payment_date_ad date range (like the bootstrap endpoint), because older
 * payments may have a NULL fiscal_year_id.
 */
export function buildVendorPaymentsQuery(opts: AdDateRangeScope): { sql: string; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  appendAdDateRangeScope(conds, params, 'payment_date_ad', opts.startDateAD, opts.endDateAD);
  appendBranchScope(conds, params, opts.branchId);
  conds.push(`status = 'POSTED'`);
  return {
    sql:
      `SELECT COALESCE(SUM(amount), 0)::float AS total_paid FROM vendor_payments` + whereClause(conds),
    params,
  };
}

// ---------------------------------------------------------------------------
// Damage loss + sales-derived revenue/COGS
// ---------------------------------------------------------------------------

/**
 * Posted purchase returns (debit notes) in scope. A returned purchase reduces
 * accounts payable exactly like a payment, so the bootstrap summary subtracts
 * it; the summary service needs the same term from SQL.
 */
export function buildPurchaseReturnsTotalQuery(
  opts: FiscalBranchScope & { startDateAD?: string; endDateAD?: string }
): { sql: string; params: unknown[] } {
  const conds: string[] = ["status = 'POSTED'"];
  const params: unknown[] = [];
  if (opts.startDateAD && opts.endDateAD) {
    appendAdDateRangeScope(conds, params, 'return_date_ad', opts.startDateAD, opts.endDateAD);
  } else {
    appendFiscalYearScope(conds, params, opts.fiscalYearId);
  }
  appendBranchScope(conds, params, opts.branchId);
  return {
    sql:
      `SELECT COALESCE(SUM(grand_total), 0)::float AS total_returns FROM purchase_returns` +
      whereClause(conds),
    params,
  };
}

/**
 * Damage Loss Value, FY/branch scoped. An explicit AD range (the bootstrap's
 * scope) wins over fiscal_year_id for the same reason as invoice totals.
 */
export function buildDamageLossQuery(
  opts: FiscalBranchScope & { startDateAD?: string; endDateAD?: string }
): { sql: string; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (opts.startDateAD && opts.endDateAD) {
    appendAdDateRangeScope(conds, params, 'date_ad', opts.startDateAD, opts.endDateAD);
  } else {
    appendFiscalYearScope(conds, params, opts.fiscalYearId);
  }
  appendBranchScope(conds, params, opts.branchId);
  return {
    sql: `SELECT SUM(total_value) AS total FROM stock_operations` + whereClause(conds),
    params,
  };
}

/**
 * Trading revenue and COGS, aggregated inside PostgreSQL.
 *
 * SQL twin of `computeTradingFromOps` (server/src/utils/trading.ts);
 * tests/tradingTotals.test.ts proves the two agree. The slice used to select
 * every STOCK_OUT `items` document and parse it in Node on each refresh —
 * hundreds of thousands of line objects at national volume — just to produce
 * two numbers.
 *
 * `jsonb_to_recordset` is deliberate: expanding the array with
 * `jsonb_array_elements` and casting each field made the aggregate slower than
 * the old transfer (measured ~1.8 s vs ~0.35 s at 120k operations), because
 * the JSONB access was repeated per expression. The recordset converts each
 * line once, and the three nested aliases keep revenue/COGS computed once.
 *
 * The rule, per line:
 *  - skip lines that have neither `totalValue` nor `sellingPrice` (asset issues);
 *  - revenue = `totalValue` when truthy, else max(0, qty * sellingPrice - discount);
 *  - COGS = qty * (unitCost || product.costPrice || 0), for qty > 0 only.
 * Numeric strings are accepted by the recordset cast, matching Number(...).
 */
export function buildTradingTotalsQuery(opts: AdDateRangeScope): { sql: string; params: unknown[] } {
  const conds: string[] = [`op.type = 'STOCK_OUT'`];
  const params: unknown[] = [];
  appendAdDateRangeScope(conds, params, 'op.date_ad', opts.startDateAD, opts.endDateAD);
  appendBranchScope(conds, params, opts.branchId);

  return {
    sql: `SELECT
      COALESCE(SUM(line.revenue) FILTER (WHERE line.revenue > 0), 0)::float AS total_revenue,
      COALESCE(SUM(line.qty * line.unit_cost) FILTER (WHERE line.qty > 0), 0)::float AS total_cogs
    FROM (
      SELECT
        item.quantity AS qty,
        CASE
          WHEN item."totalValue" <> 0 THEN item."totalValue"
          ELSE GREATEST(0, item.quantity * COALESCE(item."sellingPrice", 0) - COALESCE(item.discount, 0))
        END AS revenue,
        COALESCE(NULLIF(item."unitCost", 0), p.cost_price, 0) AS unit_cost
      FROM stock_operations op
      CROSS JOIN LATERAL jsonb_to_recordset(
        CASE WHEN jsonb_typeof(op.items) = 'array' THEN op.items ELSE '[]'::jsonb END
      ) AS item("productId" text, quantity numeric, "totalValue" numeric, "sellingPrice" numeric, discount numeric, "unitCost" numeric)
      LEFT JOIN products p ON p.id::text = item."productId"
      ${whereClause(conds)}
        AND (item."totalValue" IS NOT NULL OR item."sellingPrice" IS NOT NULL)
    ) line`,
    params,
  };
}
// ---------------------------------------------------------------------------
// Item-level analysis (Sales / Purchase / Product analysis registers)
// ---------------------------------------------------------------------------
//
// The analysis registers pivot invoice LINES, and a line is not a table here:
// it lives inside each document's `items` JSONB. Expanding it in SQL with
// `jsonb_to_recordset` keeps the whole pivot inside PostgreSQL — the client
// receives one row per (group, product) pair rather than every invoice line in
// the period, which at national volume is hundreds of thousands of objects.
//
// The valued figure is the line's PRE-TAX amount (`subtotal`, then
// qty x price - discount, then `total`). The registers report volume, rate and
// net value; the VAT the operator already sees in the VAT register is not
// re-derived here, so a 13% line and an exempt line contribute the same way.
//
// Both sides share one shape: MAIN lines (a sales invoice or a purchase
// invoice) and RETURN lines (a credit note or a debit note). The controller
// names the MAIN columns per side and builds the row tree from these rows, so
// a group total can never disagree with the sum of its products: both come
// from the same grouped result.

/** Which ledger of documents an analysis reads. */
export type AnalysisSide = 'SALES' | 'PURCHASE';

/** The pivot dimensions each side can group by. */
export type AnalysisGroupBy =
  | 'PRODUCT_GROUP'
  | 'PRODUCT'
  | 'CUSTOMER'
  | 'AGENT'
  | 'AREA'
  | 'BRANCH'
  | 'SUPPLIER'
  | 'NONE';

/**
 * The dimensions each side actually supports. Sales has no supplier, and a
 * purchase has no sales agent or sale area; offering them would render an
 * "Unknown" bucket that means nothing.
 */
export const ANALYSIS_GROUPS: Record<AnalysisSide, AnalysisGroupBy[]> = {
  SALES: ['PRODUCT_GROUP', 'PRODUCT', 'CUSTOMER', 'AGENT', 'AREA', 'BRANCH', 'NONE'],
  PURCHASE: ['PRODUCT_GROUP', 'PRODUCT', 'SUPPLIER', 'BRANCH', 'NONE'],
};

/** True when `value` is a grouping the given side can produce. */
export function isAnalysisGroupBy(value: unknown, side: AnalysisSide): value is AnalysisGroupBy {
  return typeof value === 'string' && (ANALYSIS_GROUPS[side] as string[]).includes(value);
}

export interface AnalysisQueryScope {
  side: AnalysisSide;
  groupBy: AnalysisGroupBy;
  /** Inclusive AD bounds. Omitted means unbounded on that end. */
  fromDateAD?: string;
  toDateAD?: string;
  /** Omitted for the company-level roll-up. */
  branchId?: string;
  /** Product-group NAME (products.product_group stores the name, not the id). */
  productGroup?: string;
}

const ANALYSIS_ITEM_COLUMNS =
  'item("productId" text, "productName" text, sku text, unit text, quantity numeric, "unitPrice" numeric, discount numeric, subtotal numeric, total numeric)';

const ANALYSIS_LINE_VALUE =
  'COALESCE(NULLIF(item.subtotal, 0), item.quantity * COALESCE(item."unitPrice", 0) - COALESCE(item.discount, 0), item.total, 0)';

/** The line-level product columns every branch of the union must produce. */
function analysisLineColumns(): string {
  return `COALESCE(item."productId", '') AS product_id,
      COALESCE(item."productName", p.name, 'Unknown product') AS product_name,
      COALESCE(item.sku, p.sku, '') AS product_code,
      COALESCE(item.unit, p.unit, '') AS unit,
      COALESCE(p.product_group, '') AS product_group,
      COALESCE(item.quantity, 0) AS qty,
      ${ANALYSIS_LINE_VALUE} AS value`;
}

/** Expands one document's `items` array into typed line columns. */
function analysisItems(alias: string): string {
  return `CROSS JOIN LATERAL jsonb_to_recordset(
        CASE WHEN jsonb_typeof(${alias}.items) = 'array' THEN ${alias}.items ELSE '[]'::jsonb END
      ) AS ${ANALYSIS_ITEM_COLUMNS}`;
}

/** MAIN + RETURN lines for the sales side (a voided invoice is not revenue). */
function salesAnalysisLines(scopeSql: (alias: string, dateColumn: string) => string): string {
  return `SELECT 'MAIN'::text AS kind, i.invoice_date_ad AS doc_date, i.branch_id,
        COALESCE(i.customer_id, '') AS party_id, i.customer_name AS party_name,
        COALESCE(i.agent_id, '') AS agent_id, i.agent_name AS agent_name,
        COALESCE(i.area_id, '') AS area_id, i.area_name AS area_name,
        ${analysisLineColumns()}
      FROM sales_invoices i
      ${analysisItems('i')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE i.status = 'POSTED'${scopeSql('i', 'invoice_date_ad')}
      UNION ALL
      SELECT 'RETURN', r.return_date_ad, r.branch_id,
        COALESCE(r.customer_id, ''), r.customer_name,
        ''::text, NULL::text, ''::text, NULL::text,
        ${analysisLineColumns()}
      FROM sales_returns r
      ${analysisItems('r')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE r.status = 'POSTED'${scopeSql('r', 'return_date_ad')}`;
}

/** MAIN + RETURN lines for the purchase side (a cancelled bill is not a purchase). */
function purchaseAnalysisLines(scopeSql: (alias: string, dateColumn: string) => string): string {
  return `SELECT 'MAIN'::text AS kind, i.invoice_date_ad AS doc_date, i.branch_id,
        COALESCE(i.supplier_id, '') AS party_id, i.supplier_name AS party_name,
        ''::text AS agent_id, NULL::text AS agent_name,
        ''::text AS area_id, NULL::text AS area_name,
        ${analysisLineColumns()}
      FROM purchase_invoices i
      ${analysisItems('i')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE i.status = 'POSTED'${scopeSql('i', 'invoice_date_ad')}
      UNION ALL
      SELECT 'RETURN', r.return_date_ad, r.branch_id,
        COALESCE(r.supplier_id, ''), r.supplier_name,
        ''::text, NULL::text, ''::text, NULL::text,
        ${analysisLineColumns()}
      FROM purchase_returns r
      ${analysisItems('r')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE r.status = 'POSTED'${scopeSql('r', 'return_date_ad')}`;
}

/**
 * The three select expressions that identify one group. Ids are kept even when
 * the label is a placeholder, so a customer with no name still groups by its
 * id instead of collapsing into one anonymous bucket with every other one.
 */
function analysisGroupColumns(groupBy: AnalysisGroupBy): { key: string; code: string; name: string } {
  switch (groupBy) {
    case 'PRODUCT_GROUP':
      return {
        key: "COALESCE(pg.code, 'UNGROUPED')",
        code: "COALESCE(pg.code, '')",
        name: "COALESCE(pg.name, 'No product group')",
      };
    case 'PRODUCT':
      return {
        key: "COALESCE(NULLIF(line.product_id, ''), NULLIF(line.product_code, ''), 'UNKNOWN')",
        code: 'line.product_code',
        name: 'line.product_name',
      };
    case 'CUSTOMER':
      return {
        key: "COALESCE(NULLIF(line.party_id, ''), 'WALK_IN')",
        code: 'line.party_id',
        name: "COALESCE(NULLIF(line.party_name, ''), 'Walk-in customer')",
      };
    case 'AGENT':
      return {
        key: "COALESCE(NULLIF(line.agent_id, ''), 'NO_AGENT')",
        code: 'line.agent_id',
        name: "COALESCE(NULLIF(line.agent_name, ''), 'No sales agent')",
      };
    case 'AREA':
      return {
        key: "COALESCE(NULLIF(line.area_id, ''), 'NO_AREA')",
        code: 'line.area_id',
        name: "COALESCE(NULLIF(line.area_name, ''), 'No area')",
      };
    case 'BRANCH':
      return {
        key: "COALESCE(NULLIF(line.branch_id, ''), 'NO_BRANCH')",
        code: "COALESCE(br.code, '')",
        name: "COALESCE(br.name, 'Unassigned branch')",
      };
    case 'SUPPLIER':
      return {
        key: "COALESCE(NULLIF(line.party_id, ''), 'NO_SUPPLIER')",
        code: 'line.party_id',
        name: "COALESCE(NULLIF(line.party_name, ''), 'Unknown supplier')",
      };
    default:
      return { key: "'ALL'::text", code: "''::text", name: "'All items'" };
  }
}

/**
 * One row per (group, product) pair for the requested side and grouping.
 *
 * The product columns are always selected, even when the operator asked for a
 * group-only view: the controller rolls the pairs up into groups and rebuilds
 * the product detail on demand. That keeps one query text (and one plan) for
 * both presentations, so the group total and its products are the same rows.
 */
export function buildInvoiceAnalysisQuery(opts: AnalysisQueryScope): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let fromIdx = 0;
  let toIdx = 0;
  let branchIdx = 0;
  let groupIdx = 0;
  if (opts.fromDateAD) {
    params.push(opts.fromDateAD);
    fromIdx = params.length;
  }
  if (opts.toDateAD) {
    params.push(opts.toDateAD);
    toIdx = params.length;
  }
  if (opts.branchId) {
    params.push(opts.branchId);
    branchIdx = params.length;
  }
  if (opts.productGroup) {
    params.push(opts.productGroup);
    groupIdx = params.length;
  }

  // The same placeholders are referenced by both branches of the union, so one
  // param list scopes the invoice and its return without a second copy.
  const scopeSql = (alias: string, dateColumn: string): string => {
    let sql = '';
    if (fromIdx) sql += ` AND ${alias}.${dateColumn} >= $${fromIdx}`;
    if (toIdx) sql += ` AND ${alias}.${dateColumn} <= $${toIdx}`;
    if (branchIdx) sql += ` AND ${alias}.branch_id = $${branchIdx}`;
    return sql;
  };

  const lines =
    opts.side === 'SALES' ? salesAnalysisLines(scopeSql) : purchaseAnalysisLines(scopeSql);
  const group = analysisGroupColumns(opts.groupBy);
  const productFilter = groupIdx ? ` WHERE line.product_group = $${groupIdx}` : '';

  const sql = `WITH line AS (
      ${lines}
    )
    SELECT
      ${group.key} AS group_key,
      ${group.code} AS group_code,
      ${group.name} AS group_name,
      line.product_id AS product_id,
      line.product_code AS product_code,
      line.product_name AS product_name,
      line.unit AS unit,
      COALESCE(SUM(line.qty) FILTER (WHERE line.kind = 'MAIN'), 0)::float AS main_qty,
      COALESCE(SUM(line.value) FILTER (WHERE line.kind = 'MAIN'), 0)::float AS main_value,
      COALESCE(SUM(line.qty) FILTER (WHERE line.kind = 'RETURN'), 0)::float AS return_qty,
      COALESCE(SUM(line.value) FILTER (WHERE line.kind = 'RETURN'), 0)::float AS return_value,
      MAX(line.doc_date) FILTER (WHERE line.kind = 'MAIN') AS last_date
    FROM line
    LEFT JOIN branches br ON br.id = line.branch_id
    LEFT JOIN product_groups pg ON pg.name = line.product_group${productFilter}
    GROUP BY 1, 2, 3, 4, 5, 6, 7
    ORDER BY 1, 6`;

  return { sql, params };
}

export interface ProductAnalysisScope {
  fromDateAD?: string;
  toDateAD?: string;
  branchId?: string;
  productGroup?: string;
}

/**
 * One row per product across all four movements: sold, returned, purchased and
 * returned to the supplier. Stock on hand is the live branch balance (the
 * period scopes the movements, not the balance), which is what makes the
 * margin column usable next to an inventory count.
 */
export function buildProductAnalysisQuery(opts: ProductAnalysisScope): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let fromIdx = 0;
  let toIdx = 0;
  let branchIdx = 0;
  let groupIdx = 0;
  if (opts.fromDateAD) {
    params.push(opts.fromDateAD);
    fromIdx = params.length;
  }
  if (opts.toDateAD) {
    params.push(opts.toDateAD);
    toIdx = params.length;
  }
  if (opts.branchId) {
    params.push(opts.branchId);
    branchIdx = params.length;
  }
  if (opts.productGroup) {
    params.push(opts.productGroup);
    groupIdx = params.length;
  }

  const scopeSql = (alias: string, dateColumn: string): string => {
    let sql = '';
    if (fromIdx) sql += ` AND ${alias}.${dateColumn} >= $${fromIdx}`;
    if (toIdx) sql += ` AND ${alias}.${dateColumn} <= $${toIdx}`;
    if (branchIdx) sql += ` AND ${alias}.branch_id = $${branchIdx}`;
    return sql;
  };

  const branchStock = branchIdx ? ` AND s.branch_id = $${branchIdx}` : '';
  const where: string[] = [`line.product_id <> ''`];
  if (groupIdx) where.push(`line.product_group = $${groupIdx}`);

  const sql = `WITH line AS (
      SELECT 'SALE'::text AS kind, i.invoice_date_ad AS doc_date, i.branch_id,
        ${analysisLineColumns()}
      FROM sales_invoices i
      ${analysisItems('i')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE i.status = 'POSTED'${scopeSql('i', 'invoice_date_ad')}
      UNION ALL
      SELECT 'SALES_RETURN', r.return_date_ad, r.branch_id,
        ${analysisLineColumns()}
      FROM sales_returns r
      ${analysisItems('r')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE r.status = 'POSTED'${scopeSql('r', 'return_date_ad')}
      UNION ALL
      SELECT 'PURCHASE', i.invoice_date_ad, i.branch_id,
        ${analysisLineColumns()}
      FROM purchase_invoices i
      ${analysisItems('i')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE i.status = 'POSTED'${scopeSql('i', 'invoice_date_ad')}
      UNION ALL
      SELECT 'PURCHASE_RETURN', r.return_date_ad, r.branch_id,
        ${analysisLineColumns()}
      FROM purchase_returns r
      ${analysisItems('r')}
      LEFT JOIN products p ON p.id::text = item."productId"
      WHERE r.status = 'POSTED'${scopeSql('r', 'return_date_ad')}
    )
    SELECT
      line.product_id AS product_id,
      MIN(line.product_code) AS product_code,
      MIN(line.product_name) AS product_name,
      MIN(line.product_group) AS product_group,
      MIN(line.unit) AS unit,
      COALESCE(SUM(line.qty) FILTER (WHERE line.kind = 'SALE'), 0)::float AS sold_qty,
      COALESCE(SUM(line.value) FILTER (WHERE line.kind = 'SALE'), 0)::float AS sold_value,
      COALESCE(SUM(line.qty) FILTER (WHERE line.kind = 'SALES_RETURN'), 0)::float AS sales_return_qty,
      COALESCE(SUM(line.value) FILTER (WHERE line.kind = 'SALES_RETURN'), 0)::float AS sales_return_value,
      COALESCE(SUM(line.qty) FILTER (WHERE line.kind = 'PURCHASE'), 0)::float AS purchased_qty,
      COALESCE(SUM(line.value) FILTER (WHERE line.kind = 'PURCHASE'), 0)::float AS purchased_value,
      COALESCE(SUM(line.qty) FILTER (WHERE line.kind = 'PURCHASE_RETURN'), 0)::float AS purchase_return_qty,
      COALESCE(SUM(line.value) FILTER (WHERE line.kind = 'PURCHASE_RETURN'), 0)::float AS purchase_return_value,
      MAX(line.doc_date) FILTER (WHERE line.kind = 'SALE') AS last_sold_date,
      MAX(line.doc_date) FILTER (WHERE line.kind = 'PURCHASE') AS last_purchased_date,
      COALESCE(MAX(p.cost_price), 0)::float AS product_cost_price,
      (SELECT COALESCE(SUM(s.quantity_on_hand), 0)::float
         FROM inventory_stock s
        WHERE s.product_id::text = line.product_id${branchStock}) AS stock_on_hand
    FROM line
    LEFT JOIN products p ON p.id::text = line.product_id
    WHERE ${where.join(' AND ')}
    GROUP BY line.product_id
    ORDER BY sold_value DESC, product_name`;

  return { sql, params };
}
