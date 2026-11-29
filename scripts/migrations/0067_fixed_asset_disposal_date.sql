-- Phase 2 (monthly NFRS depreciation run).
--
-- The run prorates the disposal month, so an asset needs the date it left
-- service. Phase 3 owns the disposal workflow that writes this column; the
-- engine reads it now and falls back to `updated_at` for legacy DISPOSED rows.
ALTER TABLE fixed_assets
  ADD COLUMN IF NOT EXISTS disposed_date_ad DATE;

CREATE INDEX IF NOT EXISTS idx_fixed_asset_depreciation_postings_period
  ON fixed_asset_depreciation_postings (gl_period_key);
