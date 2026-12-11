-- 0086: a credit note can reverse Nepal's TSC, not only VAT.
--
-- Additive: every existing return keeps `tsc_amount = 0`, so a historical
-- credit note and a filed VAT return do not move. The return lines carry their
-- tax category in `items` (the same field an invoice line uses), so no new line
-- table is introduced.
ALTER TABLE sales_returns
  ADD COLUMN IF NOT EXISTS tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;

ALTER TABLE sales_returns DROP CONSTRAINT IF EXISTS sales_returns_total_check;
ALTER TABLE sales_returns
  ADD CONSTRAINT sales_returns_total_check
  CHECK (grand_total = taxable_amount + non_taxable_amount + vat_amount + tsc_amount);

CREATE INDEX IF NOT EXISTS idx_sales_returns_tsc
  ON sales_returns (return_date_ad) WHERE tsc_amount > 0;
