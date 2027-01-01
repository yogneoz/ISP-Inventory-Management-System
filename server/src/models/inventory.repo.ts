/**
 * Repository for the inventory domain — every SQL string and param-list
 * builder for stock levels, reorder levels, stock operations (damage,
 * pull-out, stock-out, consumable issue), damage reversal, fixed assets,
 * customer devices (CPE), serial lookup, and the serial log register lives
 * here, following the same pattern as ./procurement.repo.ts and
 * ./misc.repo.ts.
 *
 * inventory.controller.ts keeps only HTTP concerns (request shaping, cache
 * updates, audit logging, response bodies); query text and column lists are
 * defined once in this layer.
 */
import type { CustomerDeviceRecord, TransactionLog } from '../../../client/src/types';

/** 13-bind transaction-log insert with timestamp_ad stamped server-side.
 *  Single canonical text lives in misc.repo — re-exported, not duplicated. */
export { MISC_PULLOUT_TXN_SQL as TXN_INSERT_NOW_SQL, miscPulloutTxnParams } from './misc.repo';

// ---------------------------------------------------------------------------
// Stock levels
// ---------------------------------------------------------------------------

export const STOCK_SELECT_COLUMNS =
  'id, product_id AS "productId", branch_id AS "branchId", quantity_on_hand AS "quantityOnHand", damaged_qty AS "damagedQty", reserved_qty AS "reservedQty", incoming_qty AS "incomingQty", average_cost AS "averageCost", min_reorder_level AS "minReorderLevel", last_updated AS "lastUpdated"';

/** Builds the stock list query with an optional branch filter. */
export function buildStockListQuery(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${STOCK_SELECT_COLUMNS} FROM inventory_stock` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY branch_id, product_id',
    params: filter ? [branchId] : [],
  };
}

export const STOCK_FIND_BY_PRODUCT_BRANCH_SQL = `SELECT ${STOCK_SELECT_COLUMNS} FROM inventory_stock WHERE product_id = $1 AND branch_id = $2 LIMIT 1`;

export const STOCK_FIND_BY_ID_SQL =
  'SELECT id, product_id AS "productId", branch_id AS "branchId", quantity_on_hand AS "quantityOnHand", damaged_qty AS "damagedQty", reserved_qty AS "reservedQty", incoming_qty AS "incomingQty", average_cost AS "averageCost", min_reorder_level AS "minReorderLevel" FROM inventory_stock WHERE id = $1';

/** Row lock for a direct level correction. Reads the cost basis in the same
 * statement, so the value journal cannot be written from a stale average. */
export const STOCK_LOCK_BY_ID_SQL = `SELECT id, product_id AS "productId", branch_id AS "branchId", quantity_on_hand AS "quantityOnHand", damaged_qty AS "damagedQty", reserved_qty AS "reservedQty", incoming_qty AS "incomingQty", min_reorder_level AS "minReorderLevel", average_cost::numeric AS "averageCost"
 FROM inventory_stock WHERE id = $1 FOR UPDATE`;

/** Level-touching upsert (PATCH /api/stock/:id): stamps last_updated via NOW(). */
export const STOCK_UPSERT_LEVELS_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty, reserved_qty, incoming_qty, min_reorder_level, average_cost, last_updated)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
 ON CONFLICT (id) DO UPDATE SET
   quantity_on_hand = EXCLUDED.quantity_on_hand,
   damaged_qty = EXCLUDED.damaged_qty,
   min_reorder_level = EXCLUDED.min_reorder_level,
   average_cost = EXCLUDED.average_cost,
   last_updated = NOW();`;

export function stockUpsertLevelsParams(stk: Record<string, any>): unknown[] {
  return [
    stk.id,
    stk.productId,
    stk.branchId,
    stk.quantityOnHand || 0,
    stk.damagedQty || 0,
    stk.reservedQty || 0,
    stk.incomingQty || 0,
    stk.minReorderLevel ?? 5,
    stk.averageCost || 0,
  ];
}

/** Reorder-level upsert: only min_reorder_level is refreshed on conflict. */
export const STOCK_UPSERT_REORDER_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty, reserved_qty, incoming_qty, min_reorder_level)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
 ON CONFLICT (id) DO UPDATE SET min_reorder_level = $8`;

export function stockUpsertReorderParams(stk: Record<string, any>): unknown[] {
  return [
    stk.id,
    stk.productId,
    stk.branchId,
    stk.quantityOnHand || 0,
    stk.damagedQty || 0,
    stk.reservedQty || 0,
    stk.incomingQty || 0,
    stk.minReorderLevel,
  ];
}

/** Physical-audit reconciliation upsert: sets the absolute counted quantity. */
/**
 * Moves shortage units out of the damaged pool so the damage register and
 * inventory_stock agree after a physical-audit reconciliation: the counted
 * total is authoritative, and any units written off are removed from
 * damaged_qty (never below zero) as well as quantity_on_hand.
 */
export const STOCK_RECONCILE_DAMAGED_ADJUST_SQL = `
  UPDATE inventory_stock
  SET damaged_qty = GREATEST(0, damaged_qty - $1),
      last_updated = CURRENT_TIMESTAMP
  WHERE product_id = $2 AND branch_id = $3`;

export function stockReconcileDamagedAdjustParams(
  shortageQty: number,
  productId: string,
  branchId: string
): unknown[] {
  return [shortageQty, productId, branchId];
}

export const STOCK_RECONCILE_UPSERT_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty, reserved_qty, incoming_qty, average_cost)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
 ON CONFLICT (id) DO UPDATE SET
   quantity_on_hand = EXCLUDED.quantity_on_hand,
   average_cost = CASE
     WHEN EXCLUDED.quantity_on_hand > inventory_stock.quantity_on_hand
     THEN EXCLUDED.average_cost
     ELSE inventory_stock.average_cost
   END;`;

export function stockReconcileUpsertParams(stk: Record<string, any>): unknown[] {
  return [
    stk.id,
    stk.productId,
    stk.branchId,
    stk.quantityOnHand,
    stk.damagedQty || 0,
    stk.reservedQty || 0,
    stk.incomingQty || 0,
    stk.averageCost || 0,
  ];
}

// ---------------------------------------------------------------------------
// Transaction logs
// ---------------------------------------------------------------------------

/** 14-bind transaction-log insert with an explicit timestamp_ad; idempotent. */
export const TXN_INSERT_ON_CONFLICT_SQL = `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
 ON CONFLICT DO NOTHING`;

export function txnInsertOnConflictParams(txn: TransactionLog): unknown[] {
  return [
    txn.id,
    txn.transactionNumber,
    txn.productId,
    txn.productSku,
    txn.productName,
    txn.branchId,
    txn.changeType,
    txn.quantityBefore,
    txn.quantityChanged,
    txn.quantityAfter,
    txn.unitCost,
    txn.referenceDocId,
    txn.timestampAD,
    txn.timestampBS,
  ];
}

// ---------------------------------------------------------------------------
// Damage records (manual PATCH adjustment + audit shortage)
// ---------------------------------------------------------------------------

/** Lifecycle entry for a manual damagedQty adjustment (PATCH /api/stock/:id). */
export const DAMAGE_RECORD_ADJUSTMENT_SQL = `INSERT INTO damage_records (
                 id, damage_reference, product_id, branch_id, quantity_damaged, unit_cost, total_cost,
                 damage_date_ad, damage_date_bs, damage_reason, status, salvage_value, gl_account_code,
                 write_off_loss, approved_by, notes, is_demo, created_by
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'IDENTIFIED', 0, 'GL-5120 (Loss on Inventory Scrap & Write-off)', 0, $11, $12, FALSE, $13)
               ON CONFLICT (id) DO NOTHING`;

export function damageAdjustmentParams(rec: {
  id: string;
  damageReference: string;
  productId: string;
  branchId: string;
  quantityDamaged: number;
  unitCost: number;
  totalCost: number;
  damageDateAD: string;
  damageDateBS: string;
  damageReason: string;
  approvedBy: string;
  notes: string;
  createdBy: string;
}): unknown[] {
  return [
    rec.id,
    rec.damageReference,
    rec.productId,
    rec.branchId,
    rec.quantityDamaged,
    rec.unitCost,
    rec.totalCost,
    rec.damageDateAD,
    rec.damageDateBS,
    rec.damageReason,
    rec.approvedBy,
    rec.notes,
    rec.createdBy,
  ];
}

/** Lifecycle entry for a physical-audit shortage write-off (reason literal OTHER). */
export const DAMAGE_RECORD_AUDIT_SHORTAGE_SQL = `INSERT INTO damage_records (
                 id, damage_reference, product_id, branch_id, quantity_damaged, unit_cost, total_cost,
                 damage_date_ad, damage_date_bs, damage_reason, status, salvage_value, gl_account_code,
                 write_off_loss, approved_by, notes, is_demo, created_by
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'OTHER', 'IDENTIFIED', 0, 'GL-5120 (Loss on Inventory Scrap & Write-off)', 0, $10, $11, FALSE, $12)
               ON CONFLICT (id) DO NOTHING`;

export function damageAuditShortageParams(rec: {
  id: string;
  damageReference: string;
  productId: string;
  branchId: string;
  quantityDamaged: number;
  unitCost: number;
  totalCost: number;
  damageDateAD: string;
  damageDateBS: string;
  approvedBy: string;
  notes: string;
  createdBy: string;
}): unknown[] {
  return [
    rec.id,
    rec.damageReference,
    rec.productId,
    rec.branchId,
    rec.quantityDamaged,
    rec.unitCost,
    rec.totalCost,
    rec.damageDateAD,
    rec.damageDateBS,
    rec.approvedBy,
    rec.notes,
    rec.createdBy,
  ];
}

/** Cancels every non-cancelled damage-record row of a reversed damage op. */
export const DAMAGE_RECORD_CANCEL_SQL = `UPDATE damage_records SET status = 'CANCELLED', notes = COALESCE(notes, '') || ' | REVERSED (' || $3 || ') by ' || $4 WHERE (damage_reference = $1 OR id = $2) AND status <> 'CANCELLED';`;

// ---------------------------------------------------------------------------
// C3: row-level locking for stock write pre-flight checks
//
// The in-memory mirror pre-flight checks ("is there enough stock?") race
// against concurrent transactions: two requests can both pass the check
// against stale mirror data and then compete on the DB UPDATE. The guarded
// UPDATEs (… WHERE quantity_on_hand >= qty) fail one of them AFTER work has
// already been done. Locking the rows with SELECT … FOR UPDATE inside the
// transaction serializes writers per (product, branch) row: the FIRST
// transaction to lock re-verifies availability from the database and the
// second waits, then re-verifies against post-first-writer truth — so the
// rejection (or success) always reflects current DB state, not a snapshot.
// ---------------------------------------------------------------------------

/**
 * Locks the inventory_stock rows for (product, branch) pairs with
 * SELECT … FOR UPDATE. MUST run inside the caller's transaction so the locks
 * are held until commit/rollback. Deduplicates repeated products; ordering by
 * product_id keeps the lock acquisition order deterministic, which prevents
 * deadlocks between two transactions locking the same pair of rows in
 * different orders.
 */
export const STOCK_LOCK_FOR_UPDATE_SQL = `
  WITH targets(productId, branchId) AS (
    SELECT * FROM unnest($1::text[], $2::text[])
  )
  SELECT s.product_id, s.branch_id, s.quantity_on_hand, s.damaged_qty, s.reserved_qty, s.average_cost::numeric AS average_cost
  FROM inventory_stock s
  JOIN targets t ON t.productId = s.product_id AND t.branchId = s.branch_id
  ORDER BY s.product_id
  FOR UPDATE`;

/** Params for STOCK_LOCK_FOR_UPDATE_SQL from a (possibly duplicated) item list. */
export function stockLockForUpdateParams(items: Array<{ productId: string }>, branchId: string): unknown[] {
  const uniqueProductIds = Array.from(new Set(items.map((i) => i.productId).filter(Boolean)));
  return [uniqueProductIds, uniqueProductIds.map(() => branchId)];
}

