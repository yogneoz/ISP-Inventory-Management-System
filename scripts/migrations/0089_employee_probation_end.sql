-- P2-7 HR compliance alerts: probation review reminders need a stored end date.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS probation_end_ad DATE;
CREATE INDEX IF NOT EXISTS idx_employees_probation_end
  ON employees(probation_end_ad) WHERE probation_end_ad IS NOT NULL;
