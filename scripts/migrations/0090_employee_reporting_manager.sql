-- P2-8 reporting manager hierarchy on employee records.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS reporting_manager_id VARCHAR(50)
  REFERENCES employees(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_employees_reporting_manager
  ON employees(reporting_manager_id) WHERE reporting_manager_id IS NOT NULL;
