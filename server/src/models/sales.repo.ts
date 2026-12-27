/**
 * Repository for the sales domain — every SQL string and param-list builder
 * for sales invoices and sales returns lives here, following the same pattern
 * as ./procurement.repo.ts.
 *
 * sales.controller.ts keeps only HTTP concerns (request shaping, cache
 * updates, audit logging, response bodies); query text and column lists are
 * defined once in this layer.
 */
import { businessDateAD } from '../../../shared/businessDate';

// ---------------------------------------------------------------------------
// Sales Invoices (INV-…)
// ---------------------------------------------------------------------------

export const SI_SELECT_COLUMNS =
  'id, invoice_number AS "invoiceNumber", customer_id AS "customerId", customer_name AS "customerName", branch_id AS "branchId", invoice_date_ad AS "invoiceDateAD", invoice_date_bs AS "invoiceDateBS", bill_terms_id AS "billTermsId", due_date_ad AS "dueDateAD", due_date_bs AS "dueDateBS", area_id AS "areaId", area_name AS "areaName", agent_id AS "agentId", agent_name AS "agentName", taxable_amount AS "taxableAmount", vat_amount AS "vatAmount", tsc_amount AS "tscAmount", non_taxable_amount AS "nonTaxableAmount", grand_total AS "grandTotal", payment_status AS "paymentStatus", payment_method AS "paymentMethod", amount_paid AS "amountPaid", status, notes, items, fiscal_year_id AS "fiscalYearId", is_demo AS "isDemo", created_by AS "createdBy", created_at AS "createdAt", (SELECT j.memo FROM gl_journals j WHERE j.source_type = \'SALES_INVOICE\' AND j.source_id = sales_invoices.id ORDER BY j.created_at DESC LIMIT 1) AS "narration"';