/**
 * Locks every (product, branch) row a document moves, in ONE round trip, and
 * indexes the locked rows by product id (finding 6).
 *
 * A per-line `SELECT … FOR UPDATE` loop takes the row locks in ITEM order, so
 * two dispatches carrying the same products in opposite orders can each hold one
 * lock and wait for the other. This helper takes them all in the SQL's single
 * `ORDER BY product_id` statement inside the caller's transaction, so every
 * writer acquires them in the same order. The rows come back with the values
 * read after the lock, so availability checks and cost lookups need no second
 * query either.
 */
export async function lockStockForUpdate(
  client: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> },
  items: Array<{ productId: string }>,
  branchId: string
): Promise<Map<string, LockedStockRow>> {
  const result = await client.query(STOCK_LOCK_FOR_UPDATE_SQL, stockLockForUpdateParams(items, branchId));
  const locked = new Map<string, LockedStockRow>();
  for (const row of result.rows) locked.set(String(row.product_id), row as LockedStockRow);
  return locked;
}

/**
 * The product master's cost, used only when a branch has never carried the
 * product and therefore has no weighted average to value a custody issue at.
 */
export const PRODUCT_STANDARD_COST_SQL = `SELECT COALESCE(cost_price, 0)::numeric AS "costPrice"
FROM products WHERE id = $1`;

/**
 * Weighted-average unit cost for the (product, branch) pairs a stock document
 * is about to move. Read inside the same transaction as the movement, after
 * the row lock, so the journal and the stock ledger use one cost basis.
 */
export const STOCK_AVERAGE_COSTS_SQL = `
  SELECT product_id AS "productId", average_cost::numeric AS "averageCost"
  FROM inventory_stock
  WHERE branch_id = $1 AND product_id = ANY($2::text[])`;

/**
 * Materialises a weighted average for a stock row credited without a purchase
 * (manual positive adjustment / exchange restock). Existing non-zero averages
 * are never overwritten: an issue must not rewrite the cost of units already on
 * hand.
 */
export const STOCK_SET_AVERAGE_COST_IF_ZERO_SQL = `
  UPDATE inventory_stock
  SET average_cost = $1, last_updated = CURRENT_TIMESTAMP
  WHERE product_id = $2 AND branch_id = $3 AND COALESCE(average_cost, 0) = 0`;

/**
 * Re-verification failure detail: the DB-truth availability for a locked row.
 * Thrown as a plain Error by the controllers with a user-facing message.
 */
export interface LockedStockRow {
  product_id: string;
  branch_id: string;
  quantity_on_hand: number | string;
  damaged_qty: number | string;
  reserved_qty: number | string;
  /** Weighted average the source values a movement at (added for finding 6). */
  average_cost?: number | string | null;
}

// ---------------------------------------------------------------------------
// Batched reversal helpers
//
// The damage and consumable-issue reversal flows previously executed one
// UPDATE per line item inside a single transaction (holding a pooled client
// for the whole loop). These set-based equivalents restore/cancel every item
// in one statement so the transaction span is constant regardless of how
// many items the operation carries.
// ---------------------------------------------------------------------------

export interface ReversalStockDelta {
  productId: string;
  quantity: number;
}

/**
 * Batched stock restore for a reversed DAMAGE operation. Each (product,
 * branch) row gains back its quantity from damaged_qty into quantity_on_hand
 * — the multi-row equivalent of STOCK_REVERSE_DAMAGE_SQL. `expectedRows` is
 * the number of distinct products expected to match; fewer updated rows means
 * damaged stock changed underneath us (same guard as the per-item loop).
 * Returns the number of inventory_stock rows actually updated.
 */
export const STOCK_REVERSE_DAMAGE_BATCH_SQL = `
  WITH deltas(productId, qty, branchId) AS (
    SELECT * FROM unnest($1::text[], $2::numeric[], $3::text[])
  )
  UPDATE inventory_stock s
  SET quantity_on_hand = s.quantity_on_hand + d.qty,
      damaged_qty = s.damaged_qty - d.qty,
      last_updated = CURRENT_TIMESTAMP
  FROM deltas d
  WHERE s.product_id = d.productId AND s.branch_id = d.branchId AND s.damaged_qty >= d.qty
  RETURNING product_id, quantity_on_hand`;

/** Params for STOCK_REVERSE_DAMAGE_BATCH_SQL from parallel item arrays. */
export function stockReverseDamageBatchParams(deltas: ReversalStockDelta[], branchId: string): unknown[] {
  return [
    deltas.map((d) => d.productId),
    deltas.map((d) => d.quantity),
    deltas.map(() => branchId),
  ];
}

/**
 * Batched consumable-issue return: adds each quantity back to quantity_on_hand
 * for every (product, branch) pair in one statement — the multi-row
 * replacement for the old per-item return update. Rows with no existing
 * inventory_stock record are
 * skipped, exactly as the old per-item loop silently did. Returns the number
 * of rows updated.
 */
export const STOCK_RETURN_QOH_BATCH_SQL = `
  WITH deltas(productId, qty, branchId) AS (
    SELECT * FROM unnest($1::text[], $2::numeric[], $3::text[])
  )
  UPDATE inventory_stock s
  SET quantity_on_hand = s.quantity_on_hand + d.qty,
      last_updated = CURRENT_TIMESTAMP
  FROM deltas d
  WHERE s.product_id = d.productId AND s.branch_id = d.branchId`;

export const stockReturnQohBatchParams = stockReverseDamageBatchParams;

/**
 * Batched damage-record cancellation for a reversed operation. Cancels every
 * still-active damage row whose damage_reference or id appears in the passed
 * arrays, appending the same reversal note as DAMAGE_RECORD_CANCEL_SQL.
 */
export const DAMAGE_RECORD_CANCEL_BATCH_SQL = `
  UPDATE damage_records
  SET status = 'CANCELLED',
      notes = COALESCE(notes, '') || ' | REVERSED (' || $3 || ') by ' || $4
  WHERE (damage_reference = ANY($1::text[]) OR id = ANY($2::text[]))
    AND status <> 'CANCELLED'`;

export function damageRecordCancelBatchParams(
  damageReferences: string[],
  recordIds: string[],
  reason: string,
  reversedBy: string
): unknown[] {
  return [damageReferences, recordIds, reason, reversedBy];
}

/**
 * Builds a multi-row INSERT ... ON CONFLICT DO NOTHING for transaction
 * logs — one statement instead of one per ledger row. Mirrors the column
 * list and conflict target of TXN_INSERT_ON_CONFLICT_SQL.
 *
 * The conflict target is omitted on purpose: the table is partitioned by
 * timestamp_ad (worklist A7), so its primary key is (id, timestamp_ad) and no
 * unique index on id alone exists. An unqualified DO NOTHING still suppresses
 * the duplicate-id retry the caller relies on. The per-row params
 * function `txnInsertOnConflictParams` supplies each row's values in the same
 * order, so callers can flatten [[row1params], [row2params], ...].
 */
export function buildTxnMultiRowInsertSql(rowCount: number): string {
  if (rowCount <= 0) return '';
  const COLUMNS = 14; // matches TXN_INSERT_ON_CONFLICT_SQL's column count
  const valuesClauses: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const base = r * COLUMNS;
    const placeholders: string[] = [];
    for (let c = 0; c < COLUMNS; c++) placeholders.push(`$${base + c + 1}`);
    valuesClauses.push(`(${placeholders.join(', ')})`);
  }
  return `INSERT INTO transaction_logs (id, transaction_number, product_id, product_sku, product_name, branch_id, change_type, quantity_before, quantity_changed, quantity_after, unit_cost, reference_doc_id, timestamp_ad, timestamp_bs)\n VALUES ${valuesClauses.join(',\n ')}\n ON CONFLICT DO NOTHING`;
}

/** Flattens per-row txn params (from txnInsertOnConflictParams) for the multi-row insert. */
export function flattenTxnParams(rows: unknown[][]): unknown[] {
  return rows.flat();
}

// ---------------------------------------------------------------------------
// Fixed assets
// ---------------------------------------------------------------------------

export const ASSET_SELECT_COLUMNS =
  'id, tag_number AS "tagNumber", name, category, branch_id AS "branchId", acquisition_date_ad AS "acquisitionDateAD", acquisition_date_bs AS "acquisitionDateBS", purchase_invoice_date_ad AS "purchaseInvoiceDateAD", purchase_invoice_date_bs AS "purchaseInvoiceDateBS", capitalization_date_ad AS "capitalizationDateAD", capitalization_date_bs AS "capitalizationDateBS", placed_in_service_date_ad AS "placedInServiceDateAD", placed_in_service_date_bs AS "placedInServiceDateBS", acquisition_cost AS "acquisitionCost", depreciation_method AS "depreciationMethod", depreciation_rate_percent AS "depreciationRatePercent", useful_life_years AS "usefulLifeYears", salvage_value_percent AS "salvageValuePercent", accumulated_depreciation AS "accumulatedDepreciation", net_book_value AS "netBookValue", status, supplier_name AS "supplierName", invoice_no AS "invoiceNo", purchase_invoice_id AS "purchaseInvoiceId", product_id AS "productId", assigned_type AS "assignedType", assigned_customer_id AS "assignedCustomerId", assigned_customer_name AS "assignedCustomerName", assigned_location_id AS "assignedLocationId", assigned_location_name AS "assignedLocationName", assigned_employee_id AS "assignedEmployeeId", assigned_employee_name AS "assignedEmployeeName", assigned_work_order_id AS "assignedWorkOrderId", assignment_date_ad AS "assignmentDateAD", assignment_date_bs AS "assignmentDateBS", assignment_notes AS "assignmentNotes", device_serial AS "deviceSerial", capitalization_source_type AS "capitalizationSourceType", capitalization_source_id AS "capitalizationSourceId", capitalization_idempotency_key AS "capitalizationIdempotencyKey", voided_at AS "voidedAt", voided_by AS "voidedBy", void_reason AS "voidReason", created_at AS "createdAt"';

/**
 * One asset row, read without a lock. The status PATCH uses it as its baseline:
 * `assets` left the boot payload in ASSET-1, so the in-memory register can no
 * longer answer what state the row is in (and an IN_USE row's custody release
 * or an assigned row's collection is decided from that state).
 */
export const ASSET_FIND_BY_ID_SQL = `SELECT ${ASSET_SELECT_COLUMNS} FROM fixed_assets WHERE id = $1`;

