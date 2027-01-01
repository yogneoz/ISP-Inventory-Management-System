/**
 * ACC-4 inventory-to-finance reconciliation SQL.
 *
 * The register is the authoritative quantity and moving-average valuation; the
 * GL inventory account is the authoritative posted value. The report compares
 * them by branch and product, then compares the period's COGS and stock-expense
 * journals with the transaction rows that describe the same movements.
 */

export const INVENTORY_VALUATION_ROWS_SQL = `SELECT s.branch_id AS "branchId",
  b.code AS "branchCode",
  b.name AS "branchName",
  s.product_id AS "productId",
  COALESCE(p.sku, '') AS sku,
  COALESCE(p.name, s.product_id) AS "productName",
  s.quantity_on_hand::float8 AS quantity,
  s.average_cost::float8 AS "averageCost",
  ROUND(s.quantity_on_hand * s.average_cost, 2)::float8 AS value
FROM inventory_stock s
JOIN branches b ON b.id = s.branch_id
LEFT JOIN products p ON p.id = s.product_id
WHERE ($1::varchar IS NULL OR s.branch_id = $1)
ORDER BY b.code ASC, p.sku ASC NULLS LAST, s.product_id ASC`;

/** The INVENTORY control balance through the as-of date, by branch. */
export const INVENTORY_CONTROL_SQL = `SELECT jl.branch_id AS "branchId",
  COALESCE(SUM(jl.debit - jl.credit), 0)::float8 AS balance
FROM gl_journal_lines jl
JOIN gl_journals j ON j.id = jl.journal_id
WHERE jl.account_id = $1
  AND j.status = 'POSTED'
  AND j.journal_date_ad <= $3::date
  AND ($2::varchar IS NULL OR jl.branch_id = $2)
GROUP BY jl.branch_id
ORDER BY jl.branch_id ASC`;

/** COGS posted in the period, by branch. */
export const INVENTORY_COGS_GL_SQL = `SELECT jl.branch_id AS "branchId",
  COALESCE(SUM(jl.debit - jl.credit), 0)::float8 AS amount
FROM gl_journal_lines jl
JOIN gl_journals j ON j.id = jl.journal_id
WHERE jl.account_id = $1
  AND j.status = 'POSTED'
  AND j.journal_date_ad >= $3::date
  AND j.journal_date_ad <= $4::date
  AND ($2::varchar IS NULL OR jl.branch_id = $2)
GROUP BY jl.branch_id
ORDER BY jl.branch_id ASC`;

/**
 * Sale and return movement rows carry the exact issue cost the COGS journal
 * used. The signed cost is `-quantity_changed * unit_cost`: a sale has a
 * negative quantity and adds COGS, a restock has a positive quantity and
 * reverses it, and the cancellation rows use the same sign convention.
 */
export const INVENTORY_COGS_SOURCE_SQL = `SELECT tl.branch_id AS "branchId",
  COALESCE(SUM(-tl.quantity_changed * tl.unit_cost), 0)::float8 AS amount
FROM transaction_logs tl
WHERE tl.change_type IN (
  'SALES_INVOICE', 'SALES_RETURN', 'SALES_INVOICE_CANCELLED', 'SALES_RETURN_CANCELLED',
  'SALE', 'RETURN'
)
  AND tl.timestamp_ad::date >= $2::date
  AND tl.timestamp_ad::date <= $3::date
  AND ($1::varchar IS NULL OR tl.branch_id = $1)
GROUP BY tl.branch_id
ORDER BY tl.branch_id ASC`;

/** Stock-expense posted in the period, by branch. */
export const INVENTORY_STOCK_EXPENSE_GL_SQL = `SELECT jl.branch_id AS "branchId",
  COALESCE(SUM(jl.debit - jl.credit), 0)::float8 AS amount
FROM gl_journal_lines jl
JOIN gl_journals j ON j.id = jl.journal_id
WHERE jl.account_id = $1
  AND j.status = 'POSTED'
  AND j.journal_date_ad >= $3::date
  AND j.journal_date_ad <= $4::date
  AND ($2::varchar IS NULL OR jl.branch_id = $2)
GROUP BY jl.branch_id
ORDER BY jl.branch_id ASC`;

