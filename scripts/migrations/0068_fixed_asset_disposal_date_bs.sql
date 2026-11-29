-- Phase 2 follow-up: the BS date paired with disposed_date_ad (A4b).
--
-- 0067 was already applied in installations when the AD/BS pairing guard
-- required the Nepali half, so the column ships as its own numbered migration
-- rather than editing a frozen file.
ALTER TABLE fixed_assets
  ADD COLUMN IF NOT EXISTS disposed_date_bs VARCHAR(20);
