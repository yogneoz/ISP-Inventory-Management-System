-- 0101: explicit TDS applicability for non-SSF employees.
--
-- SSF-eligible employees already have salary tax folded into their 31% SSF
-- contribution (11% employee + 20% employer), so separate TDS is disabled.
-- Non-SSF employees can now opt out of TDS withholding as well.
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS tds_applicable BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE hr_employee_salary
  ADD COLUMN IF NOT EXISTS tds_applicable BOOLEAN NOT NULL DEFAULT TRUE;

-- Existing non-SSF employees keep their current TDS withholding (default TRUE);
-- SSF-eligible employees keep no separate TDS.
UPDATE employees
   SET tds_applicable = FALSE
 WHERE ssf_eligible = TRUE AND tds_applicable = TRUE;
UPDATE hr_employee_salary
   SET tds_applicable = FALSE
 WHERE ssf_eligible = TRUE AND tds_applicable = TRUE;
