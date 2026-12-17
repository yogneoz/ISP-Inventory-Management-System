-- P2-2 payroll rules engine: branch policy, scheduled bonus/arrears,
-- off-cycle runs and partial payments.

CREATE TABLE IF NOT EXISTS hr_payroll_policies (
  branch_id VARCHAR(50) PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
  proration_basis VARCHAR(20) NOT NULL DEFAULT 'CALENDAR_DAYS'
    CHECK (proration_basis IN ('CALENDAR_DAYS', 'WORKING_DAYS', 'FIXED_30')),
  overtime_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  overtime_multiplier NUMERIC(6, 3) NOT NULL DEFAULT 1
    CHECK (overtime_multiplier >= 0 AND overtime_multiplier <= 10),
  overtime_cap_hours_month NUMERIC(8, 2)
    CHECK (overtime_cap_hours_month IS NULL
      OR (overtime_cap_hours_month >= 0 AND overtime_cap_hours_month <= 744)),
  updated_by VARCHAR(150),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS hr_payroll_schedule_items (
  id VARCHAR(60) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('BONUS', 'ARREARS')),
  amount NUMERIC(14, 2) NOT NULL
    CHECK (amount > 0 AND amount <= 100000000),
  target_period_key VARCHAR(7) NOT NULL,
  notes VARCHAR(500),
  status VARCHAR(10) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPLIED', 'CANCELLED')),
  applied_run_id VARCHAR(50) REFERENCES payroll_runs(id) ON DELETE SET NULL,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_payroll_schedule_items_period_shape
    CHECK (target_period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT hr_payroll_schedule_items_applied_shape
    CHECK ((status = 'APPLIED' AND applied_run_id IS NOT NULL)
      OR (status <> 'APPLIED' AND applied_run_id IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_hr_payroll_schedule_items_period
  ON hr_payroll_schedule_items(branch_id, target_period_key, status);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_schedule_items_employee
  ON hr_payroll_schedule_items(employee_id, target_period_key);

ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS run_type VARCHAR(20) NOT NULL DEFAULT 'REGULAR';
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_run_type_check;
ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_run_type_check
  CHECK (run_type IN ('REGULAR', 'OFF_CYCLE'));

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname, oid
      FROM pg_constraint
     WHERE conrelid = 'payroll_runs'::regclass
       AND contype = 'u'
  LOOP
    IF pg_get_constraintdef(c.oid) LIKE 'UNIQUE (branch_id, period_key)%' THEN
      EXECUTE format('ALTER TABLE payroll_runs DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_regular_branch_period
  ON payroll_runs(branch_id, period_key)
  WHERE run_type = 'REGULAR';

ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS proration_basis VARCHAR(20);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS overtime_multiplier NUMERIC(6, 3);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS overtime_cap_hours NUMERIC(8, 2);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS paid_amount_total NUMERIC(14, 2) NOT NULL DEFAULT 0;
UPDATE payroll_runs
   SET paid_amount_total = net_total
 WHERE status = 'PAID' AND paid_amount_total = 0;

-- Off-cycle runs may carry a second line for the same employee and month,
-- so the line-level uniqueness guard gives way to the regular-run guard.
ALTER TABLE payroll_run_lines DROP CONSTRAINT IF EXISTS payroll_run_lines_employee_id_period_key_key;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
UPDATE payroll_run_lines l
   SET paid_amount = l.net_amount
  FROM payroll_runs r
 WHERE r.id = l.run_id AND r.status = 'PAID' AND l.paid_amount = 0;