export function buildSalesInvoiceListSql(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${SI_SELECT_COLUMNS} FROM sales_invoices` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export interface SalesInvoiceQueryOptions {
  branchId?: unknown;
  /** Exact customer master id, used by the customer-ledger Receive action. */
  customerId?: unknown;
  /** Maps to payment_status (UNPAID / PARTIAL / PAID / …). */
  status?: unknown;
  /** Free-text search across invoice # and customer name. */
  query?: unknown;
  /** Inclusive lower bound on invoice_date_ad, AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on invoice_date_ad, AD YYYY-MM-DD. */
  dateToAD?: unknown;
  /**
   * Only invoices that can still receive money: posted, with an open balance.
   * The customer-ledger Receive Payment list asks for this server-side, so a
   * customer's open invoices are never hidden behind a page of settled ones.
   */
  openOnly?: unknown;
}

/** WHERE fragment shared by the sales-invoices count and paged list queries. */
export function buildSalesInvoiceWhere(opts: SalesInvoiceQueryOptions): { whereSql: string; params: unknown[] } {
  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (opts.branchId && opts.branchId !== 'ALL') {
    params.push(opts.branchId as string);
    whereSql += ` AND branch_id = $${params.length}`;
  }
  if (typeof opts.customerId === 'string' && opts.customerId.trim()) {
    params.push(opts.customerId.trim());
    whereSql += ` AND customer_id = $${params.length}`;
  }
  if (opts.status && opts.status !== 'ALL') {
    params.push(opts.status as string);
    whereSql += ` AND payment_status = $${params.length}`;
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    const like = `%${opts.query.trim().toLowerCase()}%`;
    params.push(like);
    whereSql += ` AND (LOWER(invoice_number) LIKE $${params.length}` +
      ` OR LOWER(customer_name) LIKE $${params.length})`;
  }
  if (typeof opts.dateFromAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFromAD)) {
    params.push(opts.dateFromAD);
    whereSql += ` AND invoice_date_ad >= $${params.length}::date`;
  }
  if (typeof opts.dateToAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateToAD)) {
    params.push(opts.dateToAD);
    whereSql += ` AND invoice_date_ad <= $${params.length}::date`;
  }
  if (opts.openOnly === true || opts.openOnly === '1' || opts.openOnly === 'true') {
    // `status` is the invoice document state; the money state is amount_paid.
    // The half-cent tolerance is the same one the receipt path uses, so an
    // invoice rounded to its total is not offered as "open".
    whereSql += ` AND status = 'POSTED' AND amount_paid < grand_total - 0.005`;
  }
  return { whereSql, params };
}

/** Filtered row count for the paged envelope. */
export function buildSalesInvoiceCountQuery(opts: SalesInvoiceQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSalesInvoiceWhere(opts);
  return { sql: 'SELECT COUNT(*)::int AS count FROM sales_invoices' + whereSql, params };
}

/** Paged sales-invoices list query (1-indexed page, clamped LIMIT/OFFSET). */
export function buildSalesInvoicePagedQuery(opts: SalesInvoiceQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSalesInvoiceWhere(opts);
  let sql = `SELECT ${SI_SELECT_COLUMNS} FROM sales_invoices` + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  } else {
    // SCALE-2: CSV/PDF `all=1` and the legacy filtered array are bounded.
    sql += ' LIMIT 10000';
  }
  return { sql, params };
}

/**
 * SCALE-2 keyset page: stable `(created_at, id)` descending. The cursor is the
 * last row's pair, so a concurrent insert cannot move later rows onto or off
 * this page. One extra row is read to decide `hasMore` without COUNT(*).
 */
export function buildSalesInvoiceKeysetQuery(
  opts: SalesInvoiceQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[]; limit: number } {
  const { whereSql, params } = buildSalesInvoiceWhere(opts);
  let sql = `SELECT ${SI_SELECT_COLUMNS} FROM sales_invoices` + whereSql;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params, limit };
}

/**
 * SCALE-3: `sales_invoices` is partitioned by `invoice_date_ad`; the month child
 * must exist before the invoice lands, or the row falls into
 * `sales_invoices_default` and can never be pruned. Same single-SQL-function
 * path the boot provisioner and `check:partitions` use.
 */
export const ENSURE_SALES_INVOICE_PARTITION_SQL =
  'SELECT ensure_sales_invoice_month_partition($1::date)';

export const SI_INSERT_SQL = `INSERT INTO sales_invoices (
   id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs,
   bill_terms_id, due_date_ad, due_date_bs, area_id, area_name, agent_id, agent_name,
   taxable_amount, vat_amount, tsc_amount, non_taxable_amount, grand_total,
   payment_status, payment_method, amount_paid, notes, items
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`;

export function siInsertParams(inv: Record<string, any>, itemsJson: string): unknown[] {
  return [
    inv.id,
    inv.invoiceNumber,
    inv.customerId || null,
    inv.customerName || 'Walk-in Customer',
    inv.branchId,
    inv.invoiceDateAD,
    inv.invoiceDateBS,
    inv.billTermsId || null,
    inv.dueDateAD || null,
    inv.dueDateBS || null,
    inv.areaId || null,
    inv.areaName || null,
    inv.agentId || null,
    inv.agentName || null,
    Number(inv.taxableAmount) || 0,
    Number(inv.vatAmount) || 0,
    Number(inv.tscAmount) || 0,
    Number(inv.nonTaxableAmount) || 0,
    Number(inv.grandTotal) || 0,
    inv.paymentStatus || 'UNPAID',
    inv.paymentMethod || 'CREDIT',
    Number(inv.amountPaid) || 0,
    inv.notes || '',
    itemsJson,
  ];
}

/** Finds a sales invoice by id or number (duplicate guard + return lookups). */
export const SI_FIND_SQL =
  'SELECT id, invoice_number AS "invoiceNumber", branch_id AS "branchId", items FROM sales_invoices WHERE id = $1 OR invoice_number = $1 LIMIT 1';

/** Duplicate guard before insert. */
export const SI_EXISTS_SQL = 'SELECT 1 FROM sales_invoices WHERE id = $1 OR invoice_number = $2 LIMIT 1';

/** Loads one invoice (with its status and items) by id or invoice number. */
export const SI_FIND_ONE_SQL =
  `SELECT ${SI_SELECT_COLUMNS} FROM sales_invoices WHERE id = $1 OR invoice_number = $1 LIMIT 1`;

/**
 * Deducts sold stock from the branch. The WHERE quantity_on_hand >= qty guard
 * makes the UPDATE affect 0 rows when stock is insufficient — the controller
 * must check rowCount and abort the transaction (no negative stock).
 *
 * `average_cost` is returned in the SAME locked read so COGS is valued at the
 * moving weighted-average cost that was in force when the units left, not at
 * the product master's standard cost or a later price change.
 */
export const SI_DEDUCT_STOCK_SQL = `UPDATE inventory_stock
 SET quantity_on_hand = quantity_on_hand - $1, last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $2 AND branch_id = $3 AND quantity_on_hand >= $1
 RETURNING quantity_on_hand, average_cost`;

/**
 * H5 (audit 2026-11-28): deducts an entire invoice's stock in ONE statement.
 *
 * The controller used to run `SI_DEDUCT_STOCK_SQL` once per line: an n-line
 * invoice meant n sequential round trips inside the transaction, each holding
 * its row lock a little longer (contention on the hottest table in the
 * database). Here the wanted quantity is summed per product and deducted as a
 * set.
 *
 * The all-or-nothing rule is unchanged: a product that cannot cover its total
 * matches no row, so `RETURNING` comes back short, the caller compares the row
 * count with the number of distinct products and aborts the transaction - the
 * rows that DID update are rolled back with it.
 */
export const SI_DEDUCT_STOCK_BATCH_SQL = `WITH want AS (
  SELECT product_id, SUM(quantity)::int AS quantity
    FROM unnest($1::text[], $2::int[]) AS v(product_id, quantity)
   GROUP BY product_id
), deducted AS (
  UPDATE inventory_stock s
     SET quantity_on_hand = s.quantity_on_hand - w.quantity,
         last_updated = CURRENT_TIMESTAMP
    FROM want w
   WHERE s.product_id = w.product_id
     AND s.branch_id = $3
     AND s.quantity_on_hand >= w.quantity
  RETURNING s.product_id, s.quantity_on_hand, s.average_cost
)
SELECT product_id, quantity_on_hand, average_cost FROM deducted`;

/** Restores stock when a sales invoice is cancelled/deleted. */
export const SI_RESTORE_STOCK_SQL = `UPDATE inventory_stock
 SET quantity_on_hand = quantity_on_hand + $1, last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $2 AND branch_id = $3
 RETURNING quantity_on_hand`;

/**
 * Appends a SALES_INVOICE ledger row (negative quantity change). Mirrors
 * PI_TXN_LOG_SQL. `stockBefore` is the TRUE quantity_on_hand before the sale
 * (post-update balance minus the change); when omitted the row degrades to
 * the old placeholder shape (before 0 / after |changed|) instead of lying
 * about a balance it never read.
 */
export const SI_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

export function siTxnLogParams(inv: Record<string, any>, item: Record<string, any>, branchId: string, itemIndex = 0, stockBefore?: number, unitCostOverride?: number): unknown[] {
  const changed = -(Math.abs(Number(item.quantity)) || 0);
  const before = Number.isFinite(Number(stockBefore)) ? Math.max(0, Number(stockBefore)) : 0;
  return [
    `txn-${Date.now()}-${item.productId}-si-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'SALES_INVOICE',
    before,
    changed,
    Math.max(0, before + changed),
    Number.isFinite(Number(unitCostOverride)) ? Number(unitCostOverride) : Number(item.unitPrice) || 0,
    inv.invoiceNumber,
    inv.invoiceDateAD || businessDateAD(),
    inv.invoiceDateBS || (() => { throw new Error('sales-invoice insert requires invoiceDateBS resolved from bs_day_records'); })(),
  ];
}

