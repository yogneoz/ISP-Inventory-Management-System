-- 0102: store the taxable pay base on each payroll line.
--
-- Year-to-date TDS true-up needs the taxable pay already earned in the fiscal
-- year, not just gross pay. A line's taxable base is gross less non-taxable
-- earnings and employee SSF; that cannot be rebuilt later because the
-- non-taxable split is not stored per line. New drafts write it from the
-- statutory calculation. Existing rows stay NULL and the YTD query falls back
-- to gross less employee SSF, which is the closest reconstruction available.
ALTER TABLE payroll_run_lines
  ADD COLUMN IF NOT EXISTS taxable_amount NUMERIC(14, 2);
