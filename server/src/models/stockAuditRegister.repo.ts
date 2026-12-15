/**
 * Physical Stock Audit — the register's period read.
 *
 * The consolidated audit matrix used to read the live `inventory_stock` array
 * and the bootstrap approval list, so its date range only narrowed the pending
 * requests above the table. Here the resolved window owns the figures
 * (docs/dual-date-reporting-plan.md §8), on the same two rules the valuation,
 * the movement ledger and the damaged-stock matrix settled:
 *
 *   book at the window end = authoritative stock on hand
 *                            - every movement after the window's last day
 *   counted                = the latest `STOCK_AUDIT_RECONCILIATION` submission
 *                            whose request date falls inside the window, for
 *                            the pairs that submission named; otherwise the
 *                            book quantity (an uncounted pair matches its book)
 *
 * Only `PENDING` and `APPROVED` submissions count: a rejected or cancelled one
 * never moved stock. A pair is listed when it holds stock at the window end or
 * an audit inside the window named it.
 *
 * One row per product/branch pair, plus the window's own audit submissions so
 * the screen can list what was filed inside it without a client-side date
 * filter.
 */

export interface StockAuditScope {
  /** Non-global roles: explicit branch IN-list (already auth-resolved). */
  branchScope?: string[];
  /** Global roles: single optional branch equality filter. */
  branchId?: unknown;
}

function scopeSql(scope: StockAuditScope, params: unknown[], column = 'branch_id'): string {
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

/** One audit-register row per product/branch pair for the resolved window. */
export function buildStockAuditQuery(
  scope: StockAuditScope,
  fromAD: string,
  toAD: string,
  cap: number
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];

  const stockScope = scopeSql(scope, params);
  const afterEndScope = scopeSql(scope, params);
  const itemScope = scopeSql(scope, params, 'ar.branch_id');
  const branchScope = scopeSql(scope, params, 'ar.branch_id');

  const sql = `WITH stock_base AS (
    SELECT product_id, branch_id,
           COALESCE(SUM(quantity_on_hand), 0)::int AS on_hand
      FROM inventory_stock
     WHERE TRUE${stockScope}
     GROUP BY product_id, branch_id
  ), after_end AS (
    SELECT product_id, branch_id,
           COALESCE(SUM(quantity_changed), 0)::int AS delta
      FROM transaction_logs
     WHERE timestamp_ad >= ($2::date + INTERVAL '1 day')${afterEndScope}
     GROUP BY product_id, branch_id
  ), book AS (
    SELECT COALESCE(s.product_id, e.product_id) AS product_id,
           COALESCE(s.branch_id, e.branch_id) AS branch_id,
           (COALESCE(s.on_hand, 0) - COALESCE(e.delta, 0))::int AS book_qty,
           (s.product_id IS NOT NULL) AS has_stock_row
      FROM stock_base s
      FULL OUTER JOIN after_end e ON e.product_id = s.product_id AND e.branch_id = s.branch_id
  ), audit_items AS (
    SELECT ar.branch_id,
           item->>'productId' AS product_id,
           COALESCE((item->>'countedQty')::numeric, 0) AS counted_qty,
           ar.requested_at_ad
      FROM approval_requests ar
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ar.audit_data->'varianceItems') = 'array'
             THEN ar.audit_data->'varianceItems' ELSE '[]'::jsonb END
      ) item
     WHERE ar.type = 'STOCK_AUDIT_RECONCILIATION'
       AND ar.status IN ('PENDING', 'APPROVED')
       AND ar.requested_at_ad >= $1::date
       AND ar.requested_at_ad < ($2::date + INTERVAL '1 day')${itemScope}
  ), latest_count AS (
    SELECT DISTINCT ON (branch_id, product_id) branch_id, product_id, counted_qty
      FROM audit_items
     ORDER BY branch_id, product_id, requested_at_ad DESC
  ), branch_audits AS (
    SELECT ar.branch_id,
           COUNT(*)::int AS request_count,
           MAX(ar.requested_at_ad) AS last_requested_at
      FROM approval_requests ar
     WHERE ar.type = 'STOCK_AUDIT_RECONCILIATION'
       AND ar.status IN ('PENDING', 'APPROVED')
       AND ar.requested_at_ad >= $1::date
       AND ar.requested_at_ad < ($2::date + INTERVAL '1 day')${branchScope}
     GROUP BY ar.branch_id
  ), pairs AS (
    SELECT COALESCE(b.product_id, l.product_id) AS product_id,
           COALESCE(b.branch_id, l.branch_id) AS branch_id,
           COALESCE(b.book_qty, 0)::int AS book_qty,
           COALESCE(l.counted_qty, COALESCE(b.book_qty, 0))::int AS counted_qty,
           (l.product_id IS NOT NULL) AS audited,
           COALESCE(ba.request_count, 0)::int AS request_count,
           ba.last_requested_at,
           COALESCE(b.has_stock_row, FALSE) AS has_stock_row
      FROM book b
      FULL OUTER JOIN latest_count l ON l.product_id = b.product_id AND l.branch_id = b.branch_id
      LEFT JOIN branch_audits ba ON ba.branch_id = COALESCE(b.branch_id, l.branch_id)
  )
  SELECT product_id AS "productId",
         branch_id AS "branchId",
         book_qty AS "bookQty",
         counted_qty AS "countedQty",
         (counted_qty - book_qty)::int AS "varianceQty",
         audited,
         request_count AS "requestCount",
         (last_requested_at AT TIME ZONE 'UTC')::date::text AS "lastRequestedAtAd"
    FROM pairs
   WHERE (has_stock_row AND book_qty <> 0)
      OR audited
   ORDER BY 1, 2
   LIMIT ${Math.max(1, Math.floor(cap))}`;
  return { sql, params };
}

/** The audit submissions filed inside the resolved window, newest first. */
export function buildStockAuditRequestsQuery(
  scope: StockAuditScope,
  fromAD: string,
  toAD: string,
  cap: number
): { sql: string; params: unknown[] } {
  const params: unknown[] = [fromAD, toAD];
  const branchScope = scopeSql(scope, params, 'ar.branch_id');
  const sql = `SELECT ar.id,
       ar.request_number AS "requestNumber",
       ar.branch_id AS "branchId",
       ar.branch_name AS "branchName",
       ar.status,
       ar.audit_data->>'auditRefNumber' AS "auditRefNumber",
       COALESCE((ar.audit_data->>'discrepancyCount')::numeric, 0)::int AS "discrepancyCount",
       (ar.requested_at_ad AT TIME ZONE 'UTC')::date::text AS "requestedAtAd"
    FROM approval_requests ar
   WHERE ar.type = 'STOCK_AUDIT_RECONCILIATION'
     AND ar.status IN ('PENDING', 'APPROVED')
     AND ar.requested_at_ad >= $1::date
     AND ar.requested_at_ad < ($2::date + INTERVAL '1 day')${branchScope}
   ORDER BY ar.requested_at_ad DESC, ar.id DESC
   LIMIT ${Math.max(1, Math.floor(cap))}`;
  return { sql, params };
}
