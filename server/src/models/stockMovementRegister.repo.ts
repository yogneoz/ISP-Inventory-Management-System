/**
 * Stock Movement Ledger — the register's period read.
 *
 * OPENING IS A SERVER FIGURE. The screen used to rebuild it from a capped
 * window of logs, so paging could move an opening balance. Here it is exact:
 *
 *   opening = authoritative stock on hand for the pair
 *             - every movement from the window's first day onward
 *
 * (`inventory_stock.quantity_on_hand` is the stock the ledger reconciles to, so
 * a product whose history predates `transaction_logs` still opens correctly.)
 * The window's own receipts, dispatches and damage are a second aggregate over
 * the same two days, so closing = opening + received - delivered - damaged can
 * never disagree with the rows.
 *
 * Branch scoping is resolved by the controller (an explicit allowed list or one
 * branch id) and passed in, so the SQL stays textural.
 */

export interface MovementScope {
  /** Non-global roles: explicit branch IN-list (already auth-resolved). */
  branchScope?: string[];
  /** Global roles: single optional branch equality filter. */
  branchId?: unknown;
}

/**
 * One movement row, as the register prints it.
 *
 * `productSku` is the CURRENT item code from the product master when the
 * product still exists, and the posting-time snapshot (`transaction_logs.product_sku`)
 * when it no longer does. A renamed SKU is editable and audited, so a register
 * must not show the old code beside the current master record.
 */
export const MOVEMENT_SELECT_PREFIX =
  'SELECT tl.id, tl.transaction_number AS "transactionNumber", tl.product_id AS "productId", COALESCE(p.sku, tl.product_sku) AS "productSku", tl.product_name AS "productName", tl.branch_id AS "branchId", tl.change_type AS "changeType", tl.quantity_before AS "quantityBefore", tl.quantity_changed AS "quantityChanged", tl.quantity_after AS "quantityAfter", tl.unit_cost AS "unitCost", tl.reference_doc_id AS "referenceDocId", tl.timestamp_ad AS "timestampAD", tl.timestamp_bs AS "timestampBS", tl.recorded_at AS "recordedAt" FROM transaction_logs tl LEFT JOIN products p ON p.id = tl.product_id';

function scopeSql(scope: MovementScope, params: unknown[], column = 'branch_id'): string {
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

/** Exact opening quantity per product/branch for the window starting `fromAD`. */
export function buildMovementOpeningQuery(scope: MovementScope, fromAD: string): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const stockScope = scopeSql(scope, params);
  params.push(fromAD);
  const fromParam = `$${params.length}`;
  const afterScope = scopeSql(scope, params);
  const sql = `WITH stock_scope AS (
    SELECT product_id, branch_id, COALESCE(SUM(quantity_on_hand), 0)::int AS on_hand
      FROM inventory_stock
     WHERE TRUE${stockScope}
     GROUP BY product_id, branch_id
  ), after_window AS (
    SELECT product_id, branch_id, COALESCE(SUM(quantity_changed), 0)::int AS delta
      FROM transaction_logs
     WHERE timestamp_ad >= (${fromParam}::date + INTERVAL '1 day')${afterScope}
     GROUP BY product_id, branch_id
  )
  SELECT COALESCE(s.product_id, a.product_id) AS "productId",
         COALESCE(s.branch_id, a.branch_id) AS "branchId",
         (COALESCE(s.on_hand, 0) - COALESCE(a.delta, 0))::int AS "openingQty"
    FROM stock_scope s
    FULL OUTER JOIN after_window a USING (product_id, branch_id)
   ORDER BY 1, 2`;
  return { sql, params };
}

/** The window's own receipts, dispatches and damage per product/branch. */
export function buildMovementWindowTotalsQuery(
  scope: MovementScope,
  fromAD: string,
  toAD: string
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];
  const branchSql = scopeSql(scope, params);
  const sql = `SELECT product_id AS "productId", branch_id AS "branchId",
         COALESCE(SUM(CASE WHEN change_type NOT IN ('DAMAGE', 'DISPOSAL') AND quantity_changed > 0 THEN quantity_changed END), 0)::int AS "receivedQty",
         COALESCE(SUM(CASE WHEN change_type NOT IN ('DAMAGE', 'DISPOSAL') AND quantity_changed < 0 THEN -quantity_changed END), 0)::int AS "deliveredQty",
         COALESCE(SUM(CASE WHEN change_type = 'DAMAGE' THEN ABS(quantity_changed) END), 0)::int AS "damagedQty"
    FROM transaction_logs
   WHERE timestamp_ad >= $1::date
     AND timestamp_ad < ($2::date + INTERVAL '1 day')${branchSql}
   GROUP BY product_id, branch_id
   ORDER BY 1, 2`;
  return { sql, params };
}

/** One keyset page of the window's movements, newest first. */
export function buildMovementKeysetQuery(
  scope: MovementScope,
  fromAD: string,
  toAD: string,
  cursor: [string, string, string] | undefined,
  limit: number
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];
  let where = ' WHERE tl.timestamp_ad >= $1::date AND tl.timestamp_ad < ($2::date + INTERVAL \'1 day\')';
  where += scopeSql(scope, params, 'tl.branch_id');
  if (cursor) {
    params.push(cursor[0], cursor[1], cursor[2]);
    where += ` AND (tl.recorded_at, tl.timestamp_ad, tl.id) < ($${params.length - 2}::timestamptz, $${params.length - 1}::timestamptz, $${params.length})`;
  }
  const sql = `${MOVEMENT_SELECT_PREFIX}${where} ORDER BY tl.recorded_at DESC, tl.timestamp_ad DESC, tl.id DESC LIMIT ${Math.max(1, Math.floor(limit)) + 1}`;
  return { sql, params };
}

/** Every filtered row in the window (CSV export), bounded by `cap`. */
export function buildMovementExportQuery(
  scope: MovementScope,
  fromAD: string,
  toAD: string,
  cap: number
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];
  let where = ' WHERE tl.timestamp_ad >= $1::date AND tl.timestamp_ad < ($2::date + INTERVAL \'1 day\')';
  where += scopeSql(scope, params, 'tl.branch_id');
  const sql = `${MOVEMENT_SELECT_PREFIX}${where} ORDER BY tl.recorded_at DESC, tl.timestamp_ad DESC, tl.id DESC LIMIT ${Math.max(1, Math.floor(cap))}`;
  return { sql, params };
}

/** Window row total, for the footer's "of N". */
export function buildMovementCountQuery(
  scope: MovementScope,
  fromAD: string,
  toAD: string
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];
  let where = ' WHERE timestamp_ad >= $1::date AND timestamp_ad < ($2::date + INTERVAL \'1 day\')';
  where += scopeSql(scope, params);
  return { sql: `SELECT COUNT(*)::int AS count FROM transaction_logs${where}`, params };
}
