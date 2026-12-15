/**
 * Damaged Stock — the register's period read.
 *
 * The screen used to count `damage_records` in the browser and narrow them with
 * an open-ended "damage date" filter, so a BS month or quarter never moved the
 * figures the server holds. Here the resolved window owns the arithmetic
 * (docs/dual-date-reporting-plan.md §8), and it follows the same two rules the
 * stock valuation and the movement ledger settled:
 *
 *   usable at the window end   = authoritative stock on hand
 *                                - every movement after the window's last day
 *   damaged at the window end  = authoritative damaged quantity
 *                                - every DAMAGE/DISPOSAL movement after it
 *
 * `inventory_stock` is the stock the ledger reconciles to, so a pair whose
 * history predates `transaction_logs` still reports correctly. The window's own
 * damage activity is read from `damage_records` by `damage_date_ad`: units
 * IDENTIFIED or UNDER_REVIEW inside the window, and units DISPOSED or WRITTEN
 * OFF inside it.
 *
 * A pair is listed when it holds stock at the window end, or when a damage
 * record falls inside the window — which is what makes the list a period report
 * while still letting the screen show a zero-damage SKU on request.
 */

export interface DamagedStockScope {
  /** Non-global roles: explicit branch IN-list (already auth-resolved). */
  branchScope?: string[];
  /** Global roles: single optional branch equality filter. */
  branchId?: unknown;
}

function scopeSql(scope: DamagedStockScope, params: unknown[], column = 'branch_id'): string {
  if (Array.isArray(scope.branchScope)) {
    if (scope.branchScope.length === 0) return ' AND FALSE';
    params.push(scope.branchScope);
    return ` AND ${column} = ANY($${params.length})`;
  }
  if (scope.branchId && scope.branchId !== 'ALL') {
    params.push(scope.branchId);
    return ` AND ${column} = $${params.length}`;
  }
  return '';
}

/** One damaged-stock row per product/branch pair for the resolved window. */
export function buildDamagedStockQuery(
  scope: DamagedStockScope,
  fromAD: string,
  toAD: string,
  cap: number
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];

  // inventory_stock: the authoritative baseline (scoped, first $n push).
  const stockScope = scopeSql(scope, params);
  // transaction_logs: the movements after the window's last day.
  const afterEndScope = scopeSql(scope, params);
  // damage_records: the window's own damage activity.
  const insideScope = scopeSql(scope, params);

  const sql = `WITH stock_base AS (
    SELECT product_id, branch_id,
           MIN(id) AS stock_id,
           COALESCE(SUM(quantity_on_hand), 0)::int AS on_hand,
           COALESCE(SUM(damaged_qty), 0)::int AS damaged
      FROM inventory_stock
     WHERE TRUE${stockScope}
     GROUP BY product_id, branch_id
  ), after_end AS (
    SELECT product_id, branch_id,
           COALESCE(SUM(quantity_changed), 0)::int AS delta,
           COALESCE(SUM(CASE WHEN change_type IN ('DAMAGE', 'DISPOSAL') THEN ABS(quantity_changed) END), 0)::int AS damaged_delta
      FROM transaction_logs
     WHERE timestamp_ad >= ($2::date + INTERVAL '1 day')${afterEndScope}
     GROUP BY product_id, branch_id
  ), inside_window AS (
    SELECT product_id, branch_id,
           COALESCE(SUM(CASE WHEN status IN ('IDENTIFIED', 'UNDER_REVIEW') THEN quantity_damaged END), 0)::int AS identified,
           COALESCE(SUM(CASE WHEN status IN ('DISPOSED', 'WRITTEN_OFF') THEN quantity_damaged END), 0)::int AS disposed,
           COALESCE(SUM(CASE WHEN status IN ('IDENTIFIED', 'UNDER_REVIEW') THEN 1 END), 0)::int AS open_records,
           COALESCE(SUM(quantity_damaged), 0)::int AS recorded
      FROM damage_records
     WHERE damage_date_ad >= $1::date
       AND damage_date_ad <= $2::date${insideScope}
     GROUP BY product_id, branch_id
  ), pairs AS (
    SELECT COALESCE(s.product_id, e.product_id, w.product_id) AS product_id,
           COALESCE(s.branch_id, e.branch_id, w.branch_id) AS branch_id,
           (COALESCE(s.on_hand, 0) - COALESCE(e.delta, 0))::int AS usable_qty,
           (COALESCE(s.damaged, 0) - COALESCE(e.damaged_delta, 0))::int AS damaged_on_hand_qty,
           COALESCE(w.identified, 0)::int AS identified_qty,
           COALESCE(w.disposed, 0)::int AS disposed_qty,
           COALESCE(w.open_records, 0)::int AS open_records,
           COALESCE(w.recorded, 0)::int AS recorded_qty,
           s.stock_id,
           (s.product_id IS NOT NULL) AS has_stock_row
      FROM stock_base s
      FULL OUTER JOIN after_end e ON e.product_id = s.product_id AND e.branch_id = s.branch_id
      FULL OUTER JOIN inside_window w ON w.product_id = COALESCE(s.product_id, e.product_id)
                                    AND w.branch_id = COALESCE(s.branch_id, e.branch_id)
  )
  SELECT product_id AS "productId", branch_id AS "branchId", stock_id AS "stockId",
         usable_qty AS "usableQty", damaged_on_hand_qty AS "damagedOnHandQty",
         identified_qty AS "identifiedQty", disposed_qty AS "disposedQty",
         open_records AS "openRecords", recorded_qty AS "recordedQty"
    FROM pairs
   WHERE (has_stock_row AND (usable_qty <> 0 OR damaged_on_hand_qty <> 0))
      OR recorded_qty > 0
   ORDER BY 1, 2
   LIMIT ${Math.max(1, Math.floor(cap))}`;
  return { sql, params };
}
