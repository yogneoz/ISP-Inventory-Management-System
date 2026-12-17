-- P2-1 leave policy engine.
-- Leave types gain policy columns (accrual, carry-forward with cap and expiry
-- month, half-day control, working-day counting, comp-off and encashment).
-- Balances store the accrual and carried-forward grants, and requests gain
-- half-day flags. Encashments and approval delegations are branch-owned tables.
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS accrual_method VARCHAR(10) NOT NULL DEFAULT 'ANNUAL'
  CHECK (accrual_method IN ('ANNUAL', 'MONTHLY'));
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS accrual_days_per_month NUMERIC(5, 2) NOT NULL DEFAULT 0
  CHECK (accrual_days_per_month >= 0 AND accrual_days_per_month <= 31);
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS carry_forward_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS max_carry_forward_days NUMERIC(6, 2) NOT NULL DEFAULT 0
  CHECK (max_carry_forward_days >= 0 AND max_carry_forward_days <= 366);
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS carry_forward_expiry_month INTEGER
  CHECK (carry_forward_expiry_month IS NULL OR (carry_forward_expiry_month BETWEEN 1 AND 12));
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS half_day_allowed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS working_days_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS is_comp_off BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hr_leave_types ADD COLUMN IF NOT EXISTS encashable BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE hr_leave_balances ADD COLUMN IF NOT EXISTS accrued_days NUMERIC(6, 2) NOT NULL DEFAULT 0
  CHECK (accrued_days >= 0 AND accrued_days <= 366);
ALTER TABLE hr_leave_balances ADD COLUMN IF NOT EXISTS carried_forward_days NUMERIC(6, 2) NOT NULL DEFAULT 0
  CHECK (carried_forward_days >= 0 AND carried_forward_days <= 366);
ALTER TABLE hr_leave_balances ADD COLUMN IF NOT EXISTS carry_forward_expiry_date DATE;
ALTER TABLE hr_leave_balances ADD COLUMN IF NOT EXISTS carry_forward_expiry_date_bs VARCHAR(20);

ALTER TABLE hr_leave_requests ADD COLUMN IF NOT EXISTS start_half_day BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hr_leave_requests ADD COLUMN IF NOT EXISTS end_half_day BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS hr_leave_encashments (
    id VARCHAR(50) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    leave_type_id VARCHAR(50) NOT NULL REFERENCES hr_leave_types(id) ON DELETE RESTRICT,
    encash_year INTEGER NOT NULL CHECK (encash_year BETWEEN 2000 AND 2100),
    days NUMERIC(6, 2) NOT NULL CHECK (days > 0 AND days <= 366),
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_encashments_branch_year
  ON hr_leave_encashments(branch_id, encash_year DESC);
CREATE INDEX IF NOT EXISTS idx_hr_leave_encashments_employee_year
  ON hr_leave_encashments(employee_id, encash_year DESC);

CREATE TABLE IF NOT EXISTS hr_leave_delegations (
    id VARCHAR(50) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    delegator_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    delegate_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    start_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20) NOT NULL,
    end_date_ad DATE NOT NULL,
    end_date_bs VARCHAR(20) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (end_date_ad >= start_date_ad),
    CHECK (delegator_employee_id <> delegate_employee_id)
);
ALTER TABLE hr_leave_delegations ADD COLUMN IF NOT EXISTS start_date_bs VARCHAR(20);
ALTER TABLE hr_leave_delegations ADD COLUMN IF NOT EXISTS end_date_bs VARCHAR(20);
CREATE INDEX IF NOT EXISTS idx_hr_leave_delegations_branch_delegate
  ON hr_leave_delegations(branch_id, delegate_employee_id, is_active);
