-- Performance audit follow-up: composite indexes for branch/date report filters.
-- Mirrored in scripts/schema.sql so a fresh install and the migration path match.
-- Plain CREATE INDEX (not CONCURRENTLY): the migration runner records each
-- migration inside a transaction, where CONCURRENTLY is not allowed.
CREATE INDEX IF NOT EXISTS idx_gl_journal_lines_branch_date
  ON gl_journal_lines (branch_id, journal_date_ad);

CREATE INDEX IF NOT EXISTS idx_gl_subledger_account_branch_date
  ON gl_subledger_entries (account_id, branch_id, entry_date_ad);

CREATE INDEX IF NOT EXISTS idx_sales_invoices_branch_invoice_date
  ON sales_invoices (branch_id, invoice_date_ad);

CREATE INDEX IF NOT EXISTS idx_sales_invoices_fiscal_year_id
  ON sales_invoices (fiscal_year_id)
  WHERE fiscal_year_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stock_ops_branch_date
  ON stock_operations (branch_id, date_ad);

CREATE INDEX IF NOT EXISTS idx_serial_log_branch_status
  ON serial_log (branch_id, status);

CREATE INDEX IF NOT EXISTS idx_txn_product_branch_time
  ON transaction_logs (product_id, branch_id, timestamp_ad);