// ---------------------------------------------------------------------------
// Sales invoice serial claim (serial_log IN_STOCK → CUSTOMER_ASSIGNED)
// ---------------------------------------------------------------------------

// The resolution lock the sales claim used to own (`SI_LOCK_SERIAL_SQL`) moved
// to the shared serial gate (Slice 2): SERIAL_GATE_LOCK_SQL in
// ../models/inventory.repo.ts, driven by ../services/serialGate.service.ts.

/** History entry appended to every claimed serial (mirrors SR_SERIAL_FLIP_SQL). */
export function siClaimSerialParams(
  inv: Record<string, any>,
  history: unknown[],
  serialKeys: string[]
): unknown[] {
  return [inv.customerId || null, inv.customerName || null, inv.invoiceNumber, JSON.stringify(history), serialKeys];
}

/**
 * Claims the locked serials for this invoice: IN_STOCK → CUSTOMER_ASSIGNED,
 * stamped with the buyer and the invoice number. Sales Returns later flip
 * them back with SR_SERIAL_FLIP_SQL. The status predicate means a serial that
 * slipped to another state between lock and claim makes rowCount miss, which
 * the caller turns into a rollback instead of a silent sell.
 */
export const SI_CLAIM_SERIAL_SQL = `UPDATE serial_log
 SET status = 'CUSTOMER_ASSIGNED',
     customer_id = $1,
     customer_name = $2,
     source_type = 'SALES_INVOICE',
     source_id = $3,
     history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $4::jsonb)::text,
     updated_at = CURRENT_TIMESTAMP
 WHERE lower(trim(device_serial)) = ANY($5::text[])
   AND status = 'IN_STOCK'`;

// ---------------------------------------------------------------------------
// Sales invoice cancel / void (POST /api/sales-invoices/:id/cancel)
// ---------------------------------------------------------------------------

/**
 * Locks the invoice row for the cancel transaction. FOR UPDATE serialises the
 * void against a concurrent payment/return touching the same invoice, and the
 * returned columns are exactly what the guards and the reversal need.
 */
export const SI_LOCK_FOR_CANCEL_SQL = `SELECT id, invoice_number AS "invoiceNumber",
 branch_id AS "branchId", status, amount_paid AS "amountPaid", items
 FROM sales_invoices
 WHERE id = $1 OR invoice_number = $1
 FOR UPDATE`;

/**
 * Marks the invoice CANCELLED. The `status = 'POSTED'` predicate makes the flip
 * race-safe: a second concurrent void finds 0 rows and the controller rolls
 * back instead of double-restoring stock.
 */
export const SI_CANCEL_SQL = `UPDATE sales_invoices
 SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP
 WHERE (id = $1 OR invoice_number = $1) AND status = 'POSTED'`;

/** Posted receipts must be reversed before the invoice they pay can be voided. */
export const SI_BLOCKING_PAYMENTS_SQL = `SELECT count(*)::int AS count
 FROM customer_payments
 WHERE (invoice_id = $1 OR invoice_number = $1) AND status = 'POSTED'`;

/** Live credit notes must be cancelled before their invoice is voided. */
export const SI_BLOCKING_RETURNS_SQL = `SELECT count(*)::int AS count
 FROM sales_returns
 WHERE (original_invoice_id = $1 OR original_invoice_number = $1) AND status <> 'CANCELLED'`;

/**
 * The serials this invoice still holds claimed (one row per unit), locked so a
 * concurrent sale/return of the same units cannot slip in mid-cancel. Returns
 * rows that a sales return already flipped back, so they are never released
 * twice (returns are blocked by SI_BLOCKING_RETURNS_SQL anyway).
 */
export const SI_CLAIMED_SERIALS_SQL = `SELECT device_serial
 FROM serial_log
 WHERE source_type = 'SALES_INVOICE' AND source_id = $1 AND status = 'CUSTOMER_ASSIGNED'
 FOR UPDATE`;

/**
 * Releases the claimed serials: CUSTOMER_ASSIGNED → IN_STOCK, customer stamp
 * cleared, history entry appended (mirrors SR_SERIAL_FLIP_SQL). The source_*
 * columns stay stamped with the original sale so provenance survives; the
 * history records why the unit came back.
 */
