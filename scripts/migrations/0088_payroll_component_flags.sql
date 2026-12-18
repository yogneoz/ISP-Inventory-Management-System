-- 0088: honour salary component flags in the payroll draft.
--
-- Adds the fixed-deduction snapshot (`other_deduction`) to run lines and runs,
-- widens the net-pay constraint, and adds the posting role that holds withheld
-- salary deductions. It also aligns legacy HRA rows with the old calculation:
-- the flag was ignored before this migration and SSF always used BASIC only.

ALTER TABLE payroll_run_lines
  ADD COLUMN IF NOT EXISTS other_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0;

ALTER TABLE payroll_run_lines DROP CONSTRAINT IF EXISTS payroll_run_lines_amounts_non_negative;
ALTER TABLE payroll_run_lines
  ADD CONSTRAINT payroll_run_lines_amounts_non_negative CHECK (
    gross_amount >= 0 AND tds_amount >= 0 AND ssf_amount >= 0 AND
    advance_deduction >= 0 AND loan_deduction >= 0 AND other_deduction >= 0 AND
    net_amount >= 0
  );

ALTER TABLE payroll_run_lines DROP CONSTRAINT IF EXISTS payroll_run_lines_net_check;
ALTER TABLE payroll_run_lines
  ADD CONSTRAINT payroll_run_lines_net_check CHECK (
    net_amount = gross_amount - tds_amount - ssf_amount - advance_deduction
      - loan_deduction - other_deduction
  );

ALTER TABLE payroll_runs
  ADD COLUMN IF NOT EXISTS other_deduction_total NUMERIC(14, 2) NOT NULL DEFAULT 0;

ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_posting_role_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_posting_role_check CHECK (posting_role IN (
    'AR_CONTROL', 'AP_CONTROL', 'CASH', 'BANK', 'INVENTORY', 'SALES', 'COGS',
    'TAX_OUTPUT', 'TAX_INPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE', 'INTER_BRANCH_CLEARING',
    'STOCK_EXPENSE', 'STOCK_LOSS', 'CPE_ASSET', 'DUE_FROM_HO', 'DUE_TO_HO',
    'FIXED_ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE',
    'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL',
    'SALARY_EXPENSE', 'TDS_PAYABLE', 'SSF_PAYABLE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_LOAN', 'LOAN_PAYABLE',
    'PAYMENT_FEE_EXPENSE', 'SALES_RETURNS', 'TSC_PAYABLE', 'PAYROLL_DEDUCTION_PAYABLE'
));

-- The EPF/CIT payable account is the natural home for fixed salary deductions.
-- Existing installs get the role on that account when it is still free.
UPDATE gl_accounts
   SET posting_role = 'PAYROLL_DEDUCTION_PAYABLE',
       normal_balance = 'C'
 WHERE code = '5260' AND posting_role IS NULL AND is_active = TRUE;

-- Before this migration `is_ssf_applicable` was ignored and SSF used BASIC
-- only. The controller default marked HRA as applicable, so clear that legacy
-- default to keep earlier salary structures on the same contribution base.
UPDATE hr_salary_components
   SET is_ssf_applicable = FALSE
 WHERE component_code = 'HRA' AND kind = 'EARNING' AND is_ssf_applicable = TRUE;