/** Builds the asset list query with an optional branch filter. */
export function buildAssetListQuery(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${ASSET_SELECT_COLUMNS} FROM fixed_assets` +
      (filter ? ' WHERE branch_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export const ASSET_UPSERT_SQL = `INSERT INTO fixed_assets (
   id, tag_number, name, category, branch_id, acquisition_date_ad, acquisition_date_bs, purchase_invoice_date_ad, purchase_invoice_date_bs, capitalization_date_ad, capitalization_date_bs, placed_in_service_date_ad, placed_in_service_date_bs, acquisition_cost, depreciation_method, depreciation_rate_percent, accumulated_depreciation, net_book_value, status, supplier_name, invoice_no, purchase_invoice_id, product_id,
   assigned_type, assigned_customer_id, assigned_customer_name, assigned_location_id, assigned_location_name,
   assigned_employee_id, assigned_employee_name, assigned_work_order_id, assignment_date_ad, assignment_date_bs, assignment_notes, device_serial, useful_life_years, salvage_value_percent,
   capitalization_source_type, capitalization_source_id, capitalization_idempotency_key
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40)
 ON CONFLICT (id) DO UPDATE SET
   tag_number = EXCLUDED.tag_number,
   name = EXCLUDED.name,
   category = EXCLUDED.category,
   branch_id = EXCLUDED.branch_id,
  purchase_invoice_date_ad = EXCLUDED.purchase_invoice_date_ad,
  purchase_invoice_date_bs = EXCLUDED.purchase_invoice_date_bs,
  capitalization_date_ad = EXCLUDED.capitalization_date_ad,
  capitalization_date_bs = EXCLUDED.capitalization_date_bs,
  placed_in_service_date_ad = EXCLUDED.placed_in_service_date_ad,
  placed_in_service_date_bs = EXCLUDED.placed_in_service_date_bs,
   acquisition_cost = EXCLUDED.acquisition_cost,
   depreciation_method = EXCLUDED.depreciation_method,
   depreciation_rate_percent = EXCLUDED.depreciation_rate_percent,
   useful_life_years = EXCLUDED.useful_life_years,
   salvage_value_percent = EXCLUDED.salvage_value_percent,
   net_book_value = EXCLUDED.net_book_value,
   status = EXCLUDED.status,
   assigned_type = EXCLUDED.assigned_type,
   assigned_customer_id = EXCLUDED.assigned_customer_id,
   assigned_customer_name = EXCLUDED.assigned_customer_name,
   assigned_location_id = EXCLUDED.assigned_location_id,
   assigned_location_name = EXCLUDED.assigned_location_name,
   assigned_employee_id = EXCLUDED.assigned_employee_id,
   assigned_employee_name = EXCLUDED.assigned_employee_name,
   assigned_work_order_id = EXCLUDED.assigned_work_order_id,
   assignment_date_ad = EXCLUDED.assignment_date_ad,
   assignment_date_bs = EXCLUDED.assignment_date_bs,
   assignment_notes = EXCLUDED.assignment_notes,
   device_serial = EXCLUDED.device_serial,
   capitalization_source_type = COALESCE(fixed_assets.capitalization_source_type, EXCLUDED.capitalization_source_type),
   capitalization_source_id = COALESCE(fixed_assets.capitalization_source_id, EXCLUDED.capitalization_source_id),
   capitalization_idempotency_key = COALESCE(fixed_assets.capitalization_idempotency_key, EXCLUDED.capitalization_idempotency_key);`;

export function assetUpsertParams(a: Record<string, any>): unknown[] {
  return [
    a.id,
    a.tagNumber,
    a.name,
    a.category,
    a.branchId,
    a.acquisitionDateAD,
    a.acquisitionDateBS,
    a.purchaseInvoiceDateAD,
    a.purchaseInvoiceDateBS,
    a.capitalizationDateAD,
    a.capitalizationDateBS,
    a.placedInServiceDateAD,
    a.placedInServiceDateBS,
    a.acquisitionCost,
    a.depreciationMethod,
    a.depreciationRatePercent,
    a.accumulatedDepreciation,
    a.netBookValue,
    a.status,
    a.supplierName,
    a.invoiceNo,
    a.purchaseInvoiceId,
    a.productId,
    a.assignedType ?? null,
    a.assignedCustomerId ?? null,
    a.assignedCustomerName ?? null,
    a.assignedLocationId ?? null,
    a.assignedLocationName ?? null,
    a.assignedEmployeeId ?? null,
    a.assignedEmployeeName ?? null,
    a.assignedWorkOrderId ?? null,
    a.assignmentDateAD ?? null,
    a.assignmentDateBS ?? null,
    a.assignmentNotes ?? null,
    a.deviceSerial ?? null,
    a.usefulLifeYears ?? null,
    a.salvageValuePercent ?? null,
    a.capitalizationSourceType ?? null,
    a.capitalizationSourceId ?? null,
    a.capitalizationIdempotencyKey ?? null,
  ];
}

/**
 * Restores one unit of a deployed asset's product to branch stock when the
 * asset is unassigned back to ACTIVE. Idempotent per asset via the
 * transaction-log reference (the controller checks before calling).
 */
export const STOCK_RETURN_FROM_ASSET_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty, reserved_qty, incoming_qty, average_cost, min_reorder_level, last_updated)
 VALUES ($4, $1, $2, $3, 0, 0, 0, $5, 0, NOW())
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   average_cost = CASE
     WHEN inventory_stock.quantity_on_hand + $3 > 0
     THEN ROUND((inventory_stock.quantity_on_hand * inventory_stock.average_cost + $3 * $5) / (inventory_stock.quantity_on_hand + $3), 4)
     ELSE inventory_stock.average_cost
   END,
   quantity_on_hand = inventory_stock.quantity_on_hand + $3,
   last_updated = NOW()
 RETURNING quantity_on_hand;`;

/**
 * Persists an asset assignment (or clears it on unassign): status plus the full
 * set of assignment fields the Assign Fixed Asset form sends. Setting a field
 * to NULL clears it, so the controller must always pass the complete body.
 */
export const ASSET_SET_ASSIGNMENT_SQL = `UPDATE fixed_assets SET
  status = $1,
  assigned_type = $2,
  assigned_customer_id = $3,
  assigned_customer_name = $4,
  assigned_location_id = $5,
  assigned_location_name = $6,
  assigned_employee_id = $7,
  assigned_employee_name = $8,
  assigned_work_order_id = $9,
  assignment_date_ad = $10,
  assignment_date_bs = $11,
  assignment_notes = $12
 WHERE id = $13`;

/** The lifecycle date a disposal records. Kept separate from the assignment
 *  payload so a status edit that is not a disposal never touches it. */
export const ASSET_SET_DISPOSAL_DATE_SQL = `UPDATE fixed_assets SET
  disposed_date_ad = $1,
  disposed_date_bs = $2,
  updated_at = CURRENT_TIMESTAMP
 WHERE id = $3`;

/** Reversing a disposal removes the date the engine prorated against. */
export const ASSET_CLEAR_DISPOSAL_DATE_SQL = `UPDATE fixed_assets SET
  disposed_date_ad = NULL,
  disposed_date_bs = NULL,
  updated_at = CURRENT_TIMESTAMP
 WHERE id = $1`;

// ---------------------------------------------------------------------------
// Fixed-asset ↔ CPE lifecycle (CPE-3)
// ---------------------------------------------------------------------------

export const CPE_ASSET_SELECT_COLUMNS =
  'id, tag_number AS "tagNumber", name, product_id AS "productId", branch_id AS "branchId", status, device_serial AS "deviceSerial", acquisition_cost::numeric AS "acquisitionCost", assigned_customer_id AS "assignedCustomerId", assigned_customer_name AS "assignedCustomerName", assigned_location_id AS "assignedLocationId", assigned_location_name AS "assignedLocationName", assigned_employee_id AS "assignedEmployeeId", assigned_employee_name AS "assignedEmployeeName", assigned_work_order_id AS "assignedWorkOrderId", assignment_notes AS "assignmentNotes"';

/** Locks the asset a collection or exchange is about to move. */
export const FIXED_ASSET_LOCK_BY_ID_SQL =
  `SELECT ${CPE_ASSET_SELECT_COLUMNS} FROM fixed_assets WHERE id = $1 FOR UPDATE`;

/**
 * Resolves the asset behind a CPE row. The deployment stamps the asset tag in
 * the CPE notes and stores the deployed serial on the asset, so either key can
 * identify it; the serial match wins when both exist. Empty parameters never
 * match, so a caller without a tag is safe.
 */
export const FIXED_ASSET_LOCK_BY_SERIAL_OR_TAG_SQL = `SELECT ${CPE_ASSET_SELECT_COLUMNS}
 FROM fixed_assets
 WHERE ($1 <> '' AND lower(trim(device_serial)) = lower(trim($1)))
    OR ($2 <> '' AND lower(trim(tag_number)) = lower(trim($2)))
 ORDER BY CASE WHEN lower(trim(device_serial)) = lower(trim($1)) THEN 0 ELSE 1 END
 LIMIT 1 FOR UPDATE`;

/** Collection: the asset returns to ACTIVE with no assignment, keeping notes. */
export const FIXED_ASSET_COLLECT_SQL = `UPDATE fixed_assets SET
  status = 'ACTIVE',
  assigned_type = NULL,
  assigned_customer_id = NULL,
  assigned_customer_name = NULL,
  assigned_location_id = NULL,
  assigned_location_name = NULL,
  assigned_employee_id = NULL,
  assigned_employee_name = NULL,
  assigned_work_order_id = NULL,
  assignment_date_ad = NULL,
  assignment_date_bs = NULL,
  assignment_notes = $2,
  device_serial = NULL,
  updated_at = NOW()
 WHERE id = $1`;

/**
 * INSTALL: a unit dispatched to a technician is installed at the customer the
 * work order names. This is the only writer of the customer attribution for
 * that path, and it stamps `assignment_date_ad/bs` with the COMPLETION date —
 * that date is what starts the customer's warranty (the dispatch left it null
 * on purpose). The employee columns are cleared in the same statement, so the
 * unit cannot look held by the technician and installed at the customer at once.
 */
export const FIXED_ASSET_INSTALL_AT_CUSTOMER_SQL = `UPDATE fixed_assets SET
  status = 'ASSIGNED_TO_CUSTOMER',
  assigned_type = 'CUSTOMER',
  assigned_customer_id = $2,
  assigned_customer_name = $3,
  assigned_employee_id = NULL,
  assigned_employee_name = NULL,
  assigned_location_id = NULL,
  assigned_location_name = NULL,
  assignment_date_ad = $4,
  assignment_date_bs = $5,
     assignment_notes = $6,
  updated_at = NOW()
 WHERE id = $1
RETURNING id`;

/**
 * The fixed asset a serial names, when one employee holds it. The install flow
 * resolves the phone's `serialUsed` through this instead of guessing a product:
 * a unit that has an asset row is owned by that row (with its cost and
 * depreciation), never by the quantity custody ledger.
 */
/**
 * The person a fixed asset is dispatched to. Branch-scoped: an asset leaves its
 * own branch's shelf, so the holder must belong to that branch.
 */
export const EMPLOYEE_FOR_ASSET_DISPATCH_SQL = `SELECT id, name, employee_code AS "employeeCode",
         branch_id AS "branchId" FROM employees WHERE id = $1 AND branch_id = $2`;

/**
 * The visit an asset is dispatched for. Its customer is what the install later
 * stamps; its technician (when set) must be the person holding the unit.
 */
export const WORK_ORDER_FOR_ASSET_DISPATCH_SQL = `SELECT id, work_order_no AS "workOrderNo", status,
         technician_id AS "technicianId", customer_id AS "customerId"
    FROM field_work_orders WHERE id = $1 AND branch_id = $2`;

/**
 * The product row the install reads the seller warranty term from. The caller
 * may already hold the product list; when it does not (the phone), one row is
 * enough.
 */
export const PRODUCT_INSTALL_TERM_SQL = `SELECT id, name, sku, cost_price::numeric AS "costPrice",
         seller_warranty_months AS "sellerWarrantyMonths"
    FROM products WHERE id = $1`;

export const FIXED_ASSET_HELD_BY_SERIAL_SQL = `SELECT id, tag_number AS "tagNumber", device_serial AS "deviceSerial"
  FROM fixed_assets
 WHERE lower(trim(device_serial)) = lower(trim($1))
   AND assigned_employee_id = $2
   AND status = 'IN_USE'
 LIMIT 1`;

/** Exchange: same tag and assignment, identity moved to the replacement. */
export const FIXED_ASSET_MOVE_SERIAL_SQL = `UPDATE fixed_assets SET
  device_serial = $2,
  assignment_notes = $3,
  updated_at = NOW()
 WHERE id = $1`;

/** Proves the deployment consumed one unit of branch stock for this asset. */
export const FIXED_ASSET_DEPLOY_PROOF_SQL = `SELECT 1 FROM transaction_logs
 WHERE change_type = 'STOCK_OUT' AND product_id = $1
   AND (reference_doc_id = $2 OR reference_doc_id = $3)
 LIMIT 1`;

/** Idempotency probe for a lifecycle ledger row (same id = same event). */
export const TXN_FIND_BY_ID_SQL = 'SELECT id FROM transaction_logs WHERE id = $1';

/** The cost a movement row recorded, recovered when a CPE unit is released. */
export const TXN_ISSUE_COST_SQL =
  'SELECT unit_cost::numeric AS "unitCost" FROM transaction_logs WHERE id = $1';

/** Row lock used before a collection credit or an exchange deduction. */
export const STOCK_LOCK_ONE_SQL =
  'SELECT quantity_on_hand FROM inventory_stock WHERE product_id = $1 AND branch_id = $2 FOR UPDATE';

/** The replacement unit's catalogue identity, from the register itself. */
export const CPE_REPLACEMENT_UNIT_SQL = `SELECT product_id AS "productId", product_name AS "productName"
 FROM serial_log WHERE lower(trim(device_serial)) = lower(trim($1)) LIMIT 1`;

// ---------------------------------------------------------------------------
// Stock operations
// ---------------------------------------------------------------------------

export const STOCK_OP_SELECT_COLUMNS =
  'id, reference_number AS "referenceNumber", type, technician_name AS "technicianName", employee_id AS "employeeId", custody_group_id AS "custodyGroupId", work_order_ref AS "workOrderRef", branch_id AS "branchId", branch_name AS "branchName", destination_warehouse_id AS "destinationWarehouseId", destination_warehouse_name AS "destinationWarehouseName", product_id AS "productId", quantity_changed AS "quantityChanged", cost_per_unit AS "costPerUnit", total_value AS "totalValue", reason, inspector_name AS "inspectorName", date_ad AS "dateAD", date_bs AS "dateBS", fiscal_year AS "fiscalYear", status, items, created_at AS "createdAt"';

/**
 * Builds the stock-operations list query. A concrete branch also sees
 * operations destined for its warehouse (OR destination_warehouse_id).
 */
export function buildStockOperationListQuery(branchId?: unknown): { sql: string; params: unknown[] } {
  const filter = branchId && branchId !== 'ALL';
  return {
    sql:
      `SELECT ${STOCK_OP_SELECT_COLUMNS} FROM stock_operations` +
      (filter ? ' WHERE branch_id = $1 OR destination_warehouse_id = $1' : '') +
      ' ORDER BY created_at DESC',
    params: filter ? [branchId] : [],
  };
}

export interface StockOperationQueryOptions {
  /** Concrete branch (also matches ops destined for its warehouse) or 'ALL'. */
  branchId?: unknown;
  /** Operation type filter, e.g. CONSUMABLE_ISSUE. */
  type?: unknown;
  /** Status filter; rows with NULL status count as LOGGED. */
  status?: unknown;
  /** Free-text search across reference, technician, work order, reason and items. */
  query?: unknown;
  /** Inclusive lower bound on the operation day (date_ad), AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on the operation day, AD YYYY-MM-DD. */
  dateToAD?: unknown;
}

/**
 * Builds the stock-operations WHERE fragment (starting with ' WHERE 1=1')
 * and its positional parameters. A concrete branch also sees operations
 * destined for its warehouse, matching buildStockOperationListQuery. Search
 * covers the header columns plus the JSONB items blob (product names, SKUs,
 * POP locations, customer names). Date bounds apply to date_ad.
 */
export function buildStockOperationWhere(opts: StockOperationQueryOptions): { whereSql: string; params: unknown[] } {
  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (opts.branchId && opts.branchId !== 'ALL') {
    params.push(opts.branchId as string);
    whereSql += ` AND (branch_id = $${params.length} OR destination_warehouse_id = $${params.length})`;
  }
  if (opts.type && typeof opts.type === 'string' && opts.type.trim()) {
    const types = opts.type.split(',').map((value) => value.trim()).filter(Boolean);
    if (types.length === 1) {
      params.push(types[0]);
      whereSql += ` AND type = $${params.length}`;
    } else if (types.length > 1) {
      params.push(types);
      whereSql += ` AND type = ANY($${params.length})`;
    }
  }
  if (opts.status && opts.status !== 'ALL') {
    params.push(opts.status as string);
    whereSql += ` AND COALESCE(status, 'LOGGED') = $${params.length}`;
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    const like = `%${opts.query.trim().toLowerCase()}%`;
    params.push(like);
    // Generated search projection + trigram GIN (schema.sql §B2). The old
    // column-by-column OR could not use an items-only index because the
    // unindexed header branches forced a sequential scan.
    whereSql += ` AND search_text LIKE $${params.length}`;
  }
  if (typeof opts.dateFromAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFromAD)) {
    params.push(opts.dateFromAD);
    whereSql += ` AND date_ad >= $${params.length}::date`;
  }
  if (typeof opts.dateToAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateToAD)) {
    params.push(opts.dateToAD);
    whereSql += ` AND date_ad <= $${params.length}::date`;
  }
  return { whereSql, params };
}

