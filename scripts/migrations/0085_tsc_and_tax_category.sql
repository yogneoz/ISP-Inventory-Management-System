-- 0085: Nepal TSC on end-user telecom service, split from VAT.
--
-- Additive only. Every existing row keeps `tsc_amount = 0` and the category it
-- already behaves as (`STANDARD_VAT`), so a VAT return for a past month does not
-- shift and no historical invoice is rewritten.
--
-- TSC is an output charge with no input credit: it is stamped on sales and
-- service invoice headers, and purchases stay VAT-only. `tax_amount` on a
-- service invoice keeps meaning VAT, so `vatReturn.service.ts` reports the same
-- column it always did.

ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;

ALTER TABLE service_invoices
  ADD COLUMN IF NOT EXISTS tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;

-- The old total check did not know about TSC. Existing rows carry 0 and still
-- satisfy the new one; a split invoice is the only row that needs the extra leg.
ALTER TABLE service_invoices DROP CONSTRAINT IF EXISTS service_invoices_total;
ALTER TABLE service_invoices
  ADD CONSTRAINT service_invoices_total CHECK (total = subtotal + tax_amount + tsc_amount);

-- Product-level tax applicability. A telecom plan is TELECOM_SERVICE, a router
-- is STANDARD_VAT, and an exempt item is EXEMPT. Legacy rows stay STANDARD_VAT
-- because that is what they charged: VAT only.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS tax_category VARCHAR(20) NOT NULL DEFAULT 'STANDARD_VAT';
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_tax_category_check;
ALTER TABLE products
  ADD CONSTRAINT products_tax_category_check
  CHECK (tax_category IN ('TELECOM_SERVICE', 'STANDARD_VAT', 'EXEMPT'));

-- Line-level applicability for a partner subscription line, so the TSC register
-- can split telecom revenue from equipment revenue without guessing.
ALTER TABLE service_invoice_lines
  ADD COLUMN IF NOT EXISTS tax_category VARCHAR(20) NOT NULL DEFAULT 'STANDARD_VAT';
ALTER TABLE service_invoice_lines DROP CONSTRAINT IF EXISTS service_invoice_lines_tax_category_check;
ALTER TABLE service_invoice_lines
  ADD CONSTRAINT service_invoice_lines_tax_category_check
  CHECK (tax_category IN ('TELECOM_SERVICE', 'STANDARD_VAT', 'EXEMPT'));

-- One posting default for the TSC the company collects and later remits.
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_posting_role_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_posting_role_check CHECK (posting_role IN (
    'AR_CONTROL', 'AP_CONTROL', 'CASH', 'BANK', 'INVENTORY', 'SALES', 'COGS',
    'TAX_OUTPUT', 'TAX_INPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE', 'INTER_BRANCH_CLEARING',
    'STOCK_EXPENSE', 'STOCK_LOSS', 'CPE_ASSET', 'DUE_FROM_HO', 'DUE_TO_HO',
    'FIXED_ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE',
    'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL',
    'SALARY_EXPENSE', 'TDS_PAYABLE', 'SSF_PAYABLE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_LOAN', 'LOAN_PAYABLE',
    'PAYMENT_FEE_EXPENSE', 'SALES_RETURNS', 'TSC_PAYABLE'
));

-- The TSC register reads one month at a time and never scans a month with no
-- TSC, so the partial index stays small on a goods-only installation.
CREATE INDEX IF NOT EXISTS idx_sales_invoices_tsc
  ON sales_invoices (invoice_date_ad) WHERE tsc_amount > 0;
CREATE INDEX IF NOT EXISTS idx_service_invoices_tsc
  ON service_invoices (invoice_date_ad) WHERE tsc_amount > 0;
