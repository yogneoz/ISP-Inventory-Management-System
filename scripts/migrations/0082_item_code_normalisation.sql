-- 0082: one item-code sequence, and a case/whitespace-insensitive rule for
-- products.sku.
--
-- The product master kept a retail-style SKU and let a blank one fall back to
-- `SKU-${Date.now()}` (or `INV-######` through the CSV import), so an ISP
-- catalogue accumulated codes nobody could read on a shelf tag, and the only
-- uniqueness the database enforced was exact-match varchar equality: `adp001`
-- and `ADP001` could coexist, and the controller's case-insensitive check saw
-- only its in-memory cache. This migration makes the column what the code now
-- means by it — an item code — while keeping the column itself:
--
--   1. `item_code_seq` is the single number source the generator
--      (server/src/services/itemCode.service.ts) draws from.
--   2. every stored code is normalised to upper(btrim(sku)), the same expression
--      the write path applies.
--   3. case/whitespace twins are disambiguated deterministically instead of
--      failing the index build (the oldest row keeps its code, later rows get
--      `-2`, `-3`, …), and a blank code is replaced with the generator's own
--      form (group prefix + sequence number).
--   4. a unique index on upper(btrim(sku)) is what actually enforces it, so no
--      path — API, import or psql — can create a twin.
--
-- Re-runnable: the sequence and the index use IF NOT EXISTS, and a second run
-- stages no rows and reports 0/0/0. Progress is reported with RAISE NOTICE,
-- including how many rows this migration rewrote.

CREATE SEQUENCE IF NOT EXISTS item_code_seq;

DO $$
DECLARE
  blank_rows integer := 0;
  normalised_rows integer := 0;
  renamed_twins integer := 0;
  staged record;
  want text;
  candidate text;
  suffix integer;
  blank_prefix text;
BEGIN
  -- Every row that has to change is moved out of the way first. The table still
  -- carries its original exact-match UNIQUE(sku), so rewriting 'adp001' to
  -- 'ADP001' while an 'ADP001' row exists would fail that constraint long before
  -- the normalised index could help. The staging value is unique per row id and
  -- cannot look like an item code, so it collides with nothing.
  CREATE TEMP TABLE item_code_0082 AS
    SELECT id, sku AS original_sku, product_group, created_at
      FROM products
     WHERE sku <> upper(btrim(sku)) OR btrim(COALESCE(sku, '')) = '';

  UPDATE products p
     SET sku = '0082-staging-' || p.id
    FROM item_code_0082 t
   WHERE p.id = t.id;

  -- Oldest first, so "the first row keeps the code" is a stable, explainable
  -- rule rather than whatever order the planner happened to return.
  FOR staged IN
    SELECT id, original_sku, product_group
      FROM item_code_0082
     ORDER BY created_at NULLS FIRST, id
  LOOP
    IF btrim(COALESCE(staged.original_sku, '')) = '' THEN
      -- A blank code cannot be normalised into a code. It is replaced with
      -- exactly the form the generator produces. The CASE mirrors the curated
      -- prefix map in itemCode.service.ts; a one-off repair does not need the
      -- full initials fallback, and 'ITM' is the safe default.
      blank_prefix := CASE
        WHEN upper(COALESCE(staged.product_group, '')) = 'PRODUCT ITEM' THEN 'ITM'
        WHEN upper(COALESCE(staged.product_group, '')) = 'CONSUMABLE ITEM' THEN 'CON'
        WHEN upper(COALESCE(staged.product_group, '')) = 'FIXED ASSET' THEN 'AST'
        WHEN upper(COALESCE(staged.product_group, '')) LIKE '%CPE%' THEN 'CPE'
        WHEN upper(COALESCE(staged.product_group, '')) LIKE '%CONSUM%' THEN 'CON'
        WHEN upper(COALESCE(staged.product_group, '')) LIKE '%MATER%' THEN 'MAT'
        WHEN upper(COALESCE(staged.product_group, '')) LIKE '%CABLE%' THEN 'MAT'
        WHEN upper(COALESCE(staged.product_group, '')) LIKE '%ASSET%' THEN 'AST'
        WHEN upper(COALESCE(staged.product_group, '')) LIKE '%FIXED%' THEN 'AST'
        ELSE 'ITM'
      END;
      want := blank_prefix || '-' || lpad(nextval('item_code_seq')::text, 6, '0');
      blank_rows := blank_rows + 1;
    ELSE
      want := upper(btrim(staged.original_sku));
      normalised_rows := normalised_rows + 1;
    END IF;

    -- A code already held by another row (an exact row that never moved, or a
    -- twin processed earlier) gets the deterministic `-2`, `-3`, … suffix.
    candidate := want;
    suffix := 1;
    WHILE EXISTS (
      SELECT 1 FROM products
       WHERE id <> staged.id AND upper(btrim(sku)) = candidate
    ) LOOP
      suffix := suffix + 1;
      candidate := want || '-' || suffix::text;
    END LOOP;

    IF candidate <> want THEN
      renamed_twins := renamed_twins + 1;
    END IF;
    UPDATE products SET sku = candidate WHERE id = staged.id;
  END LOOP;

  DROP TABLE item_code_0082;

  RAISE NOTICE '0082 item codes: % blank code(s) allocated from item_code_seq, % code(s) normalised to upper(btrim(sku)), % case/whitespace twin(s) renamed',
    blank_rows, normalised_rows, renamed_twins;
END $$;

-- The rule itself. The old exact-match UNIQUE(sku) stays as it is: it costs
-- nothing and still refuses an exact duplicate. This index is the one that makes
-- 'adp001' and 'ADP001' the same code.
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_sku_normalized
  ON products (upper(btrim(sku)));
