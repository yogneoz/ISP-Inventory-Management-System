-- Capitalisation copied only a method and a rate onto the asset, so a product
-- configured 33% declining balance over 8 years with 40% salvage produced a
-- fixed_assets row that had forgotten two of the four values the SKU form
-- collects. The asset is the row the depreciation run reads, so the profile has
-- to live there.
--
-- Same names and bounds as a fresh `scripts/schema.sql` install declares, so an
-- upgraded database ends up identical to a new one. Both nullable: a product
-- with no depreciation configuration keeps the historical STRAIGHT_LINE / 15%
-- fallback and leaves these NULL.
ALTER TABLE fixed_assets
  ADD COLUMN IF NOT EXISTS useful_life_years INT,
  ADD COLUMN IF NOT EXISTS salvage_value_percent NUMERIC(5, 2);

-- NOT VALID first, then VALIDATE: a manual UPDATE landing between the two
-- statements must not turn the upgrade into an outage.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fixed_assets_useful_life_years_check'
       AND conrelid = 'fixed_assets'::regclass
  ) THEN
    ALTER TABLE fixed_assets
      ADD CONSTRAINT fixed_assets_useful_life_years_check
      CHECK (useful_life_years BETWEEN 1 AND 100) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fixed_assets_salvage_value_percent_check'
       AND conrelid = 'fixed_assets'::regclass
  ) THEN
    ALTER TABLE fixed_assets
      ADD CONSTRAINT fixed_assets_salvage_value_percent_check
      CHECK (salvage_value_percent BETWEEN 0 AND 100) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE fixed_assets VALIDATE CONSTRAINT fixed_assets_useful_life_years_check;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'fixed_assets_useful_life_years_check stays NOT VALID: existing rows hold a useful_life_years outside 1..100. Correct them, then re-run this VALIDATE.';
END $$;

DO $$
BEGIN
  ALTER TABLE fixed_assets VALIDATE CONSTRAINT fixed_assets_salvage_value_percent_check;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'fixed_assets_salvage_value_percent_check stays NOT VALID: existing rows hold a salvage_value_percent outside 0..100. Correct them, then re-run this VALIDATE.';
END $$;