/** Counts stock_operations rows with the same filter fragment (paging totals). */
export const STOCK_OP_COUNT_PREFIX = 'SELECT COUNT(*)::int AS count FROM stock_operations';

export function buildStockOperationCountQuery(opts: StockOperationQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildStockOperationWhere(opts);
  return { sql: STOCK_OP_COUNT_PREFIX + whereSql, params };
}

/** Per-status counts with the same filter fragment (register KPI/context). */
export function buildStockOperationStatusCountQuery(opts: StockOperationQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildStockOperationWhere(opts);
  return { sql: 'SELECT status, COUNT(*)::int AS count FROM stock_operations' + whereSql + ' GROUP BY status', params };
}

/**
 * Paged stock-operations list query. When `paging` is provided a clamped
 * LIMIT/OFFSET clause (1-indexed page) is appended after the ORDER BY.
 */
export function buildStockOperationPagedQuery(opts: StockOperationQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildStockOperationWhere(opts);
  let sql = `SELECT ${STOCK_OP_SELECT_COLUMNS} FROM stock_operations` + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  } else {
    sql += ' LIMIT 10000';
  }
  return { sql, params };
}

/** SCALE-2 keyset page: `(created_at, id)` descending, one extra row for hasMore. */
export function buildStockOperationKeysetQuery(
  opts: StockOperationQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[]; limit: number } {
  const { whereSql, params } = buildStockOperationWhere(opts);
  let sql = `SELECT ${STOCK_OP_SELECT_COLUMNS} FROM stock_operations` + whereSql;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params, limit };
}

export const STOCK_OPERATION_INSERT_SQL = `INSERT INTO stock_operations (
   id, reference_number, type, technician_name, employee_id, custody_group_id, work_order_ref, branch_id, branch_name, destination_warehouse_id, destination_warehouse_name, product_id, quantity_changed, cost_per_unit, total_value, reason, inspector_name, date_ad, date_bs, fiscal_year, status, items
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
 ON CONFLICT (id, date_ad) DO UPDATE SET
   status = EXCLUDED.status,
   items = EXCLUDED.items;`;

/**
 * SCALE-3: the month child must exist before its row lands, or the row falls
 * into `stock_operations_default` and can never be pruned. Same single-SQL-
 * function path the boot provisioner and `check:partitions` use.
 */
export const ENSURE_STOCK_OPERATION_PARTITION_SQL = 'SELECT ensure_stock_operation_month_partition($1::date)';

export function stockOperationInsertParams(
  op: Record<string, any>,
  opType: string,
  totalValue: number,
  itemsJson: string
): unknown[] {
  return [
    op.id,
    op.referenceNumber,
    opType,
    op.technicianName || null,
    op.employeeId || null,
    op.custodyGroupId || null,
    op.workOrderRef || null,
    op.branchId || 'WH001',
    op.branchName,
    op.destinationWarehouseId,
    op.destinationWarehouseName,
    op.productId || null,
    Number(op.quantityChanged) || 0,
    Number(op.costPerUnit) || 0,
    totalValue,
    op.reason || '',
    op.inspectorName || null,
    op.dateAD,
    op.dateBS,
    op.fiscalYear,
    op.status,
    itemsJson,
  ];
}

/** DAMAGE: moves units from usable to damaged, guarding on usable stock. */
export const STOCK_DAMAGE_APPLY_SQL = `UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand - $1, damaged_qty = damaged_qty + $1, last_updated = CURRENT_TIMESTAMP WHERE product_id = $2 AND branch_id = $3 AND quantity_on_hand >= $1;`;

/** PULLOUT of damaged stock: releases damaged units only. */
export const STOCK_RELEASE_DAMAGED_SQL = `UPDATE inventory_stock SET damaged_qty = damaged_qty - $1, last_updated = CURRENT_TIMESTAMP WHERE product_id = $2 AND branch_id = $3 AND damaged_qty >= $1;`;

/** Restores a damaged-stock pullout back into the branch's damaged pool. */
export const STOCK_RESTORE_DAMAGED_SQL = `UPDATE inventory_stock SET damaged_qty = damaged_qty + $1, last_updated = CURRENT_TIMESTAMP WHERE product_id = $2 AND branch_id = $3;`;

/** Consumes usable stock (pull-out, stock-out, consumable issue). */
export const STOCK_CONSUME_QOH_SQL = `UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand - $1, last_updated = CURRENT_TIMESTAMP WHERE product_id = $2 AND branch_id = $3 AND quantity_on_hand >= $1;`;

/** Reversal of a damage op: damaged units return to usable stock. */
export const STOCK_REVERSE_DAMAGE_SQL = `UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand + $1, damaged_qty = damaged_qty - $1, last_updated = CURRENT_TIMESTAMP WHERE product_id = $2 AND branch_id = $3 AND damaged_qty >= $1;`;


export const STOCK_OPERATION_CANCEL_SQL = `UPDATE stock_operations SET status = 'CANCELLED', updated_by = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2;`;

/** Locks a stock-operation row and reads the fields needed to receive it. */
export const STOCK_OPERATION_FIND_FOR_RECEIVE_SQL =
  'SELECT id, reference_number AS "referenceNumber", status, type, branch_id AS "branchId", date_ad AS "dateAD", date_bs AS "dateBS", destination_warehouse_id AS "destinationWarehouseId", items FROM stock_operations WHERE id = $1 FOR UPDATE';

/** Full-row read by id for the receive/reverse pre-checks (mirror step 3: PG-first). */
export const STOCK_OPERATION_FIND_BY_ID_SQL = `SELECT ${STOCK_OP_SELECT_COLUMNS} FROM stock_operations WHERE id = $1`;

export const STOCK_OPERATION_SET_STATUS_SQL = 'UPDATE stock_operations SET status = $1 WHERE id = $2';

/**
 * Settles received pull-out units into the destination warehouse stock. The
 * destination's moving average is re-weighted by the dispatch cost stamped on
 * the receipt, so the stock register value matches the posted GL debit.
 */
export const PULLOUT_RECEIVE_STOCK_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty, average_cost)
 VALUES ($1, $2, $3, $4, 0, $5)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   average_cost = CASE
     WHEN inventory_stock.quantity_on_hand + $4 > 0
     THEN ROUND((
       inventory_stock.quantity_on_hand * inventory_stock.average_cost + $4 * $5
     ) / (inventory_stock.quantity_on_hand + $4), 4)
     ELSE inventory_stock.average_cost
   END,
   quantity_on_hand = inventory_stock.quantity_on_hand + $4,
   last_updated = CURRENT_TIMESTAMP;`;

export function pulloutReceiveStockParams(
  destBranchId: string,
  item: Record<string, any>,
  unitCost = 0
): unknown[] {
  return [
    `stk-${destBranchId.toLowerCase()}-${item.productId}`,
    item.productId,
    destBranchId,
    Number(item.quantity) || 1,
    Math.max(0, Number(unitCost) || 0),
  ];
}

/** Receives damaged pull-out units into the destination's damaged pool only. */
export const PULLOUT_RECEIVE_DAMAGED_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, damaged_qty)
 VALUES ($1, $2, $3, 0, $4)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   damaged_qty = inventory_stock.damaged_qty + $4,
   last_updated = CURRENT_TIMESTAMP;`;

export function pulloutReceiveDamagedParams(destBranchId: string, item: Record<string, any>): unknown[] {
  return [`stk-${destBranchId.toLowerCase()}-${item.productId}`, item.productId, destBranchId, Number(item.quantity) || 1];
}

// ---------------------------------------------------------------------------
// Customer devices (CPE)
// ---------------------------------------------------------------------------

export const CDR_SELECT_COLUMNS =
  'id, customer_id AS "customerId", customer_name AS "customerName", customer_code AS "customerCode", contact_phone AS "contactPhone", installation_address AS "installationAddress", branch_id AS "branchId", product_name AS "productName", device_serial AS "deviceSerial", pon_serial AS "ponSerial", mac_address AS "macAddress", status, issued_date_ad AS "issuedDateAD", issued_date_bs AS "issuedDateBS", purchase_bill_ref AS "purchaseBillRef", notes';

/**
 * The exact expression `idx_customer_devices_global_trgm` indexes
 * (schema.sql). Keep the two in lock-step: if this text changes, the index must
 * be rebuilt, or every debounced register search falls back to a sequential
 * scan of the device table (VOL-4b).
 */
export const CDR_SEARCH_TEXT_SQL =
  "lower(COALESCE(customer_code, '') || ' ' || COALESCE(customer_name, '') || ' ' || " +
  "COALESCE(product_name, '') || ' ' || COALESCE(device_serial, '') || ' ' || " +
  "COALESCE(pon_serial, '') || ' ' || COALESCE(mac_address, '') || ' ' || " +
  "COALESCE(contact_phone, ''))";

