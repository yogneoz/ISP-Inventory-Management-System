-- Accounting audit remediation 2026-12-22
-- A2: store the customer/supplier id on a cheque instrument.
ALTER TABLE cheque_instruments ADD COLUMN IF NOT EXISTS party_id VARCHAR(100);

-- A4: opening slots belong to a fiscal year, not to a branch globally.
DO $$
DECLARE pk_cols text[];
BEGIN
  SELECT array_agg(a.attname ORDER BY array_position(i.indkey, a.attnum))
    INTO pk_cols
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
   WHERE i.indrelid = 'gl_opening_balance_slots'::regclass AND i.indisprimary;

  IF NOT ('fiscal_year_id' = ANY(COALESCE(pk_cols, ARRAY[]::text[]))) THEN
    ALTER TABLE gl_opening_balance_slots ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50);
    UPDATE gl_opening_balance_slots s
       SET fiscal_year_id = j.fiscal_year_id
      FROM gl_journals j
     WHERE j.id = s.journal_id AND s.fiscal_year_id IS NULL;
    DELETE FROM gl_opening_balance_slots WHERE fiscal_year_id IS NULL;
    ALTER TABLE gl_opening_balance_slots ALTER COLUMN fiscal_year_id SET NOT NULL;
    ALTER TABLE gl_opening_balance_slots DROP CONSTRAINT IF EXISTS gl_opening_balance_slots_pkey;
    ALTER TABLE gl_opening_balance_slots
      ADD CONSTRAINT gl_opening_balance_slots_pkey PRIMARY KEY (branch_id, source_key, fiscal_year_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'gl_opening_balance_slots_fiscal_year_fkey'
  ) THEN
    ALTER TABLE gl_opening_balance_slots
      ADD CONSTRAINT gl_opening_balance_slots_fiscal_year_fkey
      FOREIGN KEY (fiscal_year_id) REFERENCES fiscal_years(id) ON DELETE RESTRICT;
  END IF;
END $$;
