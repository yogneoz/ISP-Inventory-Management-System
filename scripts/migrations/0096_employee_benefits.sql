-- P2-9 employee benefits and insurance records.
-- Each row keeps one benefit or insurance policy for an employee. The branch
-- is copied from the employee on insert; ending a record keeps the history.
CREATE TABLE IF NOT EXISTS hr_employee_benefits (
  id VARCHAR(60) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  benefit_type VARCHAR(30) NOT NULL
    CHECK (benefit_type IN ('HEALTH_INSURANCE', 'LIFE_INSURANCE', 'ACCIDENT_INSURANCE', 'PROVIDENT_FUND', 'GRATUITY', 'WELFARE', 'OTHER')),
  plan_name VARCHAR(120) NOT NULL,
  provider VARCHAR(120),
  policy_number VARCHAR(80),
  coverage_amount NUMERIC(14, 2) NOT NULL DEFAULT 0
    CHECK (coverage_amount >= 0 AND coverage_amount <= 100000000),
  employee_contribution NUMERIC(14, 2) NOT NULL DEFAULT 0
    CHECK (employee_contribution >= 0 AND employee_contribution <= 100000000),
  employer_contribution NUMERIC(14, 2) NOT NULL DEFAULT 0
    CHECK (employer_contribution >= 0 AND employer_contribution <= 100000000),
  start_date_ad DATE NOT NULL,
  start_date_bs VARCHAR(20) NOT NULL,
  end_date_ad DATE,
  end_date_bs VARCHAR(20),
  status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'ENDED')),
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_employee_benefits_dates
    CHECK (end_date_ad IS NULL OR end_date_ad >= start_date_ad),
  CONSTRAINT hr_employee_benefits_ended_shape
    CHECK (status = 'ACTIVE' OR end_date_ad IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_benefits_branch
  ON hr_employee_benefits(branch_id, status, start_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_hr_employee_benefits_employee
  ON hr_employee_benefits(employee_id, status, start_date_ad DESC);
