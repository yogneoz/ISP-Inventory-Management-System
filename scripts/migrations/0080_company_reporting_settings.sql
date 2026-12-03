-- 0080: the company's calendar contract (dual-date reporting, multi-country).
--
-- Three columns on the singleton `company_profile` row decide how dates behave
-- for the whole install (docs/dual-date-reporting-plan.md §6):
--
--   dual_date_enabled  — FALSE is an international tenant: every BS label,
--                        picker and export column hides, and a dated write no
--                        longer blocks on a missing `bs_day_records` row.
--   default_calendar   — seeds a new operator's `dateMode` ('BS' or 'AD').
--   business_time_zone — display/export clock only. Business dates stay
--                        Asia/Kathmandu, because `bs_day_records` maps each AD
--                        day to exactly one BS day.
--
-- The time zone is immutable once any business transaction exists: changing it
-- mid-ledger would make the same instant resolve to two different business
-- dates depending on which path read the clock. The service refuses the update
-- with a 409; this trigger is the database's own refusal for anything that
-- bypasses the service.
ALTER TABLE company_profile
  ADD COLUMN IF NOT EXISTS dual_date_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE company_profile
  ADD COLUMN IF NOT EXISTS default_calendar VARCHAR(2) NOT NULL DEFAULT 'BS';
ALTER TABLE company_profile
  ADD COLUMN IF NOT EXISTS business_time_zone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kathmandu';

-- Same constraint name PostgreSQL generates for the inline CHECK in
-- scripts/schema.sql, so a migrated database and a fresh one have the same
-- shape (schema-drift parity).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'company_profile_default_calendar_check'
      AND conrelid = 'company_profile'::regclass
  ) THEN
    ALTER TABLE company_profile
      ADD CONSTRAINT company_profile_default_calendar_check
      CHECK (default_calendar IN ('BS', 'AD'));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION enforce_company_business_time_zone_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.business_time_zone IS DISTINCT FROM OLD.business_time_zone
     AND EXISTS (SELECT 1 FROM gl_journals) THEN
    RAISE EXCEPTION
      'company_profile.business_time_zone cannot change once business transactions exist: business dates are anchored to the zone the ledger was posted in'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_company_business_time_zone_immutable ON company_profile;
CREATE TRIGGER trg_company_business_time_zone_immutable
  BEFORE UPDATE ON company_profile
  FOR EACH ROW
  EXECUTE FUNCTION enforce_company_business_time_zone_immutable();
