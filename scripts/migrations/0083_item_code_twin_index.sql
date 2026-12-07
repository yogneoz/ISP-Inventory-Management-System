-- 0083: the database enforces the item-code identity the server uses, not just
-- trim + upper.
--
-- 0082 made `upper(btrim(sku))` unique, which stops `adp001` beside `ADP001`.
-- It does not stop the same code spelled without its padding: the generator
-- writes `PREFIX-NNNNNN` (six digits), so an operator — or a script — who types
-- `CON-1` creates a second catalogue row for the item `CON-000001`. The server
-- already refuses that (itemCodeComparisonKey in
-- server/src/services/itemCode.service.ts), but only on the HTTP write path: a
-- direct INSERT or UPDATE could still create the twin.
--
-- This migration moves that rule into the database, as a functional unique
-- index whose key is exactly the server's: trim + upper, and a purely numeric
-- tail (1–5 digits after the last `-`) zero-padded to the generator's six
-- digits. Legacy codes keep their own identity because their tails are not
-- numeric — `ADP-SC` is itself, `SWT-008` already carries six digits, and
-- `INV-2024-001` names the same item as `INV-2024-000001` (and only that pair).
--
-- Pre-existing collisions: the index cannot be built over two rows that name
-- the same item, and merging or deleting catalogue rows is not something a
-- migration may decide — those rows carry stock, serials and ledger history.
-- This migration therefore ABORTS with the colliding codes listed and a hint to
-- resolve them (rename one, or merge them deliberately), instead of renaming or
-- dropping a product behind an operator's back. A clean database (the state
-- 0082 leaves behind) applies without touching a row.
--
-- Re-runnable: the index uses IF NOT EXISTS and the collision probe reports
-- 0 on a second run.

DO $$
DECLARE
  collisions text;
  collision_groups integer;
  scanned integer;
BEGIN
  SELECT count(*) INTO scanned
    FROM products
   WHERE sku IS NOT NULL AND btrim(sku) <> '';

  WITH keyed AS (
    SELECT sku,
           CASE
             WHEN upper(btrim(sku)) ~ '.+-[0-9]{1,5}$'
               THEN regexp_replace(upper(btrim(sku)), '-[0-9]+$', '') || '-' ||
                    lpad(substring(upper(btrim(sku)) from '[0-9]+$'), 6, '0')
             ELSE upper(btrim(sku))
           END AS code_key
      FROM products
     WHERE sku IS NOT NULL AND btrim(sku) <> ''
  ), dup AS (
    SELECT code_key, string_agg(sku, ', ' ORDER BY sku) AS codes
      FROM keyed
     GROUP BY code_key
    HAVING count(*) > 1
  )
  SELECT count(*), string_agg(format('key %s: %s', code_key, codes), E'\n  ' ORDER BY code_key)
    INTO collision_groups, collisions
    FROM dup;

  IF collision_groups > 0 THEN
    RAISE EXCEPTION
      '0083 cannot create uq_products_item_code_twin: % item-code group(s) already name the same item',
      collision_groups
      USING HINT = 'Rename or merge one row per collision, then re-run. Colliding codes:' || E'\n  ' || collisions;
  END IF;

  RAISE NOTICE '0083 item-code twin key: % non-blank code(s) scanned, 0 collision(s)', scanned;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_products_item_code_twin ON products ((
  CASE
    WHEN upper(btrim(sku)) ~ '.+-[0-9]{1,5}$'
      THEN regexp_replace(upper(btrim(sku)), '-[0-9]+$', '') || '-' ||
           lpad(substring(upper(btrim(sku)) from '[0-9]+$'), 6, '0')
    ELSE upper(btrim(sku))
  END
));
