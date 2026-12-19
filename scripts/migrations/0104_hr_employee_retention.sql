-- Post-exit retention: anonymise direct identifiers and mark later purge of
-- remaining personal files. Payroll, leave and ledger rows stay linked to the
-- stable employee id for statutory/accounting retention.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS anonymised_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS anonymised_by VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS purged_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS purged_by VARCHAR(150);

CREATE INDEX IF NOT EXISTS idx_employees_retention_separation
  ON employees(separation_date_ad)
  WHERE is_active = FALSE;