/** Stock-expense movements with the signed value convention: a positive quantity credits stock expense.
 *
 * DISPOSAL is not here: a damaged unit already left inventory value when it
 * was damaged. PULLOUT and STOCK_OUT rows join the stock-expense source only
 * when they are linked to a stock operation (or are a legacy pullout receipt
 * matched to a received PULLOUT operation) — CPE, warranty and asset STOCK_OUT
 * rows have their own posting documents.
 */
export const INVENTORY_STOCK_EXPENSE_SOURCE_SQL = `SELECT tl.branch_id AS "branchId",
  COALESCE(SUM(-tl.quantity_changed * tl.unit_cost), 0)::float8 AS amount
FROM transaction_logs tl
WHERE (
  tl.change_type IN (
    'STOCK_ADJUSTMENT', 'MANUAL_ADJUSTMENT', 'DAMAGE', 'DAMAGE_REVERSED',
    'PHYSICAL_AUDIT_EXCESS', 'PHYSICAL_AUDIT_SHORTAGE',
    'CONSUMABLE_ISSUE', 'CUSTODY_ISSUE', 'CUSTODY_RETURN'
  )
  OR (
    tl.change_type IN ('PULLOUT', 'STOCK_OUT')
    AND EXISTS (
      SELECT 1 FROM stock_operations so
       WHERE so.id = tl.reference_doc_id OR so.reference_number = tl.reference_doc_id
    )
  )
  OR (
    tl.change_type = 'TRANSFER_IN'
    AND tl.reference_doc_id IS NULL
    AND tl.id = 'txn-undefined-recv-' || tl.product_id
    AND EXISTS (
      SELECT 1 FROM stock_operations so
       WHERE so.type = 'PULLOUT'
         AND so.status = 'RECEIVED'
         AND so.destination_warehouse_id = tl.branch_id
         AND so.date_ad <= tl.timestamp_ad::date
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(so.items) = 'array' THEN so.items ELSE '[]'::jsonb END
           ) it
            WHERE it->>'productId' = tl.product_id
              AND ABS(COALESCE((it->>'quantity')::numeric, 0)) = ABS(tl.quantity_changed)
         )
    )
  )
)
  AND tl.timestamp_ad::date >= $2::date
  AND tl.timestamp_ad::date <= $3::date
  AND ($1::varchar IS NULL OR tl.branch_id = $1)
GROUP BY tl.branch_id
ORDER BY tl.branch_id ASC`;

/** Related movement rows for the operator detail view (bounded). */
export const INVENTORY_RECONCILIATION_MOVEMENTS_SQL = `SELECT tl.id,
  tl.transaction_number AS "transactionNumber",
  tl.product_id AS "productId",
  COALESCE(p.sku, tl.product_sku, '') AS sku,
  COALESCE(tl.product_name, p.name, tl.product_id, '') AS "productName",
  tl.branch_id AS "branchId",
  tl.change_type AS "changeType",
  tl.quantity_before::float8 AS "quantityBefore",
  tl.quantity_changed::float8 AS "quantityChanged",
  tl.quantity_after::float8 AS "quantityAfter",
  tl.unit_cost::float8 AS "unitCost",
  ROUND(-tl.quantity_changed * COALESCE(tl.unit_cost, 0), 2)::float8 AS value,
  tl.reference_doc_id AS "referenceDocId",
  tl.timestamp_ad AS "timestampAD",
  tl.timestamp_bs AS "timestampBS",
  tl.recorded_at AS "recordedAt"
FROM transaction_logs tl
LEFT JOIN products p ON p.id = tl.product_id
WHERE tl.timestamp_ad::date >= $2::date
  AND tl.timestamp_ad::date <= $3::date
  AND ($1::varchar IS NULL OR tl.branch_id = $1)
ORDER BY tl.recorded_at DESC, tl.timestamp_ad DESC, tl.id DESC
LIMIT 500`;