export const SI_RELEASE_SERIAL_SQL = `UPDATE serial_log
 SET status = 'IN_STOCK',
     customer_id = NULL,
     customer_name = NULL,
     history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $1::jsonb)::text,
     updated_at = CURRENT_TIMESTAMP
 WHERE device_serial = ANY($2::text[])
   AND status = 'CUSTOMER_ASSIGNED'`;

/**
 * Appends the compensating ledger row for a cancelled invoice — the same
 * column order as SI_TXN_LOG_SQL, but with change_type
 * SALES_INVOICE_CANCELLED, a POSITIVE quantity (the sale wrote negative) and
 * the cancellation date, so the movement ledger nets the sale back to zero
 * and the reversal stays distinguishable from the original sale.
 */
export function siCancelTxnLogParams(
  inv: Record<string, any>,
  item: Record<string, any>,
  branchId: string,
  itemIndex = 0,
  cancelDate?: { ad: string; bs: string },
  stockBefore?: number,
  unitCostOverride?: number
): unknown[] {
  const changed = Math.abs(Number(item.quantity)) || 0;
  const before = Number.isFinite(Number(stockBefore)) ? Math.max(0, Number(stockBefore)) : 0;
  return [
    `txn-${Date.now()}-${item.productId}-sic-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'SALES_INVOICE_CANCELLED',
    before,
    changed,
    before + changed,
    Number.isFinite(Number(unitCostOverride)) ? Number(unitCostOverride) : Number(item.unitPrice) || 0,
    inv.invoiceNumber,
    cancelDate?.ad || inv.invoiceDateAD || businessDateAD(),
    cancelDate?.bs || inv.invoiceDateBS || (() => { throw new Error('sales-invoice cancel requires a BS date resolved from bs_day_records'); })(),
  ];
}

// ---------------------------------------------------------------------------
// Sales Returns (Credit Notes, CN-…)
// ---------------------------------------------------------------------------

export const SR_SELECT_COLUMNS =
  'id, return_number AS "returnNumber", original_invoice_id AS "originalInvoiceId", original_invoice_number AS "originalInvoiceNumber", customer_id AS "customerId", customer_name AS "customerName", branch_id AS "branchId", return_date_ad AS "returnDateAD", return_date_bs AS "returnDateBS", reason, restockable, notes, taxable_amount AS "taxableAmount", vat_amount AS "vatAmount", tsc_amount AS "tscAmount", non_taxable_amount AS "nonTaxableAmount", grand_total AS "grandTotal", status, items, fiscal_year_id AS "fiscalYearId", is_demo AS "isDemo", created_by AS "createdBy", created_at AS "createdAt"';

export function buildSalesReturnListSql(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${SR_SELECT_COLUMNS} FROM sales_returns` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export interface SalesReturnQueryOptions {
  branchId?: unknown;
  status?: unknown;
  /** Free-text search across return #, original invoice #, customer and the items blob. */
  query?: unknown;
  /** Inclusive lower bound on return_date_ad, AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on return_date_ad, AD YYYY-MM-DD. */
  dateToAD?: unknown;
}

/** WHERE fragment shared by the sales-returns count and paged list queries. */
export function buildSalesReturnWhere(opts: SalesReturnQueryOptions): { whereSql: string; params: unknown[] } {
  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (opts.branchId && opts.branchId !== 'ALL') {
    params.push(opts.branchId as string);
    whereSql += ` AND branch_id = $${params.length}`;
  }
  if (opts.status && opts.status !== 'ALL') {
    params.push(opts.status as string);
    whereSql += ` AND status = $${params.length}`;
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    const like = `%${opts.query.trim().toLowerCase()}%`;
    params.push(like);
    // Generated search projection + trigram GIN (schema.sql §B2).
    whereSql += ` AND search_text LIKE $${params.length}`;
  }
  if (typeof opts.dateFromAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFromAD)) {
    params.push(opts.dateFromAD);
    whereSql += ` AND return_date_ad >= $${params.length}::date`;
  }
  if (typeof opts.dateToAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateToAD)) {
    params.push(opts.dateToAD);
    whereSql += ` AND return_date_ad <= $${params.length}::date`;
  }
  return { whereSql, params };
}

/** Filtered row count for the paged envelope. */
export function buildSalesReturnCountQuery(opts: SalesReturnQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSalesReturnWhere(opts);
  return { sql: 'SELECT COUNT(*)::int AS count FROM sales_returns' + whereSql, params };
}

/** Paged sales-returns list query (1-indexed page, clamped LIMIT/OFFSET). */
export function buildSalesReturnPagedQuery(opts: SalesReturnQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSalesReturnWhere(opts);
  let sql = `SELECT ${SR_SELECT_COLUMNS} FROM sales_returns` + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  }
  return { sql, params };
}

/** SCALE-2 keyset page: `(created_at, id)` descending, one extra row for hasMore. */
export function buildSalesReturnKeysetQuery(
  opts: SalesReturnQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[]; limit: number } {
  const { whereSql, params } = buildSalesReturnWhere(opts);
  let sql = `SELECT ${SR_SELECT_COLUMNS} FROM sales_returns` + whereSql;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params, limit };
}

