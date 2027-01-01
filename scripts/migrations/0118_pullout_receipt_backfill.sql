-- 0118 - backfill legacy received-pullout receipt rows.
--
-- Before PR #121 a pullout receipt row was written as change_type TRANSFER_IN
-- with reference_doc_id NULL and id 'txn-undefined-recv-<productId>'. The
-- reconciliation source now counts PULLOUT receipt rows, so convert only rows
-- that safely match a RECEIVED PULLOUT stock operation at the destination
-- branch: same product, same quantity, and either the operation id or the
-- legacy id/date pattern. A pullout can be received on a later date than its
-- dispatch date, so the legacy row's timestamp only needs to be on or after
-- the operation date. Prefer an exact-date match, then the newest matching
-- operation dispatched on or before the receipt. Never touch a shipment
-- TRANSFER_IN.
WITH legacy AS (
  SELECT tl.id,
         tl.timestamp_ad,
         tl.product_id,
         tl.branch_id,
         tl.quantity_changed,
         tl.unit_cost,
         tl.reference_doc_id
    FROM transaction_logs tl
   WHERE tl.change_type = 'TRANSFER_IN'
     AND tl.quantity_changed > 0
     AND (
       tl.reference_doc_id IS NULL
       OR EXISTS (
         SELECT 1 FROM stock_operations so
          WHERE so.id = tl.reference_doc_id
            AND so.type = 'PULLOUT'
            AND so.status = 'RECEIVED'
       )
     )
),
matched AS (
  SELECT legacy.id,
         legacy.timestamp_ad,
         pick.op_id,
         pick.dispatch_cost
    FROM legacy
    JOIN LATERAL (
      SELECT so.id AS op_id,
             COALESCE(
               MAX(CASE WHEN it->>'productId' = legacy.product_id
                             AND NULLIF(it->>'unitCost', '')::numeric > 0
                        THEN NULLIF(it->>'unitCost', '')::numeric END),
               MAX(CASE WHEN it->>'productId' = legacy.product_id
                             AND NULLIF(it->>'costPerUnit', '')::numeric > 0
                        THEN NULLIF(it->>'costPerUnit', '')::numeric END),
               NULLIF(legacy.unit_cost, 0),
               0
             ) AS dispatch_cost
        FROM stock_operations so
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(so.items) = 'array' THEN so.items ELSE '[]'::jsonb END
        ) AS it
       WHERE so.type = 'PULLOUT'
         AND so.status = 'RECEIVED'
         AND so.destination_warehouse_id = legacy.branch_id
         AND it->>'productId' = legacy.product_id
         AND ABS(COALESCE((it->>'quantity')::numeric, 0)) = ABS(legacy.quantity_changed)
         AND (
           legacy.reference_doc_id = so.id
           OR (
             legacy.reference_doc_id IS NULL
             AND legacy.id = 'txn-undefined-recv-' || legacy.product_id
             AND so.date_ad <= legacy.timestamp_ad::date
           )
         )
       GROUP BY so.id, so.date_ad, so.updated_at, so.created_at
       ORDER BY
         CASE
           WHEN legacy.reference_doc_id = so.id THEN 0
           WHEN so.date_ad = legacy.timestamp_ad::date THEN 1
           ELSE 2
         END,
         so.date_ad DESC,
         so.updated_at DESC NULLS LAST,
         so.created_at DESC NULLS LAST,
         so.id DESC
       LIMIT 1
    ) pick ON TRUE
)
UPDATE transaction_logs tl
   SET change_type = 'PULLOUT',
       reference_doc_id = matched.op_id,
       unit_cost = matched.dispatch_cost
  FROM matched
 WHERE tl.id = matched.id
   AND tl.timestamp_ad = matched.timestamp_ad
   AND tl.change_type = 'TRANSFER_IN';

-- The stock read model caches value from transaction rows; rebuild it once
-- after the backfill so the corrected receipt costs are reflected there too.
SELECT rebuild_branch_stock_balances();
