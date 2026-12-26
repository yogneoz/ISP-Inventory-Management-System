/**
 * Repository for the procurement domain — every SQL string and param-list
 * builder for purchase orders, purchase invoices, vendor payments, and the
 * vendor ledger lives here, following the same pattern as ./bootstrap.repo.ts.
 *
 * procurement.controller.ts keeps only HTTP concerns (request shaping, cache
 * updates, audit logging, response bodies); query text and column lists are
 * defined once in this layer.
 */
import { businessDateAD } from '../../../shared/businessDate';

// ---------------------------------------------------------------------------
// Purchase Orders
// ---------------------------------------------------------------------------

export const PO_SELECT_COLUMNS =
  'id, po_number AS "poNumber", supplier_id AS "supplierId", supplier_name AS "supplierName", branch_id AS "branchId", order_date_ad AS "orderDateAD", order_date_bs AS "orderDateBS", expected_delivery_date_ad AS "expectedDeliveryDateAD", expected_delivery_date_bs AS "expectedDeliveryDateBS", status, subtotal_amount AS "subtotalAmount", tax_amount AS "taxAmount", total_amount AS "totalAmount", notes, items, created_at AS "createdAt", (SELECT j.memo FROM gl_journals j WHERE j.source_type = \'PURCHASE_INVOICE\' AND j.source_id = purchase_invoices.id ORDER BY j.created_at DESC LIMIT 1) AS "narration"';

