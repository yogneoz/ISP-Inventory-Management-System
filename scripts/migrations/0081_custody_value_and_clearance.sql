-- 0081: custody movements carry the value they moved, and a write-off gets its
-- own posting role.
--
-- The custody ledger used to record quantity only, so a return put units back on
-- the shelf without reversing the expense the issue had posted: stock and the
-- ledger drifted apart by exactly the custody value. `unit_cost` is the cost the
-- movement moved at (the branch's weighted average at issue, the person's moving
-- average at every release), and `value_posted` says whether this movement
-- posted or reversed a journal of its own. A movement issued by a stock
-- operation keeps `value_posted = FALSE`: that document's journal is the one
-- place its value lives, and the operation reversal is the one place it unwinds.
ALTER TABLE employee_stock_movements
  ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12, 2) CHECK (unit_cost IS NULL OR unit_cost >= 0);
ALTER TABLE employee_stock_movements
  ADD COLUMN IF NOT EXISTS value_posted BOOLEAN NOT NULL DEFAULT FALSE;

-- Written-off custody is a loss, not ordinary consumption. The reclass needs a
-- default of its own so the P&L can tell a theft from material used on a job.
-- Nothing is seeded here: an install that never writes anything off leaves the
-- role unmapped, and a loss then refuses with the same message every other
-- unconfigured posting default uses.
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_posting_role_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_posting_role_check CHECK (posting_role IN (
    'AR_CONTROL', 'AP_CONTROL', 'CASH', 'BANK', 'INVENTORY', 'SALES', 'COGS',
    'TAX_OUTPUT', 'TAX_INPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE', 'INTER_BRANCH_CLEARING',
    'STOCK_EXPENSE', 'STOCK_LOSS', 'CPE_ASSET', 'DUE_FROM_HO', 'DUE_TO_HO',
    'FIXED_ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE',
    'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL',
    'SALARY_EXPENSE', 'TDS_PAYABLE', 'SSF_PAYABLE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_LOAN', 'LOAN_PAYABLE',
    'PAYMENT_FEE_EXPENSE', 'SALES_RETURNS'
));

-- The tie-out and the person's moving average both read one person's movements
-- for one product, which the existing indexes do not cover as a unit.
CREATE INDEX IF NOT EXISTS idx_employee_stock_movements_employee_type
  ON employee_stock_movements (employee_id, product_id, branch_id, movement_type);
