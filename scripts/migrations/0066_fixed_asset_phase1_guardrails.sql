-- Phase 1 guardrails for the Fixed Asset module.
--
-- 1. Idempotent capitalization: a capitalized asset remembers where it came
--    from (source type + source id) plus an idempotency key, and the pair is
--    unique so a retry or a race cannot create a second asset or a second
--    acquisition journal.
-- 2. Void support: a mistakenly capitalized asset can be voided (status VOIDED)
--    with audit columns; the guard that "zero depreciation periods posted"
--    lives in the application against fixed_asset_depreciation_postings.
-- 3. Phase 2 lock table: (asset_id, gl_period_key) is unique so a monthly
--    run can never double-post. Created now so void's guard and the future
--    engine share one source of truth.

ALTER TABLE fixed_assets
  ADD COLUMN IF NOT EXISTS capitalization_source_type VARCHAR(40),
  ADD COLUMN IF NOT EXISTS capitalization_source_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS capitalization_idempotency_key VARCHAR(120),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS voided_by VARCHAR(120),
  ADD COLUMN IF NOT EXISTS void_reason TEXT;

-- Status check: add VOIDED (drop + recreate, idempotent).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fixed_assets_status_check'
       AND conrelid = 'fixed_assets'::regclass
  ) THEN
    ALTER TABLE fixed_assets DROP CONSTRAINT fixed_assets_status_check;
  END IF;
  ALTER TABLE fixed_assets
    ADD CONSTRAINT fixed_assets_status_check
    CHECK (status IN (
      'ACTIVE','DISPOSED','WRITTEN_OFF','MAINTENANCE','IN_USE',
      'ASSIGNED_TO_CUSTOMER','ASSIGNED_TO_LOCATION','VOIDED'
    ));
END $$;

-- Idempotency: unique source pair (when both present).
CREATE UNIQUE INDEX IF NOT EXISTS fixed_assets_capitalization_source_unique
  ON fixed_assets (capitalization_source_type, capitalization_source_id)
  WHERE capitalization_source_type IS NOT NULL
    AND capitalization_source_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS fixed_assets_capitalization_idempotency_key_unique
  ON fixed_assets (capitalization_idempotency_key)
  WHERE capitalization_idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS fixed_asset_depreciation_postings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id VARCHAR(120) NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  gl_period_key VARCHAR(20) NOT NULL,
  posted_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  journal_id VARCHAR(120),
  journal_no VARCHAR(120),
  posted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (asset_id, gl_period_key)
);

DROP INDEX IF EXISTS fixed_asset_depreciation_postings_asset_idx;
CREATE INDEX IF NOT EXISTS idx_fixed_asset_depreciation_postings_asset
  ON fixed_asset_depreciation_postings (asset_id);

DO $$
BEGIN
  ALTER TABLE fixed_asset_depreciation_postings ALTER COLUMN posted_at DROP NOT NULL;
EXCEPTION WHEN undefined_table THEN
  NULL;
END $$;
