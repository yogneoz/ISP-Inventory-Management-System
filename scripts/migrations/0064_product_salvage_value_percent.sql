-- Master data: the SKU form collected a salvage percentage that no write path
-- stored. The product-level depreciation block was therefore decorative: the
-- operator typed 20%, the save dropped it, and the edit modal reopened on the
-- hard-coded 10% default.
--
-- The other three depreciation columns already existed on products but were
-- never read or written either; that is fixed in the repo layer, not here. This
-- migration only adds the one column the table was missing, with the same name
-- and bounds a fresh `scripts/schema.sql` install declares, so an upgraded
-- database ends up identical to a new one.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS salvage_value_percent NUMERIC(5, 2) DEFAULT 10.00;

-- Nullable, like depreciation_method / depreciation_rate / useful_life_years:
-- the repo writes NULL when the product's group is not FIXED_ASSET, so moving a
-- product out of a fixed-asset group clears the whole block instead of leaving
-- a stray 10% behind. A default only applies when the column is omitted.
ALTER TABLE products
  ALTER COLUMN salvage_value_percent DROP NOT NULL;

-- NOT VALID first, then VALIDATE: an installation with an out-of-range value
-- (there cannot be one today — the column is new — but a manual UPDATE could
-- land between the two statements) must not turn the upgrade into an outage.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'products_salvage_value_percent_check'
       AND conrelid = 'products'::regclass
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT products_salvage_value_percent_check
      CHECK (salvage_value_percent BETWEEN 0 AND 100) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE products VALIDATE CONSTRAINT products_salvage_value_percent_check;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'products_salvage_value_percent_check stays NOT VALID: existing rows hold a salvage_value_percent outside 0..100. Correct them, then re-run this VALIDATE.';
END $$;