export function buildPoListSql(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${PO_SELECT_COLUMNS} FROM purchase_orders` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export interface PurchaseOrderQueryOptions {
  branchId?: unknown;
  status?: unknown;
  /** Exact case-insensitive supplier-name match (register vendor filter). */
  supplier?: unknown;
  /** Free-text search across PO number, supplier name and the items blob. */
  query?: unknown;
  /** Inclusive lower bound on order_date_ad, AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on order_date_ad, AD YYYY-MM-DD. */
  dateToAD?: unknown;
}

/**
 * Builds the purchase-orders WHERE fragment (starting with ' WHERE 1=1')
 * shared by the paged list, the aggregate (count + value sums) and the
 * per-status count queries.
 */
export function buildPurchaseOrderWhere(opts: PurchaseOrderQueryOptions): { whereSql: string; params: unknown[] } {
  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (opts.branchId && opts.branchId !== 'ALL') {
    params.push(opts.branchId as string);
    whereSql += ` AND branch_id = $${params.length}`;
  }
  if (opts.status && opts.status !== 'ALL') {
    // One status keeps the equality shape the register has always used; a
    // comma-separated list (the pending-alerts read) becomes a single
    // ANY(...) predicate so the caller fetches only open POs instead of the
    // whole fiscal-year ledger.
    const statuses = String(opts.status)
      .split(',')
      .map((status) => status.trim())
      .filter(Boolean);
    if (statuses.length === 1) {
      params.push(statuses[0]);
      whereSql += ` AND status = $${params.length}`;
    } else if (statuses.length > 1) {
      params.push(statuses);
      whereSql += ` AND status = ANY($${params.length}::text[])`;
    }
  }
  if (opts.supplier && typeof opts.supplier === 'string' && opts.supplier.trim() && opts.supplier !== 'ALL') {
    params.push(opts.supplier.trim().toLowerCase());
    whereSql += ` AND LOWER(supplier_name) = $${params.length}`;
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    const like = `%${opts.query.trim().toLowerCase()}%`;
    params.push(like);
    // One generated, lower-cased projection per table; the trigram GIN in
    // schema.sql is built on this exact expression. Searching the columns
    // individually here would force a seq scan because the OR mixes indexed
    // and unindexed branches (docs/architecture-backlog.md §B2).
    whereSql += ` AND search_text LIKE $${params.length}`;
  }
  if (typeof opts.dateFromAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFromAD)) {
    params.push(opts.dateFromAD);
    whereSql += ` AND order_date_ad >= $${params.length}::date`;
  }
  if (typeof opts.dateToAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateToAD)) {
    params.push(opts.dateToAD);
    whereSql += ` AND order_date_ad <= $${params.length}::date`;
  }
  return { whereSql, params };
}

/** Count + pending/received value sums over the same filter (register KPIs). */
export function buildPurchaseOrderAggregateQuery(opts: PurchaseOrderQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseOrderWhere(opts);
  const sql =
    'SELECT COUNT(*)::int AS count, ' +
    "COALESCE(SUM(total_amount) FILTER (WHERE status <> 'RECEIVED' AND status <> 'CANCELLED'), 0)::float AS pending_value, " +
    "COALESCE(SUM(total_amount) FILTER (WHERE status = 'RECEIVED'), 0)::float AS received_value " +
    'FROM purchase_orders' + whereSql;
  return { sql, params };
}

/** Per-status counts with the same filter fragment (register KPI cards). */
export function buildPurchaseOrderStatusCountQuery(opts: PurchaseOrderQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseOrderWhere(opts);
  return { sql: 'SELECT status, COUNT(*)::int AS count FROM purchase_orders' + whereSql + ' GROUP BY status', params };
}

/** Paged purchase-orders list query (1-indexed page, clamped LIMIT/OFFSET). */
export function buildPurchaseOrderPagedQuery(opts: PurchaseOrderQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseOrderWhere(opts);
  let sql = `SELECT ${PO_SELECT_COLUMNS} FROM purchase_orders` + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  }
  return { sql, params };
}

/** SCALE-3 cursor page over `(created_at, id)` descending. */
export function buildPurchaseOrderKeysetQuery(
  opts: PurchaseOrderQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseOrderWhere(opts);
  let sql = `SELECT ${PO_SELECT_COLUMNS} FROM purchase_orders${whereSql}`;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params };
}

export const PO_UPSERT_SQL = `INSERT INTO purchase_orders (
   id, po_number, supplier_id, supplier_name, branch_id, order_date_ad, order_date_bs, expected_delivery_date_ad, expected_delivery_date_bs, status, subtotal_amount, tax_amount, total_amount, notes, items
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
 ON CONFLICT (id) DO UPDATE SET
   status = EXCLUDED.status,
   subtotal_amount = EXCLUDED.subtotal_amount,
   tax_amount = EXCLUDED.tax_amount,
   total_amount = EXCLUDED.total_amount,
   notes = EXCLUDED.notes,
   items = EXCLUDED.items;`;

export function poUpsertParams(po: Record<string, any>, itemsJson: string): unknown[] {
  return [
    po.id,
    po.poNumber,
    po.supplierId || null,
    po.supplierName || 'Vendor',
    po.branchId || 'WH001',
    po.orderDateAd,
    po.orderDateBs,
    po.expectedDeliveryDateAD || po.expectedDeliveryDateAd || null,
    po.expectedDeliveryDateBS || null,
    po.status || 'DRAFT',
    po.subtotalAmount,
    po.taxAmount,
    po.totalAmount,
    po.notes || '',
    itemsJson,
  ];
}

export const PO_UPDATE_SQL = `UPDATE purchase_orders SET
   supplier_name = $1, branch_id = $2, status = $3, subtotal_amount = $4, tax_amount = $5, total_amount = $6, notes = $7, items = $8
 WHERE id = $9;`;

export function poUpdateParams(po: Record<string, any>, itemsJson: string, id: string): unknown[] {
  return [
    po.supplierName,
    po.branchId,
    po.status,
    po.subtotalAmount,
    po.taxAmount,
    po.totalAmount,
    po.notes,
    itemsJson,
    id,
  ];
}

export const PO_FIND_FOR_DELETE_SQL =
  'SELECT id, po_number AS "poNumber", status, items, branch_id AS "branchId" FROM purchase_orders WHERE id = $1';

export const PO_DELETE_SQL = 'DELETE FROM purchase_orders WHERE id = $1';

export const PO_FIND_BY_REF_SQL =
  'SELECT id, po_number AS "poNumber", supplier_name AS "supplierName", branch_id AS "branchId", status, items FROM purchase_orders WHERE id = $1 OR po_number = $1 LIMIT 1';

/** Print read: every header field the PDF prints, including both dates. */
export const PO_PRINT_SELECT_SQL =
  `SELECT ${PO_SELECT_COLUMNS} FROM purchase_orders WHERE id = $1 OR po_number = $1 LIMIT 1`;

export const PO_MARK_STATUS_SQL = 'UPDATE purchase_orders SET status = $1 WHERE id = $2 OR po_number = $2';

/** Reserves incoming stock for a PO item (upsert with additive incoming_qty). */
export const PO_INCOMING_STOCK_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, incoming_qty)
 VALUES ($1, $2, $3, 0, $4)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   incoming_qty = inventory_stock.incoming_qty + EXCLUDED.incoming_qty,
   last_updated = CURRENT_TIMESTAMP;`;

export function poIncomingStockParams(branchId: string, item: Record<string, any>): unknown[] {
  return [`stk-${branchId.toLowerCase()}-${item.productId}`, item.productId, branchId, Number(item.quantity) || 0];
}

/** Releases reserved incoming stock when a PO is deleted. */
export const PO_RELEASE_INCOMING_SQL = `UPDATE inventory_stock SET incoming_qty = GREATEST(0, incoming_qty - $1), last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $2 AND branch_id = $3`;

// ---------------------------------------------------------------------------
// Purchase Invoices
// ---------------------------------------------------------------------------

export const PI_SELECT_COLUMNS =
  'id, invoice_number AS "invoiceNumber", po_reference_id AS "poReferenceId", vendor_bill_number AS "vendorBillNumber", vendor_bill_date_ad AS "vendorBillDateAD", vendor_bill_date_bs AS "vendorBillDateBS", supplier_id AS "supplierId", supplier_name AS "supplierName", branch_id AS "branchId", invoice_date_ad AS "invoiceDateAD", invoice_date_bs AS "invoiceDateBS", bill_terms_id AS "billTermsId", due_date_ad AS "dueDateAD", due_date_bs AS "dueDateBS", taxable_amount AS "taxableAmount", vat_amount AS "vatAmount", non_taxable_amount AS "nonTaxableAmount", grand_total AS "grandTotal", payment_status AS "paymentStatus", status, payment_method AS "paymentMethod", amount_paid AS "amountPaid", notes, items, created_at AS "createdAt", (SELECT j.memo FROM gl_journals j WHERE j.source_type = \'PURCHASE_INVOICE\' AND j.source_id = purchase_invoices.id ORDER BY j.created_at DESC LIMIT 1) AS "narration"';

export function buildPiListSql(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${PI_SELECT_COLUMNS} FROM purchase_invoices` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export interface PurchaseInvoiceQueryOptions {
  branchId?: unknown;
  paymentStatus?: unknown;
  /** Exact case-insensitive supplier-name match (register vendor filter). */
  supplier?: unknown;
  /** Free-text search across invoice #, vendor bill #, supplier and items. */
  query?: unknown;
  /** Inclusive lower bound on invoice_date_ad, AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on invoice_date_ad, AD YYYY-MM-DD. */
  dateToAD?: unknown;
  /** Input-VAT slice: TAXABLE reads vat_amount > 0, ZERO reads vat_amount = 0. */
  vatType?: unknown;
}

/**
 * Builds the purchase-invoices WHERE fragment (starting with ' WHERE 1=1')
 * shared by the paged list, the aggregate (count + amount sums) and the
 * per-payment-status count queries.
 */
export function buildPurchaseInvoiceWhere(opts: PurchaseInvoiceQueryOptions): { whereSql: string; params: unknown[] } {
  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (opts.branchId && opts.branchId !== 'ALL') {
    params.push(opts.branchId as string);
    whereSql += ` AND branch_id = $${params.length}`;
  }
  if (opts.paymentStatus && opts.paymentStatus !== 'ALL') {
    params.push(opts.paymentStatus as string);
    whereSql += ` AND payment_status = $${params.length} AND status <> 'CANCELLED'`;
  }
  if (opts.supplier && typeof opts.supplier === 'string' && opts.supplier.trim() && opts.supplier !== 'ALL') {
    params.push(opts.supplier.trim().toLowerCase());
    whereSql += ` AND LOWER(supplier_name) = $${params.length}`;
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    const like = `%${opts.query.trim().toLowerCase()}%`;
    params.push(like);
    whereSql += ` AND search_text LIKE $${params.length}`;
  }
  if (typeof opts.dateFromAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFromAD)) {
    params.push(opts.dateFromAD);
    whereSql += ` AND invoice_date_ad >= $${params.length}::date`;
  }
  if (typeof opts.dateToAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateToAD)) {
    params.push(opts.dateToAD);
    whereSql += ` AND invoice_date_ad <= $${params.length}::date`;
  }
  // The Purchase VAT Register's own rate switch is a server filter so its
  // totals come from the same aggregate as Purchase Bills, never from a
  // truncated client slice.
  if (opts.vatType === 'TAXABLE') {
    whereSql += ' AND COALESCE(vat_amount, 0) > 0';
  } else if (opts.vatType === 'ZERO') {
    whereSql += ' AND COALESCE(vat_amount, 0) = 0';
  }
  return { whereSql, params };
}

/** Count + taxable/VAT/grand/unpaid sums over the same filter (register KPIs). */
export function buildPurchaseInvoiceAggregateQuery(opts: PurchaseInvoiceQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseInvoiceWhere(opts);
  const sql =
    'SELECT COUNT(*)::int AS count, ' +
    `COALESCE(SUM(taxable_amount) FILTER (WHERE status <> 'CANCELLED'), 0)::float AS taxable_sum, ` +
    `COALESCE(SUM(vat_amount) FILTER (WHERE status <> 'CANCELLED'), 0)::float AS vat_sum, ` +
    `COALESCE(SUM(grand_total) FILTER (WHERE status <> 'CANCELLED'), 0)::float AS grand_sum, ` +
    `COALESCE(SUM(grand_total - amount_paid) FILTER (WHERE status <> 'CANCELLED'), 0)::float AS unpaid_sum ` +
    'FROM purchase_invoices' + whereSql;
  return { sql, params };
}

/** Per-payment-status counts with the same filter fragment. */
export function buildPurchaseInvoiceStatusCountQuery(opts: PurchaseInvoiceQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseInvoiceWhere(opts);
  return {
    sql:
      "SELECT CASE WHEN status = 'CANCELLED' THEN 'CANCELLED' ELSE payment_status END AS status, " +
      'COUNT(*)::int AS count FROM purchase_invoices' + whereSql + ' GROUP BY 1',
    params,
  };
}

/** Paged purchase-invoices list query (1-indexed page, clamped LIMIT/OFFSET). */
export function buildPurchaseInvoicePagedQuery(opts: PurchaseInvoiceQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseInvoiceWhere(opts);
  let sql = `SELECT ${PI_SELECT_COLUMNS} FROM purchase_invoices` + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  }
  return { sql, params };
}

/** SCALE-3 cursor page over `(created_at, id)` descending. */
export function buildPurchaseInvoiceKeysetQuery(
  opts: PurchaseInvoiceQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseInvoiceWhere(opts);
  let sql = `SELECT ${PI_SELECT_COLUMNS} FROM purchase_invoices${whereSql}`;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params };
}

export const PI_UPSERT_SQL = `INSERT INTO purchase_invoices (
   id, invoice_number, po_reference_id, vendor_bill_number, vendor_bill_date_ad, vendor_bill_date_bs, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs, bill_terms_id, due_date_ad, due_date_bs, taxable_amount, vat_amount, non_taxable_amount, grand_total, payment_status, payment_method, amount_paid, notes, items
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
 ON CONFLICT (id) DO UPDATE SET
   payment_status = EXCLUDED.payment_status,
   payment_method = EXCLUDED.payment_method,
   amount_paid = EXCLUDED.amount_paid,
   notes = EXCLUDED.notes,
   items = EXCLUDED.items;`;

export function piUpsertParams(inv: Record<string, any>, itemsJson: string): unknown[] {
  return [
    inv.id,
    inv.invoiceNumber,
    inv.poReferenceId || inv.poId || null,
    inv.vendorBillNumber || null,
    inv.vendorBillDateAD || inv.vendorBillDateAd || null,
    inv.vendorBillDateBS || inv.vendorBillDateBs || null,
    inv.supplierId,
    inv.supplierName || 'Vendor',
    inv.branchId,
    inv.invoiceDateAD,
    inv.invoiceDateBS,
    inv.billTermsId || null,
    inv.dueDateAD || inv.dueDateAd || null,
    inv.dueDateBS || inv.dueDateBs || null,
    Number(inv.taxableAmount) || 0,
    Number(inv.vatAmount) || 0,
    Number(inv.nonTaxableAmount) || 0,
    Number(inv.grandTotal) || 0,
    inv.paymentStatus || 'UNPAID',
    inv.paymentMethod || 'CREDIT',
    Number(inv.amountPaid) || 0,
    inv.notes || '',
    itemsJson,
  ];
}

/**
 * Receives stock for an invoice item and keeps the moving weighted-average
 * cost in step: the new average is (old qty × old average + received qty ×
 * unit price) / (old qty + received qty). $5 is the bill's unit price. The
 * arithmetic runs inside the same row lock as the quantity change, so two
 * concurrent receipts cannot lose each other's value.
 */
export const PI_RECEIVE_STOCK_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
 VALUES ($1, $2, $3, $4, $5, 5)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   average_cost = CASE
     WHEN inventory_stock.quantity_on_hand + EXCLUDED.quantity_on_hand > 0
     THEN ROUND((
       inventory_stock.quantity_on_hand * inventory_stock.average_cost +
       EXCLUDED.quantity_on_hand * EXCLUDED.average_cost
     ) / (inventory_stock.quantity_on_hand + EXCLUDED.quantity_on_hand), 4)
     ELSE 0
   END,
   quantity_on_hand = inventory_stock.quantity_on_hand + EXCLUDED.quantity_on_hand,
   last_updated = CURRENT_TIMESTAMP
 RETURNING quantity_on_hand, average_cost`;

export function piReceiveStockParams(branchId: string, item: Record<string, any>): unknown[] {
  return [`stk-${branchId.toLowerCase()}-${item.productId}`, item.productId, branchId, Number(item.quantity) || 0];
}

/**
 * Appends a PURCHASE_INVOICE transaction log row for an invoice item.
 * `itemIndex` (position of the item on the invoice) keeps the ledger-row id
 * unique when one invoice carries the same product twice, or two invoices
 * for the same product commit in the same millisecond.
 */
export const PI_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

/**
 * PURCHASE_INVOICE ledger row. `stockBefore` is the TRUE quantity_on_hand
 * before the receipt (RETURNING balance minus the change); when omitted the
 * row degrades to the old placeholder shape instead of inventing a balance.
 */
export function piTxnLogParams(inv: Record<string, any>, item: Record<string, any>, branchId: string, itemIndex = 0, stockBefore?: number): unknown[] {
  const changed = Number(item.quantity) || 0;
  const before = Number.isFinite(Number(stockBefore)) ? Math.max(0, Number(stockBefore)) : 0;
  return [
    `txn-${Date.now()}-${item.productId}-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'PURCHASE_INVOICE',
    before,
    changed,
    before + changed,
    Number(item.unitPrice) || 0,
    inv.invoiceNumber,
    inv.invoiceDateAD || businessDateAD(),
    inv.invoiceDateBS || (() => { throw new Error('purchase-invoice insert requires invoiceDateBS resolved from bs_day_records'); })(),
  ];
}

export const PI_DELETE_SQL = 'DELETE FROM purchase_invoices WHERE id = $1';

/** Locks one posted invoice for cancellation. */
export const PI_FIND_FOR_CANCEL_SQL = `SELECT id, invoice_number AS "invoiceNumber", po_reference_id AS "poReferenceId", vendor_bill_number AS "vendorBillNumber", branch_id AS "branchId", supplier_id AS "supplierId", supplier_name AS "supplierName", grand_total AS "grandTotal", vat_amount AS "vatAmount", amount_paid AS "amountPaid", status, notes, items FROM purchase_invoices WHERE id = $1 FOR UPDATE`;

/** Posted vendor payments must be reversed before cancelling the bill. */
export const PI_BLOCKING_PAYMENTS_SQL = `SELECT count(*)::int AS count FROM vendor_payments WHERE invoice_id = $1 AND status = 'POSTED'`;

/** Live purchase returns must be cancelled before cancelling the bill. */
export const PI_BLOCKING_RETURNS_SQL = `SELECT count(*)::int AS count FROM purchase_returns WHERE original_invoice_id = $1 AND status <> 'CANCELLED'`;

export const PI_CANCEL_SQL = `UPDATE purchase_invoices SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'POSTED' RETURNING id`;

/** Records a payment against an invoice (additive amount_paid + status case). */
export const PI_RECORD_PAYMENT_SQL = `UPDATE purchase_invoices SET
   amount_paid = amount_paid + $1,
   payment_status = CASE WHEN (amount_paid + $1) >= grand_total THEN 'PAID' ELSE 'PARTIAL' END
 WHERE id = $2;`;

/** Resets an invoice to fully unpaid (payment reversal). */
export const PI_RESET_PAYMENT_SQL = `UPDATE purchase_invoices SET
   amount_paid = 0,
   payment_status = 'UNPAID'
 WHERE id = $1`;

/** Restores an invoice balance after reversing one payment. */
export const PI_UNDO_PAYMENT_SQL = `UPDATE purchase_invoices SET
   amount_paid = GREATEST(0, amount_paid - $1),
   payment_status = CASE WHEN (amount_paid - $1) >= grand_total THEN 'PAID'
                         WHEN (amount_paid - $1) > 0 THEN 'PARTIAL'
                         ELSE 'UNPAID' END
 WHERE id = $2`;

/**
 * Reverses received stock for a deleted invoice, guarding on quantity.
 *
 * The moving average is rewound by the value the receipt added ($1 × $4): a
 * purchase of qty q at cost c raised the value by q·c, so removing it must
 * lower both quantity and value by the same amounts. When the last unit goes,
 * the average resets to zero rather than keeping a meaningless stale cost.
 */
export const PI_REVERSE_STOCK_SQL = `UPDATE inventory_stock SET
 average_cost = CASE
   WHEN quantity_on_hand > $1 AND quantity_on_hand > 0
   THEN GREATEST(0, ROUND((
     quantity_on_hand * average_cost - $1 * $4
   ) / (quantity_on_hand - $1), 4))
   ELSE 0
 END,
 quantity_on_hand = quantity_on_hand - $1,
 last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $2 AND branch_id = $3 AND quantity_on_hand >= $1
 RETURNING quantity_on_hand, average_cost`;

/**
 * Compensating PURCHASE_INVOICE_CANCELLED ledger row written when an invoice
 * is deleted: the original receipt row stays (audit immutability), so the
 * deletion must reverse it out of the movement ledger with a positive mirror
 * row carrying the same reference document.
 */
export const PI_CANCEL_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

export function piCancelTxnLogParams(
  inv: Record<string, any>,
  item: Record<string, any>,
  branchId: string,
  itemIndex: number,
  stockBefore: number,
  cancelDate: { ad: string; bs: string }
): unknown[] {
  const changed = Number(item.quantity) || 0;
  const before = Math.max(0, Number(stockBefore) || 0);
  return [
    `txn-${Date.now()}-${item.productId}-pic-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'PURCHASE_INVOICE_CANCELLED',
    before,
    changed,
    before + changed,
    Number(item.unitPrice) || 0,
    inv.invoiceNumber,
    cancelDate.ad,
    cancelDate.bs,
  ];
}

export const CDR_ASSIGNED_CHECK_SQL =
  `SELECT 1 FROM customer_device_records
   WHERE device_serial = ANY($1::text[]) AND purchase_bill_ref = ANY($2::text[]) AND status <> 'IN_STOCK' LIMIT 1`;

export const CDR_IN_STOCK_DELETE_SQL =
  `DELETE FROM customer_device_records
   WHERE device_serial = ANY($1::text[]) AND purchase_bill_ref = ANY($2::text[]) AND status = 'IN_STOCK'`;

/** Locks an invoice row (FOR UPDATE) for read-modify-write payment updates. */
export const PI_LOCK_FOR_UPDATE_SQL =
  'SELECT amount_paid AS "amountPaid", grand_total AS "grandTotal", status FROM purchase_invoices WHERE id = $1 FOR UPDATE';

/** Reads the post-update balance of an invoice inside the same transaction. */
export const PI_BALANCE_AFTER_SQL =
  'SELECT amount_paid AS "amountPaid", payment_status AS "paymentStatus" FROM purchase_invoices WHERE id = $1';

/** Locks a vendor-payment row (FOR UPDATE) before a status transition. */
export const VP_LOCK_STATUS_SQL = 'SELECT status FROM vendor_payments WHERE id = $1 FOR UPDATE';

export const PI_FIND_FOR_PAYMENT_SQL =
  `SELECT id, invoice_number AS "invoiceNumber", supplier_name AS "supplierName",
          branch_id AS "branchId", status,
          invoice_date_ad AS "invoiceDateAD", invoice_date_bs AS "invoiceDateBS",
          grand_total AS "grandTotal", amount_paid AS "amountPaid"
   FROM purchase_invoices WHERE id = $1 OR invoice_number = $1 LIMIT 1`;

// ---------------------------------------------------------------------------
// Vendor Payments
// ---------------------------------------------------------------------------

export const VP_REVERSE_SQL = `UPDATE vendor_payments SET
   status = 'REVERSED',
   reversal_reason = $1,
   reversed_by = $2,
   reversed_at_ad = CURRENT_TIMESTAMP,
   updated_at = CURRENT_TIMESTAMP
 WHERE id = $3`;

export const VP_INSERT_SQL = `INSERT INTO vendor_payments (
   id, payment_number, supplier_id, supplier_name, branch_id, invoice_id, invoice_number,
   payment_date_ad, payment_date_bs, amount, payment_method, bank_name, bank_branch,
   account_number, cheque_number, cheque_date_ad, cheque_date_bs, transaction_reference,
   settlement_account_id, notes, status, is_demo, created_by
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, FALSE, $22)
 ON CONFLICT (id) DO NOTHING`;

export function vpInsertParams(p: Record<string, any>): unknown[] {
  return [
    p.id, p.paymentNumber, p.supplierId || null, p.supplierName,
    p.branchId, p.invoiceId, p.invoiceNumber,
    p.paymentDateAD, p.paymentDateBS, p.amount, p.paymentMethod,
    p.bankName, p.bankBranch, p.accountNumber, p.chequeNumber,
    p.chequeDateAD, p.chequeDateBS, p.transactionReference, p.settlementAccountId || null,
    p.notes, p.status, p.createdBy,
  ];
}

export interface VendorPaymentFilters {
  supplierId?: unknown;
  invoiceId?: unknown;
  branchId?: unknown;
  status?: unknown;
  fiscalYearId?: unknown;
  fromAd?: unknown;
  toAd?: unknown;
}

/**
 * Builds the WHERE clause for the vendor-payments list query. Mirrors the
 * controller's `push()` helper verbatim: equality filters for supplier,
 * invoice, branch, status, and fiscal year; date-range on payment_date_ad.
 * Returns '' when no filters apply.
 */
export function buildVendorPaymentWhere(f: VendorPaymentFilters): { where: string; params: unknown[] } {
  const conds: string[] = [];
  const params: unknown[] = [];
  const push = (sql: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== '') {
      params.push(value);
      conds.push(`${sql} = $${params.length}`);
    }
  };
  push('supplier_id', f.supplierId);
  push('invoice_id', f.invoiceId);
  push('branch_id', f.branchId && f.branchId !== 'ALL' ? f.branchId : undefined);
  push('status', f.status);
  push('fiscal_year_id', f.fiscalYearId);
  if (f.fromAd) {
    params.push(String(f.fromAd).split('T')[0]);
    conds.push(`payment_date_ad >= $${params.length}`);
  }
  if (f.toAd) {
    params.push(String(f.toAd).split('T')[0]);
    conds.push(`payment_date_ad <= $${params.length}`);
  }
  return { where: conds.length ? ` WHERE ${conds.join(' AND ')}` : '', params };
}

export const VP_ORDER_BY = ' ORDER BY payment_date_ad DESC, created_at DESC';

export const VP_BY_INVOICE_SQL_SUFFIX = ' WHERE invoice_id = $1 ORDER BY payment_date_ad DESC, created_at DESC';

export const LEDGER_INVOICES_SQL =
  `SELECT id, invoice_number AS "invoiceNumber", supplier_id AS "supplierId", supplier_name AS "supplierName",
          branch_id AS "branchId", invoice_date_ad AS "invoiceDateAD",
          invoice_date_bs AS "invoiceDateBS", vat_amount AS "vatAmount",
          grand_total AS "grandTotal", notes
   FROM purchase_invoices
   WHERE supplier_id = $1 OR (supplier_id IS NULL AND (LOWER(supplier_name) = LOWER($2) OR LOWER(supplier_name) LIKE LOWER($3)))`;

export function ledgerNameParams(supplier: { id: string; name: string }): unknown[] {
  return [supplier.id, supplier.name, `%${supplier.name}%`];
}

export const LEDGER_PAYMENTS_SQL_SUFFIX =
  ' WHERE supplier_id = $1 OR (supplier_id IS NULL OR supplier_id = \'\') AND (LOWER(supplier_name) = LOWER($2) OR LOWER(supplier_name) LIKE LOWER($3))';

// ---------------------------------------------------------------------------
// Misc lookups
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Bootstrap-trim step 5: single-row lookups
// ---------------------------------------------------------------------------
// Mutations and pre-checks used to scan the in-memory mirrors (and only fall
// back to PostgreSQL) which let a stale mirror decide whether a PO exists, a
// bill number was taken, or a payment could be reversed. These queries make
// PostgreSQL the only decision source whenever it is connected.

export const PO_FIND_BY_ID_SQL = `SELECT ${PO_SELECT_COLUMNS} FROM purchase_orders WHERE id = $1 LIMIT 1`;

export const PI_FIND_BY_ID_SQL = `SELECT ${PI_SELECT_COLUMNS} FROM purchase_invoices WHERE id = $1 LIMIT 1`;

/** Duplicate-bill-number pre-check: one row means the number is taken. */
export const PI_FIND_BY_NUMBER_SQL = 'SELECT id FROM purchase_invoices WHERE invoice_number = $1 LIMIT 1';

/** Existing invoice linked to a PO (by row id or PO number). */
export const PI_EXISTS_FOR_PO_SQL =
  'SELECT id FROM purchase_invoices WHERE po_reference_id = $1 OR po_reference_id = $2 LIMIT 1';


/** Updates only a PO's status (patch handler). */
export const PO_PATCH_STATUS_SQL = 'UPDATE purchase_orders SET status = $1 WHERE id = $2';

/** Existence probe before upserting an invoice (drives stock/txn side effects). */
export const PI_EXISTS_SQL = 'SELECT 1 FROM purchase_invoices WHERE id = $1 OR invoice_number = $2 LIMIT 1';

/** Loads a minimal invoice row for deletion/reversal. */
export const PI_FIND_FOR_DELETE_SQL =
  'SELECT id, invoice_number AS "invoiceNumber", po_reference_id AS "poReferenceId", vendor_bill_number AS "vendorBillNumber", branch_id AS "branchId", grand_total AS "grandTotal", vat_amount AS "vatAmount", notes, items FROM purchase_invoices WHERE id = $1';

export const FY_BY_ID_SQL =
  'SELECT id, start_date_ad::text AS "startDateAD", end_date_ad::text AS "endDateAD" FROM fiscal_years WHERE id = $1';

export const FY_BY_START_SQL =
  'SELECT id, start_date_ad::text AS "startDateAD", end_date_ad::text AS "endDateAD" FROM fiscal_years WHERE start_date_ad = $1::date LIMIT 1';

export const FY_CURRENT_SQL =
  'SELECT id, start_date_ad::text AS "startDateAD", end_date_ad::text AS "endDateAD" FROM fiscal_years WHERE is_current = TRUE ORDER BY start_date_ad DESC LIMIT 1';

export const VENDOR_OPENING_BALANCE_SQL =
  `SELECT COALESCE(SUM(opening_balance), 0)::float AS total
   FROM vendor_opening_balances
   WHERE fiscal_year_id = $1 AND supplier_id = $2
     AND ($3::text IS NULL OR $3 = 'ALL' OR branch_id = $3)`;

// ---------------------------------------------------------------------------
// Vendor-payments base SELECT (extracted from app.ts — backlog item #6).
// The column projection shared by every vendor-payment register/ledger query;
// consumers append WHERE/ORDER BY suffixes (VP_ORDER_BY etc. above).
// ---------------------------------------------------------------------------
export const VENDOR_PAYMENT_SELECT = `
  SELECT id, payment_number AS "paymentNumber", supplier_id AS "supplierId",
         supplier_name AS "supplierName", branch_id AS "branchId",
         invoice_id AS "invoiceId", invoice_number AS "invoiceNumber",
         payment_date_ad AS "paymentDateAD", payment_date_bs AS "paymentDateBS",
         amount, payment_method AS "paymentMethod",
         bank_name AS "bankName", bank_branch AS "bankBranch",
         account_number AS "accountNumber", cheque_number AS "chequeNumber",
         cheque_date_ad AS "chequeDateAD", cheque_date_bs AS "chequeDateBS",
         transaction_reference AS "transactionReference",
         settlement_account_id AS "settlementAccountId",
         (SELECT code FROM gl_accounts a WHERE a.id = vendor_payments.settlement_account_id) AS "settlementAccountCode",
         (SELECT name FROM gl_accounts a WHERE a.id = vendor_payments.settlement_account_id) AS "settlementAccountName",
         notes, status,
         reversal_reason AS "reversalReason", reversed_by AS "reversedBy",
         reversed_at_ad AS "reversedAtAD", original_payment_id AS "originalPaymentId",
         fiscal_year_id AS "fiscalYearId", is_demo AS "isDemo",
         created_by AS "createdBy", created_at AS "createdAt", updated_at AS "updatedAt"
  FROM vendor_payments`;

/** Posted payments on an invoice, used by the reverse-payment pre-check. */
export const VP_POSTED_BY_INVOICE_SQL = `${VENDOR_PAYMENT_SELECT} WHERE invoice_id = $1 AND status = 'POSTED' ORDER BY payment_date_ad DESC, created_at DESC`;

/** Single vendor payment lookup for reversal/status pre-checks. */
export const VP_FIND_BY_ID_SQL = `${VENDOR_PAYMENT_SELECT} WHERE id = $1 LIMIT 1`;




// ---------------------------------------------------------------------------
// Purchase Returns (Debit Notes, DN-…)
// ---------------------------------------------------------------------------

export const PR_SELECT_COLUMNS =
  'id, return_number AS "returnNumber", original_invoice_id AS "originalInvoiceId", original_invoice_number AS "originalInvoiceNumber", supplier_id AS "supplierId", supplier_name AS "supplierName", branch_id AS "branchId", return_date_ad AS "returnDateAD", return_date_bs AS "returnDateBS", reason, notes, taxable_amount AS "taxableAmount", vat_amount AS "vatAmount", non_taxable_amount AS "nonTaxableAmount", grand_total AS "grandTotal", status, items, fiscal_year_id AS "fiscalYearId", is_demo AS "isDemo", created_by AS "createdBy", created_at AS "createdAt"';

export function buildPurchaseReturnListSql(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${PR_SELECT_COLUMNS} FROM purchase_returns` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export interface PurchaseReturnQueryOptions {
  branchId?: unknown;
  status?: unknown;
  /** Free-text search across return #, original invoice #, supplier and the items blob. */
  query?: unknown;
  /** Inclusive lower bound on return_date_ad, AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on return_date_ad, AD YYYY-MM-DD. */
  dateToAD?: unknown;
}

/**
 * Builds the purchase-returns WHERE fragment (starting with ' WHERE 1=1')
 * shared by the count and the paged list queries — the purchase-orders
 * pattern trimmed to this register's filter set.
 */
export function buildPurchaseReturnWhere(opts: PurchaseReturnQueryOptions): { whereSql: string; params: unknown[] } {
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
export function buildPurchaseReturnCountQuery(opts: PurchaseReturnQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseReturnWhere(opts);
  return { sql: 'SELECT COUNT(*)::int AS count FROM purchase_returns' + whereSql, params };
}

/** Paged purchase-returns list query (1-indexed page, clamped LIMIT/OFFSET). */
export function buildPurchaseReturnPagedQuery(opts: PurchaseReturnQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildPurchaseReturnWhere(opts);
  let sql = `SELECT ${PR_SELECT_COLUMNS} FROM purchase_returns` + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  }
  return { sql, params };
}

/** SCALE-2 keyset page: `(created_at, id)` descending, one extra row for hasMore. */
export function buildPurchaseReturnKeysetQuery(
  opts: PurchaseReturnQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[]; limit: number } {
  const { whereSql, params } = buildPurchaseReturnWhere(opts);
  let sql = `SELECT ${PR_SELECT_COLUMNS} FROM purchase_returns` + whereSql;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params, limit };
}

export const PR_INSERT_SQL = `INSERT INTO purchase_returns (
   id, return_number, original_invoice_id, original_invoice_number, supplier_id, supplier_name, branch_id,
   return_date_ad, return_date_bs, reason, notes, taxable_amount, vat_amount, non_taxable_amount,
   grand_total, status, items
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`;

export function prInsertParams(ret: Record<string, any>, itemsJson: string): unknown[] {
  return [
    ret.id,
    ret.returnNumber,
    ret.originalInvoiceId || null,
    ret.originalInvoiceNumber || null,
    ret.supplierId || null,
    ret.supplierName || 'Vendor',
    ret.branchId,
    ret.returnDateAD,
    ret.returnDateBS,
    ret.reason || 'DEFECTIVE',
    ret.notes || '',
    Number(ret.taxableAmount) || 0,
    Number(ret.vatAmount) || 0,
    Number(ret.nonTaxableAmount) || 0,
    Number(ret.grandTotal) || 0,
    ret.status || 'POSTED',
    itemsJson,
  ];
}

/** Finds a return by id or number (duplicate guard before insert). */
export const PR_EXISTS_SQL = 'SELECT 1 FROM purchase_returns WHERE id = $1 OR return_number = $2 LIMIT 1';

/** Locks the original purchase-invoice row for the over-return calculation. */
export const PR_LOCK_INVOICE_SQL =
  'SELECT id, invoice_number AS "invoiceNumber", branch_id AS "branchId", supplier_id AS "supplierId", supplier_name AS "supplierName", items, status FROM purchase_invoices WHERE id = $1 OR invoice_number = $1 FOR UPDATE';

/** Total already-returned quantity for one (invoice, product) pair across POSTED returns. */
export const PR_RETURNED_QTY_SQL =
  `SELECT COALESCE(SUM((item->>'quantity')::numeric), 0)::float AS returned_qty
   FROM purchase_returns, jsonb_array_elements(items) AS item
   WHERE original_invoice_id = $1 AND item->>'productId' = $2 AND status = 'POSTED'`;

/** Deducts returned stock from the branch, guarding on quantity (over-draw prevention). */
/**
 * Removes returned units at the bill value the return credits to inventory.
 * The moving average is re-weighted by that value in the same statement, so a
 * return at the original purchase price cannot leave stock value and the
 * inventory account on different bases.
 */
export const PR_DEDUCT_STOCK_SQL = `UPDATE inventory_stock
 SET average_cost = CASE
       WHEN quantity_on_hand - $1 > 0
       THEN GREATEST(0, ROUND((quantity_on_hand * average_cost - $1 * $2) / (quantity_on_hand - $1), 4))
       ELSE 0
     END,
     quantity_on_hand = quantity_on_hand - $1,
     last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $3 AND branch_id = $4 AND quantity_on_hand >= $1
 RETURNING quantity_on_hand`;

/** Restores stock at the return's cost when its credit note is cancelled. */
export const PR_RESTORE_STOCK_SQL = `UPDATE inventory_stock
 SET average_cost = CASE
       WHEN quantity_on_hand + $1 > 0
       THEN ROUND((quantity_on_hand * average_cost + $1 * $2) / (quantity_on_hand + $1), 4)
       ELSE average_cost
     END,
     quantity_on_hand = quantity_on_hand + $1,
     last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $3 AND branch_id = $4
 RETURNING quantity_on_hand`;

/** Cancels a return only while it is still POSTED (idempotent no-op otherwise). */
export const PR_CANCEL_SQL = `UPDATE purchase_returns SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'POSTED'`;

/** Appends a PURCHASE_RETURN ledger row (quantity_changed negative). Mirrors PI_TXN_LOG_SQL. */
export const PR_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

export function prTxnLogParams(ret: Record<string, any>, item: Record<string, any>, branchId: string, itemIndex = 0, stockBefore?: number, unitCostOverride?: number): unknown[] {
  const changed = -(Math.abs(Number(item.quantity)) || 0);
  const before = Number.isFinite(Number(stockBefore)) ? Math.max(0, Number(stockBefore)) : 0;
  return [
    `txn-${Date.now()}-${item.productId}-pr-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'PURCHASE_RETURN',
    before,
    changed,
    Math.max(0, before + changed),
    Number.isFinite(Number(unitCostOverride)) ? Number(unitCostOverride) : Number(item.unitPrice) || 0,
    ret.returnNumber,
    ret.returnDateAD || businessDateAD(),
    ret.returnDateBS || (() => { throw new Error('purchase-return insert requires returnDateBS resolved from bs_day_records'); })(),
  ];
}

/**
 * Compensating PURCHASE_RETURN_CANCELLED ledger row: cancelling a posted
 * return restores the deducted units, so the ledger nets the return back to
 * zero with a positive mirror of the original PURCHASE_RETURN row.
 */
export const PR_CANCEL_TXN_LOG_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

export function prCancelTxnLogParams(
  ret: Record<string, any>,
  item: Record<string, any>,
  branchId: string,
  itemIndex: number,
  stockBefore: number,
  cancelDate: { ad: string; bs: string },
  unitCostOverride?: number
): unknown[] {
  const changed = Math.abs(Number(item.quantity)) || 0;
  const before = Math.max(0, Number(stockBefore) || 0);
  return [
    `txn-${Date.now()}-${item.productId}-prc-${itemIndex}`,
    `TXN-${Math.floor(10000 + Math.random() * 90000)}`,
    item.productId,
    item.sku || '',
    item.productName || 'Product',
    branchId,
    'PURCHASE_RETURN_CANCELLED',
    before,
    changed,
    before + changed,
    Number.isFinite(Number(unitCostOverride)) ? Number(unitCostOverride) : Number(item.unitPrice) || 0,
    ret.returnNumber,
    cancelDate.ad,
    cancelDate.bs,
  ];
}

/** Loads one purchase return by id or number (cancel flow). */
export const PR_FIND_ONE_SQL = `SELECT ${PR_SELECT_COLUMNS} FROM purchase_returns WHERE id = $1 OR return_number = $1 LIMIT 1`;

/** Posted purchase returns (debit notes) for one supplier — vendor-ledger lines. */
export const LEDGER_RETURNS_SQL =
  `SELECT id, return_number AS "returnNumber", original_invoice_number AS "originalInvoiceNumber",
          branch_id AS "branchId", return_date_ad AS "returnDateAD", return_date_bs AS "returnDateBS",
          grand_total AS "grandTotal", notes
   FROM purchase_returns
   WHERE status = 'POSTED'
     AND (supplier_id = $1 OR (supplier_id IS NULL AND (LOWER(supplier_name) = LOWER($2) OR LOWER(supplier_name) LIKE LOWER($3))))`;

/**
 * Flips serial-tracked units when a purchase return posts. history_json is a
 * TEXT JSON array; the append keeps the {status, sourceType, sourceId, dateAD,
 * notes} entry shape used by serials.service.ts.
 */
/**
 * Flips returned-to-vendor units, but only those still in the state the return
 * reverses ($4). A serial already returned, damaged or consumed makes rowCount
 * miss, so the caller rolls back rather than overwriting a unit that moved on.
 * Case-insensitive for the same reason as the scan that named it.
 */
export const PR_SERIAL_FLIP_SQL = `UPDATE serial_log
 SET status = $2,
     updated_at = CURRENT_TIMESTAMP,
     history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $3::jsonb)::text
 WHERE lower(trim(device_serial)) = ANY($1::text[])
   AND status = ANY($4::text[])`;

/** Approves a DRAFT return: flips status only while still DRAFT (race-safe). */
export const PR_POST_DRAFT_SQL = `UPDATE purchase_returns SET status = 'POSTED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'DRAFT'`;

/** Cancels a DRAFT return (no stock effect — it never posted). */
export const PR_CANCEL_DRAFT_SQL = `UPDATE purchase_returns SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'DRAFT'`;
