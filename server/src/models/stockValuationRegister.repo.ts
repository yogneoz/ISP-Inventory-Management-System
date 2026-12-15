/**
 * Stock Valuation — the register's period read.
 *
 * The screen used to value the CURRENT stock array and then filter rows by the
 * latest movement date, so a BS period moved only the filter and never the
 * figures. Here the resolved window owns the arithmetic
 * (docs/dual-date-reporting-plan.md §8):
 *
 *   closing = authoritative stock on hand
 *             - every movement after the window's last day
 *   opening = authoritative stock on hand
 *             - every movement from the window's first day onward
 *
 * `inventory_stock` is the stock the ledger reconciles to, so a product whose
 * history predates `transaction_logs` still values correctly. Damaged stock is
 * the same rule over `damaged_qty` and the DAMAGE/DISPOSAL movements.
 *
 * Only pairs that hold stock at the window end or moved inside it are listed,
 * which is what makes the list a period report instead of a full stock dump.
 */

export interface ValuationScope {
  /** Non-global roles: explicit branch IN-list (already auth-resolved). */
  branchScope?: string[];
  /** Global roles: single optional branch equality filter. */
  branchId?: unknown;
}

function scopeSql(scope: ValuationScope, params: unknown[], column = 'branch_id'): string {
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

/** One valuation row per product/branch pair for the resolved window. */
export function buildValuationQuery(
  scope: ValuationScope,
  fromAD: string,
  toAD: string,
  cap: number
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];

  // inventory_stock: the authoritative baseline (scoped, first $n push).
  const stockScope = scopeSql(scope, params);
  // transaction_logs: three scoped aggregates over the same column.
  const afterEndScope = scopeSql(scope, params);
  const afterOpenScope = scopeSql(scope, params);
  const insideScope = scopeSql(scope, params);

  const sql = `WITH stock_base AS (
    SELECT product_id, branch_id,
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
  ), after_open AS (
    SELECT product_id, branch_id,
           COALESCE(SUM(quantity_changed), 0)::int AS delta
      FROM transaction_logs
     WHERE timestamp_ad >= ($1::date + INTERVAL '1 day')${afterOpenScope}
     GROUP BY product_id, branch_id
  ), inside_window AS (
    SELECT product_id, branch_id,
           COALESCE(SUM(CASE WHEN change_type NOT IN ('DAMAGE', 'DISPOSAL') AND quantity_changed > 0 THEN quantity_changed END), 0)::int AS received,
           COALESCE(SUM(CASE WHEN change_type NOT IN ('DAMAGE', 'DISPOSAL') AND quantity_changed < 0 THEN -quantity_changed END), 0)::int AS delivered,
           COALESCE(SUM(CASE WHEN change_type IN ('DAMAGE', 'DISPOSAL') THEN ABS(quantity_changed) END), 0)::int AS damaged,
           COUNT(*)::int AS movements
      FROM transaction_logs
     WHERE timestamp_ad >= $1::date
       AND timestamp_ad < ($2::date + INTERVAL '1 day')${insideScope}
     GROUP BY product_id, branch_id
  ), pairs AS (
    SELECT COALESCE(s.product_id, e.product_id, o.product_id, i.product_id) AS product_id,
           COALESCE(s.branch_id, e.branch_id, o.branch_id, i.branch_id) AS branch_id,
           (COALESCE(s.on_hand, 0) - COALESCE(e.delta, 0))::int AS closing_qty,
           (COALESCE(s.on_hand, 0) - COALESCE(o.delta, 0))::int AS opening_qty,
           (COALESCE(s.damaged, 0) - COALESCE(e.damaged_delta, 0))::int AS closing_damaged_qty,
           COALESCE(i.received, 0)::int AS received_qty,
           COALESCE(i.delivered, 0)::int AS delivered_qty,
           COALESCE(i.damaged, 0)::int AS damaged_qty,
           COALESCE(i.movements, 0)::int AS movements,
           (s.product_id IS NOT NULL) AS has_stock_row
      FROM stock_base s
      FULL OUTER JOIN after_end e ON e.product_id = s.product_id AND e.branch_id = s.branch_id
      FULL OUTER JOIN after_open o ON o.product_id = COALESCE(s.product_id, e.product_id)
                                 AND o.branch_id = COALESCE(s.branch_id, e.branch_id)
      FULL OUTER JOIN inside_window i ON i.product_id = COALESCE(s.product_id, e.product_id, o.product_id)
                                    AND i.branch_id = COALESCE(s.branch_id, e.branch_id, o.branch_id)
  )
  SELECT product_id AS "productId", branch_id AS "branchId",
         opening_qty AS "openingQty", received_qty AS "receivedQty",
         delivered_qty AS "deliveredQty", damaged_qty AS "damagedQty",
         closing_qty AS "closingQty", closing_damaged_qty AS "closingDamagedQty"
    FROM pairs
   WHERE (has_stock_row AND (closing_qty <> 0 OR closing_damaged_qty <> 0))
      OR movements > 0
   ORDER BY 1, 2
   LIMIT ${Math.max(1, Math.floor(cap))}`;
  return { sql, params };
}
