-- P2-4 exit and final settlement.
-- Stores the full-and-final statement snapshot (notice recovery, leave
-- encashment, gratuity and other adjustments) with one live record per
-- employee. Finalizing locks the statement; DRAFT rows may be recalculated.
CREATE TABLE IF NOT EXISTS hr_final_settlements (
  id VARCHAR(60) PRIMARY KEY,
  settlement_no VARCHAR(60) NOT NULL UNIQUE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  separation_date_ad DATE NOT NULL,
  separation_date_bs VARCHAR(20) NOT NULL,
  joining_date_ad DATE,
  joining_date_bs VARCHAR(20),
  service_years NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (service_years >= 0),
  basic_monthly NUMERIC(14, 2) NOT NULL CHECK (basic_monthly > 0 AND basic_monthly <= 100000000),
  notice_days_required INTEGER NOT NULL DEFAULT 30 CHECK (notice_days_required BETWEEN 0 AND 180),
  notice_days_served INTEGER NOT NULL DEFAULT 0 CHECK (notice_days_served BETWEEN 0 AND 365),
  notice_shortfall_days INTEGER NOT NULL DEFAULT 0 CHECK (notice_shortfall_days >= 0),
  notice_pay_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (notice_pay_amount >= 0),
  leave_encash_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (leave_encash_days >= 0 AND leave_encash_days <= 366),
  leave_encash_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (leave_encash_amount >= 0),
  gratuity_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (gratuity_amount >= 0),
  other_earnings NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (other_earnings >= 0),
  other_deductions NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (other_deductions >= 0),
  net_settlement NUMERIC(14, 2) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'FINALIZED', 'CANCELLED')),
  notes VARCHAR(500),
  finalized_by VARCHAR(150),
  finalized_at TIMESTAMP WITH TIME ZONE,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_final_settlements_finalized_shape
    CHECK ((status = 'FINALIZED' AND finalized_by IS NOT NULL AND finalized_at IS NOT NULL)
      OR (status <> 'FINALIZED' AND finalized_by IS NULL AND finalized_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_final_settlements_branch
  ON hr_final_settlements(branch_id, status, separation_date_ad DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_final_settlements_employee_live
  ON hr_final_settlements(employee_id)
  WHERE status <> 'CANCELLED';