export const SR_INSERT_SQL = `INSERT INTO sales_returns (
   id, return_number, original_invoice_id, original_invoice_number, customer_id, customer_name, branch_id,
   return_date_ad, return_date_bs, reason, restockable, notes, taxable_amount, vat_amount,
   tsc_amount, non_taxable_amount, grand_total, status, items
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`;

export function srInsertParams(ret: Record<string, any>, itemsJson: string): unknown[] {
  return [
    ret.id,
    ret.returnNumber,
    ret.originalInvoiceId || null,
    ret.originalInvoiceNumber || null,
    ret.customerId || null,
    ret.customerName || 'Walk-in Customer',
    ret.branchId,
    ret.returnDateAD,
    ret.returnDateBS,
    ret.reason || 'DEFECTIVE',
    ret.restockable !== false,
    ret.notes || '',
    Number(ret.taxableAmount) || 0,
    Number(ret.vatAmount) || 0,
    Number(ret.tscAmount) || 0,
    Number(ret.nonTaxableAmount) || 0,
    Number(ret.grandTotal) || 0,
    ret.status || 'POSTED',
    itemsJson,
  ];
}

/** Finds a return by id or number (duplicate guard before insert). */
export const SR_EXISTS_SQL = 'SELECT 1 FROM sales_returns WHERE id = $1 OR return_number = $2 LIMIT 1';

/** Locks the original sales-invoice row for the over-return calculation. */
export const SR_LOCK_INVOICE_SQL =
  'SELECT id, invoice_number AS "invoiceNumber", branch_id AS "branchId", customer_id AS "customerId", customer_name AS "customerName", status, items FROM sales_invoices WHERE id = $1 OR invoice_number = $1 FOR UPDATE';

/** Total already-returned quantity for one (invoice, product) pair across POSTED returns. */
export const SR_RETURNED_QTY_SQL =
  `SELECT COALESCE(SUM((item->>'quantity')::numeric), 0)::float AS returned_qty
   FROM sales_returns, jsonb_array_elements(items) AS item
   WHERE original_invoice_id = $1 AND item->>'productId' = $2 AND status = 'POSTED'`;

/**
 * Restocks a returned unit at the cost the original sale relieved. The moving
 * average is re-weighted by that value in the same statement, so the stock
 * row's book value and the inventory account stay on one cost basis even when
 * purchases moved the average since the sale. Non-restockable returns skip
 * this and the unit is presumed damaged.
 */
export const SR_RESTOCK_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
 VALUES ($1, $2, $3, $4, $5, 5)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   average_cost = CASE
     WHEN inventory_stock.quantity_on_hand + EXCLUDED.quantity_on_hand > 0
     THEN ROUND((
       inventory_stock.quantity_on_hand * inventory_stock.average_cost +
       EXCLUDED.quantity_on_hand * EXCLUDED.average_cost
     ) / (inventory_stock.quantity_on_hand + EXCLUDED.quantity_on_hand), 4)
     ELSE inventory_stock.average_cost
   END,
   quantity_on_hand = inventory_stock.quantity_on_hand + $4,
   last_updated = CURRENT_TIMESTAMP
 RETURNING quantity_on_hand`;

export function srRestockParams(branchId: string, item: Record<string, any>, unitCost = 0): unknown[] {
  return [
    `stk-${branchId.toLowerCase()}-${item.productId}`,
    item.productId,
    branchId,
    Math.abs(Number(item.quantity)) || 0,
    Math.max(0, Number(unitCost) || 0),
  ];
}

/**
 * The cost each unit of an invoice was issued at, recovered from the invoice's
 * own SALES_INVOICE movement rows (quantity_changed × unit_cost). A return must
 * relieve the same value the sale did; a legacy invoice with no movement row
 * has nothing to reuse, so the caller refuses instead of guessing.
 */
export const SR_ISSUE_COSTS_SQL = `SELECT product_id AS "productId",
  COALESCE(SUM(-quantity_changed), 0)::float AS "quantity",
  COALESCE(SUM(-quantity_changed * unit_cost), 0)::float AS "value"
FROM transaction_logs
WHERE reference_doc_id = $1
  AND change_type = 'SALES_INVOICE'
  AND product_id = ANY($2::text[])
GROUP BY product_id`;

/**
 * Deducts stock again when a posted sales return is cancelled. The return's
 * issue cost is removed from the row's value too, so cancelling the credit note
 * restores the pre-return weighted average instead of leaving its value behind.
 */
export const SR_REDEDUCT_STOCK_SQL = `UPDATE inventory_stock
 SET average_cost = CASE
       WHEN quantity_on_hand - $1 > 0
       THEN GREATEST(0, ROUND((quantity_on_hand * average_cost - $1 * $2) / (quantity_on_hand - $1), 4))
       ELSE 0
     END,
     quantity_on_hand = quantity_on_hand - $1,
     last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $3 AND branch_id = $4 AND quantity_on_hand >= $1
 RETURNING quantity_on_hand`;

/** Cancels a return only while it is still POSTED (idempotent no-op otherwise). */
export const SR_CANCEL_SQL = `UPDATE sales_returns SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'POSTED'`;

/** Appends a SALES_RETURN ledger row (positive quantity change). Mirrors PI_TXN_LOG_SQL. */
export const SR_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

export function srTxnLogParams(ret: Record<string, any>, item: Record<string, any>, branchId: string, itemIndex = 0, stockBefore?: number, unitCostOverride?: number): unknown[] {
  const changed = Math.abs(Number(item.quantity)) || 0;
  const before = Number.isFinite(Number(stockBefore)) ? Math.max(0, Number(stockBefore)) : 0;
  return [
    `txn-${Date.now()}-${item.productId}-sr-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'SALES_RETURN',
    before,
    changed,
    before + changed,
    Number.isFinite(Number(unitCostOverride)) ? Number(unitCostOverride) : Number(item.unitPrice) || 0,
    ret.returnNumber,
    ret.returnDateAD || businessDateAD(),
    ret.returnDateBS || (() => { throw new Error('sales-return insert requires returnDateBS resolved from bs_day_records'); })(),
  ];
}