/** Related GL journal lines: inventory through as-of, COGS/stock-expense in period. */
export const INVENTORY_RECONCILIATION_JOURNAL_LINES_SQL = `SELECT jl.id,
  jl.journal_id AS "journalId",
  j.journal_no AS "journalNo",
  j.journal_date_ad AS "journalDateAD",
  jl.branch_id AS "branchId",
  jl.account_id AS "accountId",
  a.code AS "accountCode",
  a.name AS "accountName",
  jl.debit::float8 AS debit,
  jl.credit::float8 AS credit,
  jl.memo,
  j.source_type AS "sourceType",
  j.source_id AS "sourceId",
  j.status,
  j.posted_at AS "postedAt"
FROM gl_journal_lines jl
JOIN gl_journals j ON j.id = jl.journal_id AND j.journal_date_ad = jl.journal_date_ad
JOIN gl_accounts a ON a.id = jl.account_id
WHERE j.status = 'POSTED'
  AND ($1::varchar IS NULL OR jl.branch_id = $1)
  AND (
    (jl.account_id = $2 AND j.journal_date_ad <= $5::date)
    OR (jl.account_id IN ($3, $4) AND j.journal_date_ad >= $6::date AND j.journal_date_ad <= $7::date)
  )
ORDER BY j.journal_date_ad DESC, j.posted_at DESC, jl.line_no ASC
LIMIT 500`;

/** Movement rows that break the basic ledger invariants. */
export const INVENTORY_INTEGRITY_MOVEMENTS_SQL = `SELECT tl.id,
  tl.transaction_number AS "transactionNumber",
  tl.product_id AS "productId",
  tl.branch_id AS "branchId",
  tl.change_type AS "changeType",
  tl.quantity_before::float8 AS "quantityBefore",
  tl.quantity_changed::float8 AS "quantityChanged",
  tl.quantity_after::float8 AS "quantityAfter",
  tl.unit_cost::float8 AS "unitCost",
  tl.reference_doc_id AS "referenceDocId",
  tl.timestamp_ad AS "timestampAD",
  tl.timestamp_bs AS "timestampBS",
  tl.recorded_at AS "recordedAt"
FROM transaction_logs tl
WHERE ($1::varchar IS NULL OR tl.branch_id = $1)
  AND (
    tl.quantity_before + tl.quantity_changed <> tl.quantity_after
    OR tl.quantity_before < 0
    OR tl.quantity_after < 0
    OR tl.unit_cost IS NULL
    OR tl.unit_cost <= 0
  )
ORDER BY tl.recorded_at DESC, tl.id DESC
LIMIT 200`;

/** Stock-operation/receipt movement costs that differ from the stored item cost. */
export const INVENTORY_INTEGRITY_COST_MISMATCH_SQL = `SELECT tl.id,
  tl.transaction_number AS "transactionNumber",
  tl.product_id AS "productId",
  tl.branch_id AS "branchId",
  tl.change_type AS "changeType",
  tl.unit_cost::float8 AS "actualCost",
  matched.cost::float8 AS "expectedCost",
  tl.reference_doc_id AS "referenceDocId",
  so.id AS "documentId",
  so.reference_number AS "referenceNumber"
FROM transaction_logs tl
JOIN stock_operations so ON (so.id = tl.reference_doc_id OR so.reference_number = tl.reference_doc_id)
CROSS JOIN LATERAL (
  SELECT MAX(COALESCE(NULLIF(it->>'unitCost', '')::numeric, NULLIF(it->>'costPerUnit', '')::numeric)) AS cost
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(so.items) = 'array' THEN so.items ELSE '[]'::jsonb END
  ) it
  WHERE COALESCE(NULLIF(it->>'productId', ''), so.product_id) = tl.product_id
) matched
WHERE matched.cost IS NOT NULL
  AND tl.change_type IN (
    'PULLOUT', 'DAMAGE', 'DAMAGE_REVERSED', 'STOCK_OUT',
    'MANUAL_ADJUSTMENT', 'CONSUMABLE_ISSUE'
  )
  AND ($1::varchar IS NULL OR tl.branch_id = $1)
  AND ABS(COALESCE(tl.unit_cost, 0) - matched.cost) > 0.005
ORDER BY tl.recorded_at DESC, tl.id DESC
LIMIT 200`;

