-- 0110 - backfill cheque_instruments.party_id for instruments recorded before migration 0108.
--
-- 0108 added the nullable party_id column. Old rows keep NULL until the cheque
-- clears, where clearance falls back to the linked invoice or a unique party
-- name match. If the name is missing, changed or shared by two parties, the
-- control leg has no party and the clearance is refused.
--
-- Backfill is conservative and idempotent:
--   1. Use the linked source invoice party when the invoice is at the same branch.
--   2. Else use an exact, case-insensitive name match only when it names exactly one party.
-- Ambiguous rows stay NULL for finance to fix on the cheque edit form.

-- 1a. Received cheque linked to a sales invoice.
UPDATE cheque_instruments ci
   SET party_id = si.customer_id
  FROM sales_invoices si
 WHERE ci.party_id IS NULL
   AND ci.direction = 'RECEIVED'
   AND ci.source_doc_type = 'SALES_INVOICE'
   AND si.id = ci.source_doc_id
   AND si.branch_id = ci.branch_id
   AND si.customer_id IS NOT NULL;

-- 1b. Issued cheque linked to a purchase invoice.
UPDATE cheque_instruments ci
   SET party_id = pi.supplier_id
  FROM purchase_invoices pi
 WHERE ci.party_id IS NULL
   AND ci.direction = 'ISSUED'
   AND ci.source_doc_type = 'PURCHASE_INVOICE'
   AND pi.id = ci.source_doc_id
   AND pi.branch_id = ci.branch_id
   AND pi.supplier_id IS NOT NULL;

-- 2a. Received cheque: unique customer name in the same branch.
UPDATE cheque_instruments ci
   SET party_id = m.party_id
  FROM (
        SELECT branch_id, LOWER(BTRIM(customer_name)) AS name, MIN(id) AS party_id
          FROM customer_records
         GROUP BY branch_id, LOWER(BTRIM(customer_name))
        HAVING COUNT(DISTINCT id) = 1
       ) m
 WHERE ci.party_id IS NULL
   AND ci.direction = 'RECEIVED'
   AND m.branch_id = ci.branch_id
   AND m.name = LOWER(BTRIM(ci.party));

-- 2b. Issued cheque: unique supplier name.
UPDATE cheque_instruments ci
   SET party_id = m.party_id
  FROM (
        SELECT LOWER(BTRIM(name)) AS name, MIN(id) AS party_id
          FROM suppliers
         GROUP BY LOWER(BTRIM(name))
        HAVING COUNT(DISTINCT id) = 1
       ) m
 WHERE ci.party_id IS NULL
   AND ci.direction = 'ISSUED'
   AND m.name = LOWER(BTRIM(ci.party));