export const CUSTOMER_DEVICE_PAGE_SIZE_DEFAULT = 15;
export const CUSTOMER_DEVICE_PAGE_SIZE_MAX = 200;
/** Hard cap for the register's CSV export; beyond this the caller reports truncation. */
export const CUSTOMER_DEVICE_EXPORT_MAX = 20000;

/** The statuses the register and its status filter can name (schema CHECK). */
export const CUSTOMER_DEVICE_STATUSES = [
  'ACTIVE', 'SUSPENDED', 'DISCONNECTED', 'RETURNED', 'REFUND', 'EXCHANGED', 'RENTAL', 'ROUTER_COLLECTED', 'IN_STOCK',
] as const;
export type CustomerDeviceStatus = (typeof CUSTOMER_DEVICE_STATUSES)[number];

/** Only whitelisted statuses reach SQL; unknown values mean "no status filter". */
export function normalizeCustomerDeviceStatuses(status: unknown): CustomerDeviceStatus[] {
  const raw = Array.isArray(status)
    ? status
    : typeof status === 'string'
      ? status.split(',')
      : [];
  const allowed = new Set<string>(CUSTOMER_DEVICE_STATUSES);
  const result: CustomerDeviceStatus[] = [];
  for (const value of raw) {
    const normalized = String(value || '').trim().toUpperCase();
    if (allowed.has(normalized) && !result.includes(normalized as CustomerDeviceStatus)) {
      result.push(normalized as CustomerDeviceStatus);
    }
  }
  return result;
}

export interface CustomerDeviceQueryOptions {
  /** A single branch id, or 'ALL'. Ignored when `branchScope` is present. */
  branchId?: unknown;
  /** Explicit allowed-branch list resolved from the authenticated user. */
  branchScope?: string[];
  query?: unknown;
  /** Exact customer attribution (the directory's expanded-row read). */
  customerId?: unknown;
  /** One status, a comma-separated list, or an array. */
  status?: unknown;
  productName?: unknown;
  issuedFrom?: unknown;
  issuedTo?: unknown;
}

/** Strict YYYY-MM-DD, so a bad bound is dropped rather than reaching a DATE cast. */
function dateBound(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? value.trim() : undefined;
}

/**
 * WHERE fragment shared by the paged register, its export and the overview
 * counts: branch scope, indexed text search, status, product and
 * commissioned-date window.
 */
export function buildCustomerDeviceWhere(opts: CustomerDeviceQueryOptions = {}): { whereSql: string; params: unknown[] } {
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (Array.isArray(opts.branchScope)) {
    if (opts.branchScope.length === 0) {
      conditions.push('FALSE');
    } else {
      params.push(opts.branchScope);
      conditions.push(`branch_id = ANY($${params.length})`);
    }
  } else if (typeof opts.branchId === 'string' && opts.branchId && opts.branchId !== 'ALL') {
    params.push(opts.branchId);
    conditions.push(`branch_id = $${params.length}`);
  }

  if (typeof opts.customerId === 'string' && opts.customerId.trim()) {
    const customerId = opts.customerId.trim();
    params.push(customerId, customerId);
    conditions.push(`(customer_code = $${params.length - 1} OR customer_id = $${params.length})`);
  }

  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    params.push(`%${opts.query.trim().toLowerCase()}%`);
    conditions.push(`${CDR_SEARCH_TEXT_SQL} LIKE $${params.length}`);
  }

  const statuses = normalizeCustomerDeviceStatuses(opts.status);
  if (statuses.length > 0) {
    params.push(statuses);
    conditions.push(`status = ANY($${params.length})`);
  }

  if (opts.productName && typeof opts.productName === 'string' && opts.productName.trim()) {
    params.push(opts.productName.trim());
    conditions.push(`product_name = $${params.length}`);
  }

  const from = dateBound(opts.issuedFrom);
  if (from) {
    params.push(from);
    conditions.push(`issued_date_ad >= $${params.length}`);
  }
  const to = dateBound(opts.issuedTo);
  if (to) {
    params.push(to);
    conditions.push(`issued_date_ad <= $${params.length}`);
  }

  return { whereSql: conditions.length ? ' WHERE ' + conditions.join(' AND ') : '', params };
}

/** Clamped paging values, echoed back to the client so its footer can trust them. */
export function normalizeCustomerDevicePaging(page?: unknown, pageSize?: unknown): { page: number; pageSize: number } {
  const requestedSize = Math.floor(Number(pageSize));
  const size = Number.isFinite(requestedSize) && requestedSize > 0
    ? Math.min(CUSTOMER_DEVICE_PAGE_SIZE_MAX, requestedSize)
    : CUSTOMER_DEVICE_PAGE_SIZE_DEFAULT;
  const requestedPage = Math.floor(Number(page));
  return { page: Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1, pageSize: size };
}

/**
 * WTY-5: the current SELLER coverage travels with the device row. A device
 * with no row returns NULL dates and NULL state, so the register can say "No
 * warranty" instead of inventing a term from the issue date.
 */
export const CDR_SELLER_COVERAGE_JOIN_SQL = `
  LEFT JOIN LATERAL (
    SELECT w.start_date_ad AS seller_start, w.end_date_ad AS seller_end
    FROM warranty_coverages w
    WHERE w.coverage_type = 'SELLER'
      AND w.device_record_id = customer_device_records.id
      AND w.is_current
    ORDER BY w.created_at DESC
    LIMIT 1
  ) seller_warranty ON TRUE`;

export const CDR_SELLER_COVERAGE_COLUMNS = `
  seller_warranty.seller_start AS "sellerWarrantyStartDateAD",
  seller_warranty.seller_end AS "sellerWarrantyEndDateAD",
  CASE
    WHEN seller_warranty.seller_end IS NULL THEN NULL
    WHEN seller_warranty.seller_end < CURRENT_DATE THEN 'EXPIRED'
    WHEN seller_warranty.seller_end <= CURRENT_DATE + 30 THEN 'EXPIRING_SOON'
    ELSE 'VALID' END AS "sellerWarrantyState"`;