/** Per stock-operation/receipt document: movement value vs GL inventory delta. */
export const INVENTORY_INTEGRITY_DOCUMENT_JOURNALS_SQL = `SELECT so.id AS "documentId",
  so.reference_number AS "referenceNumber",
  so.type AS "documentType",
  so.status,
  so.branch_id AS "branchId",
  COALESCE(mv.value, 0)::float8 AS "movementValue",
  COALESCE(mv.rows, 0)::int AS "movementRows",
  COALESCE(gl.value, 0)::float8 AS "journalValue",
  COALESCE(gl.journals, 0)::int AS "journalCount"
FROM stock_operations so
LEFT JOIN LATERAL (
  SELECT SUM(tl.quantity_changed * COALESCE(tl.unit_cost, 0)) AS value,
         COUNT(*) AS rows
  FROM transaction_logs tl
  WHERE (
      tl.reference_doc_id = so.id
      OR tl.reference_doc_id = so.reference_number
      OR (
        so.type = 'PULLOUT' AND so.status = 'RECEIVED'
        AND tl.change_type = 'TRANSFER_IN'
        AND tl.reference_doc_id IS NULL
        AND tl.branch_id = so.destination_warehouse_id
        AND tl.id = 'txn-undefined-recv-' || tl.product_id
        AND tl.timestamp_ad::date >= so.date_ad
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(so.items) = 'array' THEN so.items ELSE '[]'::jsonb END
          ) it
           WHERE it->>'productId' = tl.product_id
             AND ABS(COALESCE((it->>'quantity')::numeric, 0)) = ABS(tl.quantity_changed)
        )
      )
    )
    AND tl.change_type <> 'DISPOSAL'
    AND tl.change_type IN (
      'PULLOUT', 'DAMAGE', 'DAMAGE_REVERSED', 'STOCK_OUT',
      'MANUAL_ADJUSTMENT', 'CONSUMABLE_ISSUE', 'TRANSFER_IN'
    )
) mv ON TRUE
LEFT JOIN LATERAL (
  SELECT SUM(jl.debit - jl.credit) AS value,
         COUNT(DISTINCT j.id) AS journals
  FROM gl_journals j
  JOIN gl_journal_lines jl ON jl.journal_id = j.id AND jl.journal_date_ad = j.journal_date_ad
  WHERE j.source_id = so.id
    AND j.source_type IN ('STOCK_OPERATION', 'STOCK_OPERATION_REVERSAL', 'STOCK_OPERATION_RECEIPT')
    AND j.status = 'POSTED'
    AND jl.account_id = $2
) gl ON TRUE
WHERE ($1::varchar IS NULL OR so.branch_id = $1)
  AND (
    ABS(COALESCE(mv.value, 0) - COALESCE(gl.value, 0)) >= 0.005
    OR (COALESCE(mv.value, 0) <> 0 AND COALESCE(gl.journals, 0) = 0)
  )
ORDER BY so.id
LIMIT 200`;

export const INVENTORY_BRANCHES_SQL = `SELECT id AS "branchId", code AS "branchCode", name AS "branchName"
FROM branches
WHERE ($1::varchar IS NULL OR id = $1)
ORDER BY code ASC`;
