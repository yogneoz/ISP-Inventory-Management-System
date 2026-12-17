-- P2-10 performance linked to pay.
-- A signed-off appraisal cycle can produce one pay outcome per employee:
-- an effective-dated salary increment, a designation promotion, or both.
-- The action row keeps the appraisal rating, the old and new salary/designation
-- and the effective date; the unique index stops a second application.
CREATE TABLE IF NOT EXISTS hr_appraisal_pay_actions (
  id VARCHAR(60) PRIMARY KEY,
  cycle_id VARCHAR(60) NOT NULL REFERENCES hr_review_cycles(id) ON DELETE CASCADE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  action_type VARCHAR(30) NOT NULL
    CHECK (action_type IN ('INCREMENT', 'PROMOTION', 'INCREMENT_AND_PROMOTION')),
  appraisal_rating NUMERIC(4, 2)
    CHECK (appraisal_rating IS NULL OR (appraisal_rating >= 1 AND appraisal_rating <= 5)),
  increment_percent NUMERIC(6, 2) NOT NULL DEFAULT 0
    CHECK (increment_percent >= 0 AND increment_percent <= 100),
  effective_from DATE NOT NULL,
  previous_salary_id VARCHAR(50) REFERENCES hr_employee_salary(id) ON DELETE SET NULL,
  new_salary_id VARCHAR(50) REFERENCES hr_employee_salary(id) ON DELETE SET NULL,
  previous_monthly_gross NUMERIC(14, 2)
    CHECK (previous_monthly_gross IS NULL OR (previous_monthly_gross >= 0 AND previous_monthly_gross <= 100000000)),
  new_monthly_gross NUMERIC(14, 2)
    CHECK (new_monthly_gross IS NULL OR (new_monthly_gross >= 0 AND new_monthly_gross <= 100000000)),
  previous_designation VARCHAR(120),
  new_designation VARCHAR(120),
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (cycle_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_appraisal_pay_actions_branch
  ON hr_appraisal_pay_actions(branch_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS idx_hr_appraisal_pay_actions_employee
  ON hr_appraisal_pay_actions(employee_id, effective_from DESC);
