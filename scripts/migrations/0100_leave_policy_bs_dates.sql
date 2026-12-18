-- P2-1 BS companion columns for leave policy dates.
-- Moved out of 0091 so databases that applied the original 0091 keep a
-- stable migration checksum and pick these columns up here instead.
ALTER TABLE hr_leave_balances
  ADD COLUMN IF NOT EXISTS carry_forward_expiry_date_bs VARCHAR(20);
ALTER TABLE hr_leave_delegations
  ADD COLUMN IF NOT EXISTS start_date_bs VARCHAR(20);
ALTER TABLE hr_leave_delegations
  ADD COLUMN IF NOT EXISTS end_date_bs VARCHAR(20);
