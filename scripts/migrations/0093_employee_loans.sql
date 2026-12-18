-- P2-3 employee loan/advance ledger.
-- Each loan keeps its outstanding balance; every disbursement and repayment is
-- an immutable ledger entry. Payroll posting records a REPAYMENT entry linked
-- to the run, and the partial unique index makes one recovery per loan per run
-- impossible to duplicate.
CREATE TABLE IF NOT EXISTS hr_employee_loans (
  id VARCHAR(60) PRIMARY KEY,
  loan_no VARCHAR(60) NOT NULL UNIQUE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  kind VARCHAR(10) NOT NULL DEFAULT 'LOAN' CHECK (kind IN ('LOAN', 'ADVANCE')),
  principal_amount NUMERIC(14, 2) NOT NULL CHECK (principal_amount > 0 AND principal_amount <= 100000000),
  installment_amount NUMERIC(14, 2) NOT NULL CHECK (installment_amount > 0 AND installment_amount <= 100000000),
  start_period_key VARCHAR(7) NOT NULL
    CHECK (start_period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  remaining_balance NUMERIC(14, 2) NOT NULL
    CHECK (remaining_balance >= 0 AND remaining_balance <= principal_amount),
  status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'CLOSED', 'CANCELLED')),
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_employee_loans_closed_shape
    CHECK ((status = 'CLOSED' AND remaining_balance = 0) OR status <> 'CLOSED')
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_loans_branch_status
  ON hr_employee_loans(branch_id, status, start_period_key);
CREATE INDEX IF NOT EXISTS idx_hr_employee_loans_employee
  ON hr_employee_loans(employee_id, status);

CREATE TABLE IF NOT EXISTS hr_employee_loan_entries (
  id VARCHAR(60) PRIMARY KEY,
  loan_id VARCHAR(60) NOT NULL REFERENCES hr_employee_loans(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  entry_type VARCHAR(15) NOT NULL
    CHECK (entry_type IN ('DISBURSEMENT', 'REPAYMENT', 'ADJUSTMENT')),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0 AND amount <= 100000000),
  period_key VARCHAR(7)
    CHECK (period_key IS NULL OR period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  payroll_run_id VARCHAR(50) REFERENCES payroll_runs(id) ON DELETE SET NULL,
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_loan_entries_loan
  ON hr_employee_loan_entries(loan_id, created_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_employee_loan_entries_run
  ON hr_employee_loan_entries(loan_id, payroll_run_id)
  WHERE entry_type = 'REPAYMENT' AND payroll_run_id IS NOT NULL;
