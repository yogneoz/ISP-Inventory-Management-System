-- 0070 — the serial register carries its own custody.
--
-- Phase 3 left the serial register able to say a unit is at a customer, but not
-- since when, where (POP / TOWER / branch / customer), or until when the vendor
-- warranty runs. Those answers lived across fixed_assets, customer_device_records
-- and warranty_coverages, so no single register row could answer them.
--
-- `vendor_warranty_expiry_ad` is a snapshot of the serial's current VENDOR
-- coverage, written on receipt/capitalisation and on install. The coverage table
-- stays the source of truth; the snapshot is what makes the register filter and
-- sort without a join.
--
-- `installed_date_bs` is the paired BS half, derived by the same calendar helper
-- every ledger write uses — never supplied by a request body.
--
-- Idempotent: safe to re-run. ALTER on the partitioned parent propagates to its
-- partitions (the pattern migration 0060 used for holder_employee_id).

ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS location_kind VARCHAR(16);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS location_id VARCHAR(50);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS installed_date_ad DATE;
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS installed_date_bs VARCHAR(20);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS vendor_warranty_expiry_ad DATE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'serial_log_location_kind_check'
  ) THEN
    ALTER TABLE serial_log
      ADD CONSTRAINT serial_log_location_kind_check
      CHECK (location_kind IS NULL OR location_kind IN
        ('POP','TOWER','BRANCH','CUSTOMER','EMPLOYEE','VENDOR','STORE'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_serial_log_location
    ON serial_log (location_kind, location_id)
    WHERE location_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_serial_log_vendor_warranty_expiry
    ON serial_log (vendor_warranty_expiry_ad)
    WHERE vendor_warranty_expiry_ad IS NOT NULL;

-- The custody register the screens read. A view, not a table: it cannot drift
-- from the rows that own the facts. Both coverage lookups are LATERAL and
-- limited to the current row, which the unique (type, serial) index guarantees.
CREATE OR REPLACE VIEW v_serial_custody AS
SELECT
    s.device_serial,
    s.product_id,
    s.product_name,
    s.branch_id,
    s.status,
    s.location_kind,
    s.location_id,
    loc.name AS location_name,
    s.customer_id,
    s.customer_name,
    s.holder_employee_id,
    s.installed_date_ad,
    s.installed_date_bs,
    COALESCE(s.vendor_warranty_expiry_ad, vendor.end_date_ad) AS vendor_warranty_expiry_ad,
    seller.end_date_ad AS seller_warranty_expiry_ad,
    seller.start_date_ad AS seller_warranty_start_ad,
    s.updated_at
FROM serial_log s
LEFT JOIN locations loc
    ON loc.id = s.location_id
LEFT JOIN LATERAL (
    SELECT w.end_date_ad
      FROM warranty_coverages w
     WHERE w.serial_number = s.device_serial
       AND w.coverage_type = 'VENDOR'
       AND w.is_current
     LIMIT 1
) vendor ON TRUE
LEFT JOIN LATERAL (
    SELECT w.end_date_ad, w.start_date_ad
      FROM warranty_coverages w
     WHERE w.serial_number = s.device_serial
       AND w.coverage_type = 'SELLER'
       AND w.is_current
     LIMIT 1
) seller ON TRUE;