/** The register page, ordered by the composite `(branch_id, created_at, id)` index. */
export function buildCustomerDevicePageQuery(opts: CustomerDeviceQueryOptions = {}, page = 1, pageSize = CUSTOMER_DEVICE_PAGE_SIZE_DEFAULT) {
  const { whereSql, params } = buildCustomerDeviceWhere(opts);
  const sql = `SELECT ${CDR_SELECT_COLUMNS}, ${CDR_SELLER_COVERAGE_COLUMNS}
    FROM customer_device_records${CDR_SELLER_COVERAGE_JOIN_SQL}${whereSql}
    ORDER BY created_at DESC, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  return { sql, params };
}

/** Filtered total for the page footer and the export envelope. */
export function buildCustomerDeviceCountQuery(opts: CustomerDeviceQueryOptions = {}) {
  const { whereSql, params } = buildCustomerDeviceWhere(opts);
  return { sql: `SELECT COUNT(*)::int AS count FROM customer_device_records${whereSql}`, params };
}

/**
 * CSV export: every row matching the filters, capped at one more than the
 * export limit so the caller can honestly report truncation instead of
 * silently exporting a prefix.
 */
export function buildCustomerDeviceExportQuery(opts: CustomerDeviceQueryOptions = {}) {
  const { whereSql, params } = buildCustomerDeviceWhere(opts);
  const sql = `SELECT ${CDR_SELECT_COLUMNS}, ${CDR_SELLER_COVERAGE_COLUMNS}
    FROM customer_device_records${CDR_SELLER_COVERAGE_JOIN_SQL}${whereSql}
    ORDER BY created_at DESC, id DESC LIMIT ${CUSTOMER_DEVICE_EXPORT_MAX + 1}`;
  return { sql, params };
}

/** One row per status under the same WHERE (search/date filters apply, status does not). */
export function buildCustomerDeviceOverviewQuery(opts: CustomerDeviceQueryOptions = {}) {
  const { branchScope, branchId, query, productName, issuedFrom, issuedTo } = opts;
  const { whereSql, params } = buildCustomerDeviceWhere({ branchScope, branchId, query, productName, issuedFrom, issuedTo });
  return {
    sql: `SELECT status, COUNT(*)::int AS count FROM customer_device_records${whereSql} GROUP BY status ORDER BY status ASC`,
    params,
  };
}

export const CDR_DUPLICATE_CHECK_SQL = `SELECT
           CASE
             WHEN UPPER(TRIM(device_serial)) = $2 THEN 'device_serial'
             WHEN ($3 <> '' AND UPPER(TRIM(pon_serial)) = $3) THEN 'pon_serial'
             ELSE 'mac_address'
           END AS field,
           device_serial AS "deviceSerial"
         FROM customer_device_records
         WHERE id <> $1 AND (
           UPPER(TRIM(device_serial)) = $2
           OR ($3 <> '' AND UPPER(TRIM(pon_serial)) = $3)
           OR ($4 <> '' AND (
             UPPER(TRIM(COALESCE(mac_address, ''))) = UPPER(TRIM($4))
             OR ($4 ~ '^[0-9A-F]{12}$' AND
               regexp_replace(UPPER(COALESCE(mac_address, '')), '[^0-9A-F]', '', 'g') = $4)
           ))
         ) LIMIT 1`;

/**
 * CDR_SERIAL_ROW_SQL — the register row (if any) already tracking a serial,
 * whatever its status. customer_device_records holds at most ONE row per
 * serial (uq_customer_device_device_serial), so a deployment must know which
 * of the two mutually exclusive cases it is in: no row (insert) or a closed
 * row that has to be re-activated (update). Reading the status is what
 * decides; an ACTIVE row means the deployment is already registered.
 */
export const CDR_SERIAL_ROW_SQL = `SELECT id, status FROM customer_device_records
         WHERE lower(trim(device_serial)) = lower(trim($1))
         LIMIT 1`;

/**
 * CDR_REDEPLOY_BY_SERIAL_SQL — re-activates the register row a previously
 * collected / refunded / exchanged unit still owns, for a re-rental or an
 * exchange INTO a serial the register has seen before.
 *
 * A plain INSERT is not an option there: the partial unique index
 * uq_customer_device_device_serial rejects a second row for the same serial
 * and rolls back the whole deployment transaction — including the stock
 * deduction and the serial flip. Only the rented-device state is refreshed;
 * the row's id (and any audit reference to it) is preserved.
 */
export const CDR_REDEPLOY_BY_SERIAL_SQL = `UPDATE customer_device_records SET
   customer_id = $2, customer_name = $3, customer_code = $4, contact_phone = $5,
   installation_address = $6, branch_id = $7, product_name = $8, pon_serial = $9,
   mac_address = $10, status = $11, issued_date_ad = $12, issued_date_bs = $13,
   purchase_bill_ref = $14, notes = $15, updated_at = CURRENT_TIMESTAMP
 WHERE lower(trim(device_serial)) = lower(trim($1))
 RETURNING id, status`;

/**
 * Params for CDR_REDEPLOY_BY_SERIAL_SQL: the insert column order with the
 * serial hoisted to $1 (it is the match key, not a written column).
 */
export function cdrRedeployParams(r: CustomerDeviceRecord): unknown[] {
  return [
    r.deviceSerial,
    r.customerId,
    r.customerName,
    r.customerCode,
    r.contactPhone || '',
    r.installationAddress || '',
    r.branchId || 'WH001',
    r.productName,
    r.ponSerial || r.deviceSerial,
    r.macAddress || null,
    r.status,
    r.issuedDateAD,
    r.issuedDateBS,
    r.purchaseBillRef || null,
    r.notes || '',
  ];
}

/**
 * CUSTOMER_FOR_CDR_INSERT_SQL — customer metadata (code / phone / address)
 * stamped onto the rental-CPE row the deploy-from-stock transaction creates.
 * Matched by primary key OR customer code so the assignment payload may carry
 * either form.
 */
export const CUSTOMER_FOR_CDR_INSERT_SQL = `SELECT customer_id, customer_name, contact_number, address
         FROM customer_records WHERE id = $1 OR customer_id = $1 LIMIT 1`;

export const CDR_EXISTING_STATUS_SQL = 'SELECT status FROM customer_device_records WHERE id = $1';

/** CDR_FIND_NARROW_SQL — narrow column set for the status-patch lookup. */
export const CDR_FIND_NARROW_SQL =
  'SELECT id, customer_id AS "customerId", customer_name AS "customerName", customer_code AS "customerCode", branch_id AS "branchId", product_name AS "productName", device_serial AS "deviceSerial", status FROM customer_device_records WHERE id = $1';

/** Status-only update (status patch handler; no serial fallback). */
export const CDR_UPDATE_STATUS_SQL = 'UPDATE customer_device_records SET status = $1 WHERE id = $2';

/** Full row read for the device-exchange handler. */
export const CDR_FIND_ALL_BY_ID_SQL = 'SELECT * FROM customer_device_records WHERE id = $1';

export const CDR_EXCHANGE_STATUS_SQL =
  'UPDATE customer_device_records SET status = $1, notes = $2 WHERE id = $3';

/**
 * Finds the ACTIVE rental-CPE record created for a deployed fixed asset. The
 * deployment flow stamps the asset tag into the record's notes
 * ("[RENTAL CPE ASSET - Tag: FA-…]" / "[FIXED ASSET CPE - Tag: …]"), so the
 * tag is the join key. Active = not already collected/exchanged/cancelled.
 */
export const CDR_FIND_ACTIVE_BY_ASSET_TAG_SQL = `SELECT id FROM customer_device_records
 WHERE notes LIKE $1 AND status NOT IN ('ROUTER_COLLECTED', 'EXCHANGED', 'REFUND')
 ORDER BY created_at DESC LIMIT 1`;

/** Reversal close: marks the rental CPE COLLECTED and appends the reason to notes. */
export const CDR_CLOSE_ON_ASSET_REVERSAL_SQL =
  'UPDATE customer_device_records SET status = $1, notes = $2 WHERE id = $3';

/** CDR_NOTES_BY_ID_SQL — current notes of a CDR row (for reversal note appending). */
export const CDR_NOTES_BY_ID_SQL = 'SELECT notes FROM customer_device_records WHERE id = $1';

/** Plain insert used when an exchange creates the replacement device row. */
export const CDR_EXCHANGE_INSERT_SQL = `INSERT INTO customer_device_records (
     id, customer_id, customer_name, customer_code, contact_phone, installation_address, branch_id, product_name, device_serial, pon_serial, mac_address, status, issued_date_ad, issued_date_bs, purchase_bill_ref, notes
   ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16);`;

/**
 * CDR_ASSIGNMENT_DAMAGED_RETURN_SQL — an exchanged unit returned as
 * defective/RMA lands in the damaged bucket (mirrors
 * CDR_ASSIGNMENT_STOCK_RETURN_SQL, which credits usable stock).
 */
export const CDR_ASSIGNMENT_DAMAGED_RETURN_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, damaged_qty)
 VALUES ($4, $2, $3, $1)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   damaged_qty = inventory_stock.damaged_qty + $1,
   last_updated = CURRENT_TIMESTAMP
 RETURNING damaged_qty`;

/** Assignment upsert: status / branch / notes are refreshed on conflict. */
export const CDR_UPSERT_SQL = `INSERT INTO customer_device_records (
   id, customer_id, customer_name, customer_code, contact_phone, installation_address, branch_id, product_name, device_serial, pon_serial, mac_address, status, issued_date_ad, issued_date_bs, purchase_bill_ref, notes
 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
 ON CONFLICT (id) DO UPDATE SET
   status = EXCLUDED.status,
   branch_id = EXCLUDED.branch_id,
   notes = EXCLUDED.notes;`;

/** Shared param builder for CDR_UPSERT_SQL and CDR_EXCHANGE_INSERT_SQL. */
export function customerDeviceInsertParams(r: CustomerDeviceRecord): unknown[] {
  return [
    r.id,
    r.customerId,
    r.customerName,
    r.customerCode,
    r.contactPhone || '',
    r.installationAddress || '',
    r.branchId || 'WH001',
    r.productName,
    r.deviceSerial,
    r.ponSerial || r.deviceSerial,
    r.macAddress || null,
    r.status,
    r.issuedDateAD,
    r.issuedDateBS,
    r.purchaseBillRef || null,
    r.notes || '',
  ];
}

/** Adjusts usable stock by stockChange when a device is assigned/released. */
export const CDR_ASSIGNMENT_STOCK_SQL = `UPDATE inventory_stock SET quantity_on_hand = quantity_on_hand + $1, last_updated = CURRENT_TIMESTAMP
 WHERE product_id = $2 AND branch_id = $3 AND quantity_on_hand >= $4
 RETURNING quantity_on_hand`;

export function cdrAssignmentStockParams(
  stockChange: number,
  productId: string,
  branchId: string,
  minRequired: number
): unknown[] {
  return [stockChange, productId, branchId, minRequired];
}

/**
 * CDR release credit: returns a device to branch stock, materialising the
 * stock row when the branch has none yet. `quantity_on_hand` is only ever
 * credited (the controller passes a positive stockChange on release), and
 * RETURNING gives the true post-update balance for the ledger row.
 */
export const CDR_ASSIGNMENT_STOCK_RETURN_SQL = `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost)
 VALUES ($4, $2, $3, $1, $5)
 ON CONFLICT (product_id, branch_id) DO UPDATE SET
   average_cost = CASE
     WHEN inventory_stock.quantity_on_hand + $1 > 0
     THEN ROUND((inventory_stock.quantity_on_hand * inventory_stock.average_cost + $1 * $5) / (inventory_stock.quantity_on_hand + $1), 4)
     ELSE inventory_stock.average_cost
   END,
   quantity_on_hand = inventory_stock.quantity_on_hand + $1,
   last_updated = CURRENT_TIMESTAMP
 RETURNING quantity_on_hand`;

export function cdrAssignmentReturnParams(
  stockChange: number,
  productId: string,
  branchId: string,
  unitCost = 0
): unknown[] {
  return [
    stockChange,
    productId,
    branchId,
    `stk-${branchId.toLowerCase()}-${productId}`,
    Math.max(0, Number(unitCost) || 0),
  ];
}

/**
 * Proof that this device serial's stock unit was already consumed by the
 * Assign Fixed Asset deploy-from-stock path: serial_log attributes the serial
 * to a fixed asset AND the deterministic STOCK_OUT ledger row that deploy
 * writes (`txn-asset-<assetId>`) exists. When this matches, the rental-CPE
 * record created for the same deployment must NOT consume a second unit —
 * the asset's ledger row is the single movement for that device.
 */
export const CDR_ASSET_DEPLOY_PROOF_SQL = `SELECT 1 FROM serial_log sl
 WHERE lower(trim(sl.device_serial)) = lower(trim($1))
   AND sl.source_type = 'FIXED_ASSET'
   AND EXISTS (SELECT 1 FROM transaction_logs tl WHERE tl.id = 'txn-asset-' || sl.source_id)
 LIMIT 1`;

/**
 * Auto-provisions/updates the customer directory row and its
 * assigned-devices counter (conflict keyed on customer_id).
 */
export const CDR_CUSTOMER_COUNT_UPSERT_SQL = `INSERT INTO customer_records (id, customer_id, customer_name, username, contact_number, branch_id, address, status, assigned_devices_count)
 VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8)
 ON CONFLICT (customer_id) DO UPDATE SET
   assigned_devices_count = GREATEST(0, customer_records.assigned_devices_count + $8);`;

export function customerCountUpsertParams(p: {
  id: string;
  customerId: string;
  customerName: string;
  username: string;
  contactPhone: string;
  branchId: string;
  installationAddress: string;
  countDelta: number;
}): unknown[] {
  return [
    p.id,
    p.customerId,
    p.customerName,
    p.username,
    p.contactPhone,
    p.branchId,
    p.installationAddress,
    p.countDelta,
  ];
}

// ---------------------------------------------------------------------------
// Serial lookup (GET /api/inventory/serials/lookup)
// ---------------------------------------------------------------------------

/**
 * Builds the three-statement serial lookup: serial_log register first, then
 * customer assignments, then fixed assets (device serial stored as
 * tag_number). `exclude` skips the edited device's own old values — every
 * match is case-insensitive and whitespace-trimmed.
 */
export function buildSerialLookupSql(value: string, exclude: string[]): {
  params: unknown[];
  serialLogSql: string;
  customerDeviceSql: string;
  fixedAssetSql: string;
} {
  const notSelf = exclude.length
    ? ` AND NOT (${['lower(trim(device_serial))', 'lower(trim(pon_serial))', 'lower(trim(mac_address))']
        .map((col) => `${col} IN (${exclude.map((_, i) => `lower(trim($${i + 2}))`).join(', ')})`)
        .join(' OR ')})`
    : '';
  // fixed_assets stores the device serial as tag_number and has no pon/mac
  // columns, so it needs its own exclusion clause built on tag_number only.
  const notSelfAsset = exclude.length
    ? ` AND NOT (lower(trim(tag_number)) IN (${exclude.map((_, i) => `lower(trim($${i + 2}))`).join(', ')}))`
    : '';
  const params = [value, ...exclude];

  return {
    params,
    serialLogSql: `SELECT device_serial AS "deviceSerial", pon_serial AS "ponSerial", mac_address AS "macAddress",
              product_id AS "productId", product_name AS "productName", branch_id AS "branchId",
              (SELECT b.name FROM branches b WHERE b.id = serial_log.branch_id) AS "branchName",
              customer_id AS "customerId", customer_name AS "customerName", status
       FROM serial_log
       WHERE (lower(trim(device_serial)) = lower(trim($1))
           OR lower(trim(pon_serial)) = lower(trim($1))
           OR lower(trim(mac_address)) = lower(trim($1)))${notSelf}
       LIMIT 1`,
    customerDeviceSql: `SELECT device_serial AS "deviceSerial", pon_serial AS "ponSerial", mac_address AS "macAddress",
              product_name AS "productName", branch_id AS "branchId",
              (SELECT b.name FROM branches b WHERE b.id = customer_device_records.branch_id) AS "branchName",
              customer_id AS "customerId", customer_name AS "customerName", status
       FROM customer_device_records
       WHERE (lower(trim(device_serial)) = lower(trim($1))
           OR lower(trim(pon_serial)) = lower(trim($1))
           OR lower(trim(mac_address)) = lower(trim($1)))${notSelf}
       LIMIT 1`,
    fixedAssetSql: `SELECT tag_number AS "deviceSerial", name AS "productName", branch_id AS "branchId",
              (SELECT b.name FROM branches b WHERE b.id = fixed_assets.branch_id) AS "branchName"
       FROM fixed_assets
       WHERE lower(trim(tag_number)) = lower(trim($1))${notSelfAsset}
       LIMIT 1`,
  };
}

// ---------------------------------------------------------------------------
// Serial log register
// ---------------------------------------------------------------------------

export const SERIAL_LOG_SELECT_PREFIX =
  'SELECT id, device_serial AS "deviceSerial", pon_serial AS "ponSerial", mac_address AS "macAddress", product_id AS "productId", product_name AS "productName", branch_id AS "branchId", (SELECT b.name FROM branches b WHERE b.id = serial_log.branch_id) AS "branchName", customer_id AS "customerId", customer_name AS "customerName", status, holder_employee_id AS "holderEmployeeId", (SELECT e.name FROM employees e WHERE e.id = serial_log.holder_employee_id) AS "holderEmployeeName", source_type AS "sourceType", source_id AS "sourceId", history_json AS "historyJson", created_at AS "createdAt", updated_at AS "updatedAt" FROM serial_log';

/** Counts serial_log rows with the same filter fragment (pagination totals). */
/**
 * SERIAL_LOG_USAGE_BY_SERIALS_SQL — what each serial is used FOR, for the
 * register's usage lines. serial_log names the customer of a deployed unit but
 * carries neither the POP/network site it sits in nor the remarks typed when it
 * went out, so the register reads the two records that hold them:
 *
 * - `fixed_assets` — a POP-site or rental-CPE deployment. It has all three
 *   facts (customer, `assigned_location_name`, `assignment_notes`) and it wins
 *   when both records exist;
 * - `customer_device_records` — a CPE installed on a customer line without a
 *   fixed asset. It has the customer and the install `notes`, but no POP site,
 *   so a customer-row serial never invents one.
 *
 * One row per serial (the newest record of each source), keyed by the serial
 * itself so one lookup serves a whole page. Voided assets, unassigned assets
 * and collected/returned CPE rows describe no current use and are skipped.
 */
export const SERIAL_LOG_USAGE_BY_SERIALS_SQL =
  `WITH asset AS (
          SELECT DISTINCT ON (lower(trim(device_serial)))
                 lower(trim(device_serial)) AS serial_key,
                 assigned_customer_name AS customer_name,
                 assigned_location_name AS pop_location_name,
                 assignment_notes AS remarks
            FROM fixed_assets
           WHERE lower(trim(device_serial)) = ANY($1::text[])
             AND status <> 'VOIDED'
             AND assigned_type IS NOT NULL
           ORDER BY lower(trim(device_serial)), created_at DESC
        ), cpe AS (
          SELECT DISTINCT ON (lower(trim(device_serial)))
                 lower(trim(device_serial)) AS serial_key,
                 customer_name AS customer_name,
                 notes AS remarks
            FROM customer_device_records
           WHERE lower(trim(device_serial)) = ANY($1::text[])
             AND status NOT IN ('RETURNED', 'ROUTER_COLLECTED', 'IN_STOCK')
           ORDER BY lower(trim(device_serial)), updated_at DESC
        )
   SELECT COALESCE(a.serial_key, c.serial_key) AS "serialKey",
          COALESCE(a.customer_name, c.customer_name) AS "usageCustomerName",
          a.pop_location_name AS "popLocationName",
          COALESCE(a.remarks, c.remarks) AS "remarks"
     FROM asset a
     FULL OUTER JOIN cpe c ON c.serial_key = a.serial_key`;

export const SERIAL_LOG_COUNT_PREFIX = 'SELECT COUNT(*)::int AS count FROM serial_log';

/** SERIAL_LOG_FIND_IN_STOCK_BY_SERIAL_SQL — IN_STOCK unit lookup for deploy-from-stock. */
export const SERIAL_LOG_FIND_IN_STOCK_BY_SERIAL_SQL =
  `SELECT id, history_json AS "historyJson" FROM serial_log
   WHERE lower(trim(device_serial)) = lower(trim($1)) AND status = 'IN_STOCK' LIMIT 1`;

/**
 * SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL — flips an IN_STOCK unit to its deployed
 * status and records the customer attribution carried by the deploying asset
 * ($6/$7). COALESCE keeps location/POP deployments (null customer) from
 * wiping an existing attribution.
 */
export const SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL =
  `UPDATE serial_log SET status = $1, source_type = 'FIXED_ASSET', source_id = $2, history_json = $3, updated_at = $4,
          customer_id = COALESCE($6, customer_id), customer_name = COALESCE($7, customer_name)
   WHERE id = $5`;

/**
 * SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL — flips a deployed unit back to IN_STOCK
 * (unassign restock). IN_STOCK clears the customer attribution, matching the
 * CDR-sync semantics (SERIAL_LOG_SYNC_ON_CDR_SQL clears on IN_STOCK).
 */
/** Lock the asset row while it is voided; the caller owns the transaction. */
export const FIXED_ASSET_VOID_LOCK_SQL = `
  SELECT id, tag_number AS "tagNumber", branch_id AS "branchId", product_id AS "productId",
         device_serial AS "deviceSerial", status, acquisition_cost AS "acquisitionCost",
         depreciation_method AS "depreciationMethod", depreciation_rate_percent AS "depreciationRatePercent",
         useful_life_years AS "usefulLifeYears", salvage_value_percent AS "salvageValuePercent",
         capitalization_date_ad AS "capitalizationDateAD", is_demo AS "isDemo"
    FROM fixed_assets WHERE id = $1 FOR UPDATE`;

/** A voided capitalization must have no depreciation already posted against it. */
export const FIXED_ASSET_DEPRECIATION_POSTINGS_COUNT_SQL = `
  SELECT COUNT(*)::int AS count FROM fixed_asset_depreciation_postings WHERE asset_id = $1`;

export const FIXED_ASSET_MARK_VOIDED_SQL = `
  UPDATE fixed_assets
     SET status = 'VOIDED', voided_at = now(), voided_by = $2, void_reason = $3,
         updated_at = now()
   WHERE id = $1 AND status <> 'VOIDED'
  RETURNING ${ASSET_SELECT_COLUMNS}`;

/** A voided unit returns to the shelf whatever deployed state it had. */
export const SERIAL_LOG_RESTORE_ON_VOID_SQL = `
  UPDATE serial_log SET status = 'IN_STOCK', customer_id = NULL, customer_name = NULL,
         holder_employee_id = NULL, updated_at = now()
   WHERE lower(trim(device_serial)) = lower(trim($1)) AND status <> 'IN_STOCK'`;
export const SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL =
  `UPDATE serial_log SET status = 'IN_STOCK', source_type = 'FIXED_ASSET', source_id = $1, customer_id = NULL, customer_name = NULL, updated_at = $2
   WHERE lower(trim(device_serial)) = lower(trim($3)) AND status IN ('POP_LOCATION_ASSIGNED', 'CUSTOMER_ASSIGNED')`;

/**
 * SERIAL_LOG_SYNC_ON_CDR_SQL — keeps the Serial Log Register in step with a
 * Customer Device Serials lifecycle mutation (assign, collect, refund,
 * approval-executed status change, exchange). UPDATE-if-exists by the same
 * case/trim-insensitive key as uq_serial_log_device_serial: a CDR row naming
 * a serial the register has never seen must NOT fabricate a register entry.
 * IN_STOCK clears the customer attribution; every other status keeps/sets it.
 * The new history entry ($5, a JSON array string) is appended atomically.
 */
export const SERIAL_LOG_SYNC_ON_CDR_SQL = `UPDATE serial_log
 SET status = $1::varchar,
     customer_id = CASE WHEN $1::varchar = 'IN_STOCK' THEN NULL ELSE COALESCE($2::varchar, customer_id) END,
     customer_name = CASE WHEN $1::varchar = 'IN_STOCK' THEN NULL ELSE COALESCE($3::varchar, customer_name) END,
     branch_id = COALESCE($4::varchar, branch_id),
     history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $5::jsonb)::text,
     updated_at = NOW()
 WHERE lower(trim(device_serial)) = lower(trim($6::text))`;

export function serialLogCdrSyncParams(opts: {
  status: string;
  customerId?: string | null;
  customerName?: string | null;
  branchId?: string | null;
  /** JSON array string (from cdrHistoryEntry) appended to history_json. */
  historyEntry: string;
  deviceSerial: string;
}): unknown[] {
  return [
    opts.status,
    opts.customerId ?? null,
    opts.customerName ?? null,
    opts.branchId ?? null,
    opts.historyEntry,
    opts.deviceSerial,
  ];
}

// ---------------------------------------------------------------------------
// SER-1: stock-operation serial lifecycle
// ---------------------------------------------------------------------------

/**
 * Issues a unit from a stock operation: only a row still IN_STOCK at the
 * operation's branch is flipped, and source_type/source_id point back at the
 * operation so its reversal can restore exactly the units it issued. The gate
 * already locked the row in this transaction, so a zero row means the register
 * changed underneath the operation; the caller rolls back.
 */
export const SERIAL_LOG_ISSUE_ON_OPERATION_SQL = `UPDATE serial_log SET
  status = $1::varchar,
  -- A unit issued to a person is held by them; every other issue state has no
  -- holder (a pullout is in transit, a sale belongs to the customer).
  holder_employee_id = CASE WHEN $1::varchar = 'IN_CUSTODY' THEN $7::varchar ELSE NULL END,
  source_type = 'STOCK_OP',
  source_id = $2,
  history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $3::jsonb)::text,
  updated_at = $4
 WHERE lower(trim(device_serial)) = lower(trim($5::text))
   AND branch_id = $6
   AND status = 'IN_STOCK'
 RETURNING id`;

/** Restores every unit this operation still holds in `fromStatus` to stock. */
export const SERIAL_LOG_RESTORE_ON_OPERATION_REVERSAL_SQL = `UPDATE serial_log SET
  status = 'IN_STOCK',
  customer_id = NULL,
  customer_name = NULL,
  holder_employee_id = NULL,
  source_type = 'STOCK_OP',
  source_id = $1,
  history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $2::jsonb)::text,
  updated_at = $3
 WHERE source_id = $1
   AND status = $4
   AND branch_id = $5
 RETURNING device_serial AS "deviceSerial"`;

/** Lands a received pullout's in-transit units at the destination branch. */
export const SERIAL_LOG_RECEIVE_PULLOUT_SQL = `UPDATE serial_log SET
  status = 'IN_STOCK',
  branch_id = $1,
  source_type = 'STOCK_OP',
  source_id = $2,
  history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $3::jsonb)::text,
  updated_at = $4
 WHERE source_id = $2
   AND status = 'IN_TRANSIT'
 RETURNING device_serial AS "deviceSerial"`;

/** Per-status counts with the same filter fragment (register KPI cards). */
export const SERIAL_LOG_STATUS_COUNT_SQL = 'SELECT status, COUNT(*)::int AS count FROM serial_log';

// ---------------------------------------------------------------------------
// Serial-level custody (a device on a technician's van, then at a customer)
// ---------------------------------------------------------------------------

/**
 * Locks the units a custody movement is about to move. The caller validates
 * against these rows and then writes with the state it saw, so two callers can
 * never move the same unit.
 */
export const SERIAL_CUSTODY_LOCK_SQL = `SELECT device_serial AS "deviceSerial", product_id AS "productId",
       branch_id AS "branchId", status, holder_employee_id AS "holderEmployeeId"
  FROM serial_log
 WHERE lower(trim(device_serial)) = ANY($1::text[])
 FOR UPDATE`;

/**
 * IN_STOCK → IN_CUSTODY: a serialised unit into one person's hands. Guarded
 * on IN_STOCK at the issuing branch, so a unit already on someone's van, sold,
 * deployed or damaged is refused rather than issued twice.
 */
export const SERIAL_LOG_CUSTODY_ISSUE_SQL = `UPDATE serial_log SET
  status = 'IN_CUSTODY',
  holder_employee_id = $1,
  source_type = $2,
  source_id = $3,
  history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $4::jsonb)::text,
  updated_at = $5
 WHERE lower(trim(device_serial)) = lower(trim($6::text))
   AND branch_id = $7
   AND status = 'IN_STOCK'
 RETURNING device_serial AS "deviceSerial"`;

/**
 * IN_CUSTODY → its next state (`$1`): IN_STOCK on a return, CUSTOMER_ASSIGNED on
 * an installation (customer stamped), CONSUMED with no customer, LOST on a
 * write-off. The holder is the guard — two technicians can hold the same
 * product — and it is cleared by the move.
 */
export const SERIAL_LOG_CUSTODY_RELEASE_SQL = `UPDATE serial_log SET
  status = $1::varchar,
  holder_employee_id = NULL,
  customer_id = CASE WHEN $1::varchar = 'CUSTOMER_ASSIGNED' THEN $2::varchar ELSE NULL END,
  customer_name = CASE WHEN $1::varchar = 'CUSTOMER_ASSIGNED' THEN $3::varchar ELSE NULL END,
  source_type = $4,
  source_id = $5,
  history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $6::jsonb)::text,
  updated_at = $7
 WHERE lower(trim(device_serial)) = lower(trim($8::text))
   AND branch_id = $9
   AND status = 'IN_CUSTODY'
   AND holder_employee_id = $10
 RETURNING device_serial AS "deviceSerial"`;

/** IN_CUSTODY → IN_CUSTODY under a colleague: the units never leave the branch. */
export const SERIAL_LOG_CUSTODY_HOLDER_SQL = `UPDATE serial_log SET
  holder_employee_id = $1,
  source_type = $2,
  source_id = $3,
  history_json = (COALESCE(NULLIF(history_json, ''), '[]')::jsonb || $4::jsonb)::text,
  updated_at = $5
 WHERE lower(trim(device_serial)) = lower(trim($6::text))
   AND branch_id = $7
   AND status = 'IN_CUSTODY'
   AND holder_employee_id = $8
 RETURNING device_serial AS "deviceSerial"`;

export interface SerialLogQueryOptions {
  /** Non-global roles: explicit branch IN-list (already auth-resolved). */
  branchScope?: string[];
  /** Global roles: single optional branch equality filter. */
  globalBranchId?: unknown;
  status?: unknown;
  query?: unknown;
  /** Inclusive lower bound on latest-activity day (updated_at/created_at), AD YYYY-MM-DD. */
  dateFromAD?: unknown;
  /** Inclusive upper bound on latest-activity day, AD YYYY-MM-DD. */
  dateToAD?: unknown;
}

/**
 * Builds the serial-log WHERE fragment (starting with ' WHERE 1=1') and its
 * positional parameters. Branch scoping for non-global users (the 403/empty-
 * set decisions) is resolved by the controller and passed in as `branchScope`;
 * the SQL here stays purely textural.
 *
 * Date bounds apply to the latest-activity day — updated_at falling back to
 * created_at for untouched rows — matching the register's previous in-memory
 * filtering.
 */
export function buildSerialLogWhere(opts: SerialLogQueryOptions): { whereSql: string; params: unknown[] } {
  let whereSql = ' WHERE 1=1';
  const params: unknown[] = [];
  if (opts.branchScope && opts.branchScope.length > 0) {
    const placeholders = opts.branchScope.map((_, i) => `$${params.length + i + 1}`).join(', ');
    whereSql += ` AND branch_id IN (${placeholders})`;
    params.push(...opts.branchScope);
  }
  if (opts.globalBranchId && opts.globalBranchId !== 'ALL') {
    params.push(opts.globalBranchId as string);
    whereSql += ` AND branch_id = $${params.length}`;
  }
  if (opts.status && opts.status !== 'ALL') {
    params.push(opts.status as string);
    whereSql += ` AND status = $${params.length}`;
  }
  if (opts.query && typeof opts.query === 'string' && opts.query.trim()) {
    const like = `%${opts.query.trim().toLowerCase()}%`;
    params.push(like);
    whereSql += ` AND (LOWER(device_serial) LIKE $${params.length} OR LOWER(COALESCE(pon_serial, '')) LIKE $${params.length} OR LOWER(COALESCE(mac_address, '')) LIKE $${params.length} OR LOWER(product_name) LIKE $${params.length} OR LOWER(COALESCE(customer_name, '')) LIKE $${params.length} OR EXISTS (SELECT 1 FROM branches b WHERE b.id = serial_log.branch_id AND (LOWER(b.name) LIKE $${params.length} OR LOWER(b.code) LIKE $${params.length})))`;
  }
  if (typeof opts.dateFromAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFromAD)) {
    params.push(opts.dateFromAD);
    whereSql += ` AND COALESCE(updated_at::date, created_at::date) >= $${params.length}::date`;
  }
  if (typeof opts.dateToAD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateToAD)) {
    params.push(opts.dateToAD);
    whereSql += ` AND COALESCE(updated_at::date, created_at::date) <= $${params.length}::date`;
  }
  return { whereSql, params };
}