/**
 * Compensating SALES_RETURN_CANCELLED ledger row: cancelling a posted return
 * re-deducts the restocked units, so the ledger nets the return back to zero
 * with a negative mirror of the original SALES_RETURN row.
 */
export const SR_CANCEL_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

export function srCancelTxnLogParams(
  ret: Record<string, any>,
  item: Record<string, any>,
  branchId: string,
  itemIndex: number,
  stockBefore: number,
  cancelDate: { ad: string; bs: string },
  unitCostOverride?: number
): unknown[] {
  const changed = -(Math.abs(Number(item.quantity)) || 0);
  const before = Math.max(0, Number(stockBefore) || 0);
  return [
    `txn-${Date.now()}-${item.productId}-src-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'SALES_RETURN_CANCELLED',
    before,
    changed,
    Math.max(0, before + changed),
    Number.isFinite(Number(unitCostOverride)) ? Number(unitCostOverride) : Number(item.unitPrice) || 0,
    ret.returnNumber,
    cancelDate.ad,
    cancelDate.bs,
  ];
}

/** Loads one sales return by id or number (cancel flow). */
export const SR_FIND_ONE_SQL = `SELECT ${SR_SELECT_COLUMNS} FROM sales_returns WHERE id = $1 OR return_number = $1 LIMIT 1`;

// ---------------------------------------------------------------------------
// Customer Receivables Ledger
// ---------------------------------------------------------------------------

/** Sales invoices for one customer — receivables-ledger debit lines. */
export const LEDGER_CUSTOMER_INVOICES_SQL =
  `SELECT id, invoice_number AS "invoiceNumber", branch_id AS "branchId",
          invoice_date_ad AS "invoiceDateAD", invoice_date_bs AS "invoiceDateBS",
          grand_total AS "grandTotal", amount_paid AS "amountPaid",
          payment_status AS "paymentStatus", notes
   FROM sales_invoices
   WHERE customer_id = $1 OR (customer_id IS NULL AND (LOWER(customer_name) = LOWER($2) OR LOWER(customer_name) LIKE LOWER($3)))`;

/** Posted sales returns (credit notes) for one customer — receivables-ledger credit lines. */
export const LEDGER_CUSTOMER_RETURNS_SQL =
  `SELECT id, return_number AS "returnNumber", original_invoice_number AS "originalInvoiceNumber",
          branch_id AS "branchId", return_date_ad AS "returnDateAD", return_date_bs AS "returnDateBS",
          grand_total AS "grandTotal", notes
   FROM sales_returns
   WHERE status = 'POSTED'
     AND (customer_id = $1 OR (customer_id IS NULL AND (LOWER(customer_name) = LOWER($2) OR LOWER(customer_name) LIKE LOWER($3))))`;

/**
 * Flips serial-tracked units when a sales return posts (back to IN_STOCK) or
 * when its cancellation re-issues them (back to SOLD). history_json is a TEXT
 * JSON array; the append keeps the {status, sourceType, sourceId, dateAD,
 * notes} entry shape used by serials.service.ts.
 */
/**
 * Flips the returned units back, but only the ones whose current state is what
 * the return reverses ($4). A serial that another transaction already returned,
 * sold or damaged makes rowCount miss, which the caller turns into a rollback
 * instead of silently rewriting an unrelated unit. Comparison is
 * case-insensitive because the scan that named it was (SI claim matches
 * lower(trim(...))).
 */
export const SR_SERIAL_FLIP_SQL = `UPDATE serial_log
 SET status = $2,
     customer_id = NULL,
     customer_name = NULL,
     updated_at = CURRENT_TIMESTAMP,
     history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $3::jsonb)::text
 WHERE lower(trim(device_serial)) = ANY($1::text[])
   AND status = ANY($4::text[])`;

/**
 * Non-restockable sales returns route their units into the damage register
 * instead of restocking them (reason RETURN_DAMAGE; status IDENTIFIED so the
 * existing damage/disposal workflow picks them up).
 */
export const SR_DAMAGE_INSERT_SQL = `INSERT INTO damage_records (
   id, damage_reference, product_id, branch_id, quantity_damaged, unit_cost, total_cost,
   damage_date_ad, damage_date_bs, damage_reason, status, notes, is_demo, created_by
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'RETURN_DAMAGE', 'IDENTIFIED', $10, FALSE, $11)`;

export function srDamageInsertParams(
  ret: Record<string, any>,
  item: Record<string, any>,
  branchId: string,
  damageReference: string,
  createdBy: string | undefined
): unknown[] {
  const qty = Math.abs(Number(item.quantity)) || 0;
  const unitCost = Number(item.unitPrice) || 0;
  return [
    `dmg-${ret.id}-${damageReference.split('-').pop()}`,
    damageReference,
    item.productId,
    branchId,
    qty,
    unitCost,
    Math.round(qty * unitCost * 100) / 100,
    ret.returnDateAD,
    ret.returnDateBS || '',
    `Sales return ${ret.returnNumber} (non-restockable)${ret.notes ? ` — ${ret.notes}` : ''}`,
    createdBy || 'sales-return',
  ];
}

/** Cancels the damage rows created by a non-restockable return when it is cancelled. */
export const SR_DAMAGE_CANCEL_SQL = `UPDATE damage_records
 SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP
 WHERE damage_reference LIKE $1 AND status = 'IDENTIFIED'`;

/** Approves a DRAFT return: flips status only while still DRAFT (race-safe). */
export const SR_POST_DRAFT_SQL = `UPDATE sales_returns SET status = 'POSTED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'DRAFT'`;

/** Cancels a DRAFT return (no stock effect — it never posted). */
export const SR_CANCEL_DRAFT_SQL = `UPDATE sales_returns SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'DRAFT'`;

// ---------------------------------------------------------------------------
// Customer Payments Sub-ledger (CR-… cash receipts / BR-… bank receipts)
// ---------------------------------------------------------------------------

export const CP_INSERT_SQL = `INSERT INTO customer_payments (
   id, payment_number, customer_id, customer_name, branch_id, invoice_id, invoice_number,
   payment_date_ad, payment_date_bs, amount, payment_method, bank_name, bank_branch,
   account_number, cheque_number, cheque_date_ad, cheque_date_bs, transaction_reference,
   settlement_account_id, provider_code, provider_transaction_id, gross_amount, fee_amount,
   net_amount, notes, status, created_by
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, 'POSTED', $26)`;

export function cpInsertParams(p: Record<string, any>): unknown[] {
  return [
    p.id,
    p.paymentNumber,
    p.customerId || null,
    p.customerName || 'Walk-in Customer',
    p.branchId || null,
    p.invoiceId || null,
    p.invoiceNumber || null,
    p.paymentDateAD,
    p.paymentDateBS || null,
    Number(p.amount),
    p.paymentMethod || 'CASH',
    p.bankName || null,
    p.bankBranch || null,
    p.accountNumber || null,
    p.chequeNumber || null,
    p.chequeDateAD || null,
    p.chequeDateBS || null,
    p.transactionReference || null,
    p.settlementAccountId || null,
    p.providerCode || null,
    p.providerTransactionId || null,
    p.grossAmount === undefined ? null : Number(p.grossAmount),
    Number(p.feeAmount) || 0,
    p.netAmount === undefined ? null : Number(p.netAmount),
    p.notes || null,
    p.createdBy || 'system',
  ];
}

/** A provider transaction id identifies one receipt; a retry must not post twice. */
export const CP_PROVIDER_TXN_EXISTS_SQL = `SELECT id
FROM customer_payments
WHERE provider_code = $1 AND provider_transaction_id = $2
LIMIT 1`;

/** Locks a payment row (FOR UPDATE) before a status transition. */
export const CP_LOCK_STATUS_SQL = 'SELECT status FROM customer_payments WHERE id = $1 FOR UPDATE';

/** Full payment row, so a reversal works from PostgreSQL, not just the mirror. */
export const CP_FIND_BY_ID_SQL = `SELECT id,
  payment_number AS "paymentNumber",
  customer_id AS "customerId",
  customer_name AS "customerName",
  branch_id AS "branchId",
  invoice_id AS "invoiceId",
  invoice_number AS "invoiceNumber",
  payment_date_ad::text AS "paymentDateAD",
  payment_date_bs AS "paymentDateBS",
  amount::numeric AS amount,
  payment_method AS "paymentMethod",
  bank_name AS "bankName",
  bank_branch AS "bankBranch",
  account_number AS "accountNumber",
  cheque_number AS "chequeNumber",
  cheque_date_ad::text AS "chequeDateAD",
  cheque_date_bs AS "chequeDateBS",
  transaction_reference AS "transactionReference",
  settlement_account_id AS "settlementAccountId",
  provider_code AS "providerCode",
  provider_transaction_id AS "providerTransactionId",
  gross_amount::numeric AS "grossAmount",
  fee_amount::numeric AS "feeAmount",
  net_amount::numeric AS "netAmount",
  (SELECT provider_code FROM gl_accounts a WHERE a.id = customer_payments.settlement_account_id) AS "settlementProviderCode",
  (SELECT code FROM gl_accounts a WHERE a.id = customer_payments.settlement_account_id) AS "settlementAccountCode",
  (SELECT name FROM gl_accounts a WHERE a.id = customer_payments.settlement_account_id) AS "settlementAccountName",
  notes,
  status,
  reversal_reason AS "reversalReason",
  reversed_by AS "reversedBy",
  reversed_at_ad AS "reversedAtAD",
  original_payment_id AS "originalPaymentId",
  fiscal_year_id AS "fiscalYearId",
  is_demo AS "isDemo",
  created_by AS "createdBy",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
FROM customer_payments
WHERE id = $1`;

/** Reverses a payment (mirrors VP_REVERSE_SQL). */
export const CP_REVERSE_SQL = `UPDATE customer_payments SET
   status = 'REVERSED',
   reversal_reason = $1,
   reversed_by = $2,
   reversed_at_ad = CURRENT_TIMESTAMP,
   updated_at = CURRENT_TIMESTAMP
 WHERE id = $3 AND status = 'POSTED'`;

/** A provider refund is not a receipt reversal; it gets its own status. */
export const CP_REFUND_SQL = `UPDATE customer_payments SET
   status = 'REFUNDED',
   reversal_reason = $1,
   reversed_by = $2,
   reversed_at_ad = CURRENT_TIMESTAMP,
   updated_at = CURRENT_TIMESTAMP
 WHERE id = $3 AND status = 'POSTED'`;

/** A chargeback stays an expense, so the receipt is marked separately. */
export const CP_CHARGEBACK_SQL = `UPDATE customer_payments SET
   status = 'CHARGEBACK',
   reversal_reason = $1,
   reversed_by = $2,
   reversed_at_ad = CURRENT_TIMESTAMP,
   updated_at = CURRENT_TIMESTAMP
 WHERE id = $3 AND status = 'POSTED'`;

// ---------------------------------------------------------------------------
// Customer receipt allocations (one receipt → one or more invoices)
// ---------------------------------------------------------------------------

export const CPA_INSERT_SQL = `INSERT INTO customer_payment_allocations (
   id, payment_id, invoice_id, amount, status
 ) VALUES ($1, $2, $3, $4, 'POSTED')`;

export function cpaInsertParams(a: Record<string, any>): unknown[] {
  return [a.id, a.paymentId, a.invoiceId, Number(a.amount)];
}

/** Posted allocations are what a reversal must undo, in invoice order. */
export const CPA_LIST_POSTED_BY_PAYMENT_SQL = `SELECT
   invoice_id AS "invoiceId",
   amount::numeric AS amount
 FROM customer_payment_allocations
 WHERE payment_id = $1 AND status = 'POSTED'
 ORDER BY invoice_id ASC`;

/** Mark every posted allocation of one receipt reversed; returns the amounts. */
export const CPA_REVERSE_BY_PAYMENT_SQL = `UPDATE customer_payment_allocations SET
   status = 'REVERSED',
   reversed_at = CURRENT_TIMESTAMP,
   reversed_by = $2,
   reversal_reason = $3
 WHERE payment_id = $1 AND status = 'POSTED'
 RETURNING invoice_id AS "invoiceId", amount::numeric AS amount`;

/** Settled gross on one receipt; used before allowing refund/reversal. */
export const CP_SETTLED_GROSS_SQL = `SELECT COALESCE(SUM(gross_amount), 0)::numeric AS "settledGross"
FROM payment_settlements
WHERE customer_payment_id = $1 AND status = 'POSTED'`;

/**
 * Applies a payment to its sales invoice (additive amount_paid + status case).
 * The WHERE clause is the last line of defence against double/over-allocation:
 * even if the caller's row lock were lost, an update that would push the
 * invoice past its grand total affects zero rows and must be refused.
 */
export const SI_RECORD_PAYMENT_SQL = `UPDATE sales_invoices SET
   amount_paid = amount_paid + $1,
   payment_status = CASE WHEN (amount_paid + $1) >= grand_total THEN 'PAID' ELSE 'PARTIAL' END,
   updated_at = CURRENT_TIMESTAMP
 WHERE id = $2
   AND status = 'POSTED'
   AND amount_paid + $1 <= grand_total + 0.005`;

/**
 * Lock the invoice before applying a receipt. The lock is what makes the
 * remaining-balance check safe against two concurrent payment requests; the
 * caller reads grand_total/amount_paid from this row, not from a stale mirror.
 */
export const SI_LOCK_FOR_PAYMENT_SQL = `SELECT
   id,
   invoice_number AS "invoiceNumber",
   branch_id AS "branchId",
   customer_id AS "customerId",
   status,
   grand_total::numeric AS "grandTotal",
   amount_paid::numeric AS "amountPaid"
 FROM sales_invoices
 WHERE id = $1 OR invoice_number = $1
 FOR UPDATE`;

/** Restores an invoice balance after reversing one payment (mirrors PI_UNDO_PAYMENT_SQL). */
export const SI_UNDO_PAYMENT_SQL = `UPDATE sales_invoices SET
   amount_paid = GREATEST(0, amount_paid - $1),
   payment_status = CASE WHEN (amount_paid - $1) >= grand_total THEN 'PAID'
                         WHEN (amount_paid - $1) > 0 THEN 'PARTIAL'
                         ELSE 'UNPAID' END,
   updated_at = CURRENT_TIMESTAMP
 WHERE id = $2`;

/** Posted customer payments for the receivables ledger (FK match + name fallback). */
export const LEDGER_CUSTOMER_PAYMENTS_SQL =
  `SELECT id, payment_number AS "paymentNumber", customer_id AS "customerId",
          customer_name AS "customerName", branch_id AS "branchId",
          invoice_id AS "invoiceId", invoice_number AS "invoiceNumber",
          payment_date_ad AS "paymentDateAD", payment_date_bs AS "paymentDateBS",
          amount, payment_method AS "paymentMethod", cheque_number AS "chequeNumber",
          notes, status
   FROM customer_payments
   WHERE customer_id = $1 OR (customer_id IS NULL AND (LOWER(customer_name) = LOWER($2) OR LOWER(customer_name) LIKE LOWER($3)))`;