/**
 * Builds the serial-log register query. Branch scoping for non-global users
 * (the 403/empty-set decisions) is resolved by the controller and passed in
 * as `branchScope`; the SQL here stays purely textural. When `paging` is
 * provided a LIMIT/OFFSET clause is appended (1-indexed page) so the register
 * can be served page-by-page instead of shipping the whole ledger.
 */
export function buildSerialLogQuery(opts: SerialLogQueryOptions, paging?: { page: number; pageSize: number }): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSerialLogWhere(opts);
  let sql = SERIAL_LOG_SELECT_PREFIX + whereSql + ' ORDER BY created_at DESC';
  if (paging) {
    const pageSize = Math.max(1, Math.min(500, Math.floor(paging.pageSize)));
    const page = Math.max(1, Math.floor(paging.page));
    sql += ` LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  } else {
    sql += ' LIMIT 10000';
  }
  return { sql, params };
}

/** SCALE-2 keyset page for the serial register: `(created_at, id)` descending. */
export function buildSerialLogKeysetQuery(
  opts: SerialLogQueryOptions,
  cursor: [string, string] | undefined,
  limit: number
): { sql: string; params: unknown[]; limit: number } {
  const { whereSql, params } = buildSerialLogWhere(opts);
  let sql = SERIAL_LOG_SELECT_PREFIX + whereSql;
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    sql += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`;
  }
  sql += ` ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
  return { sql, params, limit };
}

/** Counts serial_log rows with the same filter fragment (pagination totals). */
export function buildSerialLogCountQuery(opts: SerialLogQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSerialLogWhere(opts);
  return { sql: SERIAL_LOG_COUNT_PREFIX + whereSql, params };
}

/** Per-status counts with the same filter fragment (register KPI cards). */
export function buildSerialLogStatusCountQuery(opts: SerialLogQueryOptions): { sql: string; params: unknown[] } {
  const { whereSql, params } = buildSerialLogWhere(opts);
  return { sql: SERIAL_LOG_STATUS_COUNT_SQL + whereSql + ' GROUP BY status', params };
}


/**
 * One serial = one row (case/trim-insensitive). Carries the row's status and
 * existing history so the purchase-registration path can decide between
 * inserting, re-activating a unit the vendor took back, and refusing a
 * duplicate — without a second round trip.
 */
export const SERIAL_LOG_FIND_BY_DEVICE_SQL =
  'SELECT id, status, history_json FROM serial_log WHERE lower(trim(device_serial)) = lower(trim($1))';

/**
 * PON owner probe: does a DIFFERENT device serial already hold this PON?
 * `serial_log` has no PON unique index (only CDR does), so the purchase path is
 * what keeps a duplicate PON out of the register — it would otherwise fail
 * later, on the first customer assignment.
 */
export const SERIAL_LOG_PON_OWNER_SQL = `SELECT device_serial AS "deviceSerial" FROM serial_log
  WHERE lower(trim(COALESCE(pon_serial, ''))) = lower(trim($1))
    AND trim(COALESCE(pon_serial, '')) <> ''
    AND lower(trim(device_serial)) <> lower(trim($2)) LIMIT 1`;

/** MAC owner probe — the MAC twin of SERIAL_LOG_PON_OWNER_SQL. */
export const SERIAL_LOG_MAC_OWNER_SQL = `SELECT device_serial AS "deviceSerial" FROM serial_log
  WHERE lower(trim(COALESCE(mac_address, ''))) = lower(trim($1))
    AND trim(COALESCE(mac_address, '')) <> ''
    AND lower(trim(device_serial)) <> lower(trim($2)) LIMIT 1`;

/**
 * Deletes the register rows a purchase bill received, keyed on the bill's OWN
 * serials — never on `source_type`/`source_id`, which every later lifecycle op
 * rewrites (a sale stamps SALES_INVOICE + its invoice number, a deploy stamps
 * FIXED_ASSET). Only IN_STOCK rows are removed: a unit that has since moved on
 * keeps its row (its history is real) and the guard below blocks the deletion.
 */
export const SERIAL_LOG_DELETE_BY_INVOICE_SERIALS_SQL = `DELETE FROM serial_log
  WHERE status = 'IN_STOCK'
    AND EXISTS (SELECT 1 FROM unnest($1::text[]) AS inv(serial)
                WHERE lower(trim(inv.serial)) = lower(trim(serial_log.device_serial)))`;

/** Units of this bill that are no longer IN_STOCK (the deletion guard). */
export const SERIAL_LOG_MOVED_BY_INVOICE_SERIALS_SQL = `SELECT device_serial AS "deviceSerial" FROM serial_log
  WHERE status <> 'IN_STOCK'
    AND EXISTS (SELECT 1 FROM unnest($1::text[]) AS inv(serial)
                WHERE lower(trim(inv.serial)) = lower(trim(serial_log.device_serial)))
  LIMIT 1`;

/**
 * Shared serial gate — one resolve path for every serial-touching endpoint
 * (Slice 2 of the serial-register plan). Every consumer that draws a physical
 * unit out of branch stock (sale, deploy, damage, pullout, consumable issue,
 * product stock-out) resolves its serials through this pair instead of
 * consulting its own copy of the register.
 *
 * Locks the register rows an operation is about to consume. The partial unique
 * index on lower(trim(device_serial)) makes the key single-valued, so FOR UPDATE
 * pins each unit against a concurrent consumer of the same serial; `key` is the
 * normalized match key so the caller can line rows up with its parsed entries.
 */
export const SERIAL_GATE_LOCK_SQL = `SELECT lower(trim(device_serial)) AS key,
 device_serial AS "deviceSerial", pon_serial AS "ponSerial", mac_address AS "macAddress",
 product_id AS "productId", branch_id AS "branchId", status
 FROM serial_log
 WHERE lower(trim(device_serial)) = ANY($1::text[])
 FOR UPDATE`;

/**
 * Identity fields of one register row, used to hydrate an exchange: the
 * replacement's PON/MAC come from the register when the caller left them
 * blank (one-field UX), so the customer row never carries halves of an
 * identity the register already knows.
 */
export const SERIAL_LOG_IDENTITY_BY_SERIAL_SQL = `SELECT pon_serial AS "ponSerial", mac_address AS "macAddress"
 FROM serial_log
 WHERE lower(trim(device_serial)) = lower(trim($1))
 LIMIT 1`;

/**
 * The states a serial-touching operation may draw a unit from. A unit that has
 * already moved on (sold, assigned, damaged, in transit) is never consumable
 * twice, and the refusal names the state it actually holds.
 */
export const SERIAL_GATE_CONSUMABLE_STATUSES = ['IN_STOCK'] as const;

export const SERIAL_LOG_UPDATE_SQL = `UPDATE serial_log SET pon_serial = COALESCE($1, pon_serial), mac_address = COALESCE($2, mac_address),
  product_id = COALESCE($3, product_id), product_name = COALESCE($4, product_name),
  branch_id = COALESCE($5, branch_id),          customer_id = COALESCE($6, customer_id), customer_name = COALESCE($7, customer_name),
  status = $8, source_type = $9, source_id = COALESCE($10, source_id),
  history_json = $11, updated_at = $12 WHERE id = $13`;

export function serialLogUpdateParams(rec: {
  ponSerial: string | null;
  macAddress: string | null;
  productId: string | null;
  productName: string | null;
  branchId: string | null;
  customerId: string | null;
  customerName: string | null;
  status: string;
  sourceType: string;
  sourceId: string | null;
  historyJson: string;
  updatedAt: string;
  id: string;
}): unknown[] {
  return [
    rec.ponSerial,
    rec.macAddress,
    rec.productId,
    rec.productName,
    rec.branchId,
    rec.customerId,
    rec.customerName,
    rec.status,
    rec.sourceType,
    rec.sourceId,
    rec.historyJson,
    rec.updatedAt,
    rec.id,
  ];
}

/**
 * Register insert. `ON CONFLICT DO NOTHING` makes a concurrent second receipt
 * of the same serial a no-op instead of a raw duplicate-key 500; the caller
 * treats a 0-row insert as "already registered" and refuses the invoice.
 */
/**
 * SCALE-3: `serial_log` is partitioned by `created_at`; the month child must
 * exist before the row lands, or the row falls into `serial_log_default` and can
 * never be pruned. The date is taken in UTC because the partition bounds are,
 * so a late-evening local timestamp cannot provision the wrong month.
 */
export const ENSURE_SERIAL_LOG_PARTITION_SQL =
  "SELECT ensure_serial_log_month_partition(((($1)::timestamptz) AT TIME ZONE 'UTC')::date)";

export const SERIAL_LOG_INSERT_SQL = `INSERT INTO serial_log (id, device_serial, pon_serial, mac_address, product_id, product_name, branch_id, customer_id, customer_name, status, source_type, source_id, history_json, created_at, updated_at, is_demo)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE) ON CONFLICT DO NOTHING`;

export function serialLogInsertParams(rec: {
  id: string;
  deviceSerial: string;
  ponSerial: string | null;
  macAddress: string | null;
  productId: string | null;
  productName: string | null;
  branchId: string | null;
  customerId: string | null;
  customerName: string | null;
  status: string;
  sourceType: string;
  sourceId: string | null;
  historyJson: string;
  timestamp: string;
}): unknown[] {
  return [
    rec.id,
    rec.deviceSerial,
    rec.ponSerial,
    rec.macAddress,
    rec.productId,
    rec.productName,
    rec.branchId,
    rec.customerId,
    rec.customerName,
    rec.status,
    rec.sourceType,
    rec.sourceId,
    rec.historyJson,
    rec.timestamp,
    rec.timestamp,
  ];
}
