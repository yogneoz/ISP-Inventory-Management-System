/**
 * SQL for P2-10 performance linked to pay.
 *
 * The action row records the appraisal-based increment/promotion outcome.
 * Salary structure and component SQL is reused from hrSalary.repo, so the new
 * structure keeps the same component shape as a manually entered revision.
 */
export const HR_PERFORMANCE_PAY_ACTION_COLUMNS = `a.id,
  a.cycle_id AS "cycleId",
  c.cycle_no AS "cycleNo",
  c.name AS "cycleName",
  a.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  a.branch_id AS "branchId",
  b.name AS "branchName",
  a.action_type AS "actionType",
  a.appraisal_rating::numeric AS "appraisalRating",
  a.increment_percent::numeric AS "incrementPercent",
  a.effective_from::text AS "effectiveFrom",
  a.previous_salary_id AS "previousSalaryId",
  a.new_salary_id AS "newSalaryId",
  a.previous_monthly_gross::numeric AS "previousMonthlyGross",
  a.new_monthly_gross::numeric AS "newMonthlyGross",
  a.previous_designation AS "previousDesignation",
  a.new_designation AS "newDesignation",
  a.notes,
  a.created_by AS "createdBy",
  a.created_at AS "createdAt"`;

const HR_PERFORMANCE_PAY_ACTION_FROM = `FROM hr_appraisal_pay_actions a
JOIN hr_review_cycles c ON c.id = a.cycle_id
JOIN employees e ON e.id = a.employee_id
JOIN branches b ON b.id = a.branch_id`;

export const HR_PERFORMANCE_PAY_ACTION_LIST_SQL = `SELECT ${HR_PERFORMANCE_PAY_ACTION_COLUMNS}
${HR_PERFORMANCE_PAY_ACTION_FROM}
WHERE ($1::varchar IS NULL OR a.branch_id = $1)
  AND ($2::varchar[] IS NULL OR a.branch_id = ANY($2::varchar[]))
  AND ($3::varchar IS NULL OR a.cycle_id = $3)
  AND ($4::varchar IS NULL OR a.employee_id = $4)
ORDER BY a.effective_from DESC, a.created_at DESC, a.id DESC
LIMIT 1000`;

export const HR_PERFORMANCE_PAY_ACTION_BY_ID_SQL = `SELECT ${HR_PERFORMANCE_PAY_ACTION_COLUMNS}
${HR_PERFORMANCE_PAY_ACTION_FROM}
WHERE a.id = $1
LIMIT 1`;

export const HR_PERFORMANCE_PAY_ACTION_BY_CYCLE_EMPLOYEE_SQL = `SELECT id
FROM hr_appraisal_pay_actions
WHERE cycle_id = $1 AND employee_id = $2
LIMIT 1`;

export const HR_PERFORMANCE_PAY_ACTION_INSERT_SQL = `INSERT INTO hr_appraisal_pay_actions (
  id, cycle_id, employee_id, branch_id, action_type, appraisal_rating,
  increment_percent, effective_from, previous_salary_id, new_salary_id,
  previous_monthly_gross, new_monthly_gross, previous_designation,
  new_designation, notes, is_demo, created_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE, $16)
RETURNING id`;

export const HR_PERFORMANCE_PAY_EMPLOYEE_SQL = `SELECT
  id,
  employee_code AS "employeeCode",
  name,
  branch_id AS "branchId",
  designation
FROM employees
WHERE id = $1
LIMIT 1`;

export const HR_PERFORMANCE_PAY_GOALS_SQL = `SELECT
  weight::numeric AS weight,
  final_rating::numeric AS "finalRating"
FROM hr_goals
WHERE cycle_id = $1 AND employee_id = $2`;

export const HR_PERFORMANCE_PAY_EFFECTIVE_SALARY_SQL = `SELECT
  s.id,
  s.branch_id AS "branchId",
  s.ssf_eligible AS "ssfEligible",
  s.tds_applicable AS "tdsApplicable",
  s.overtime_rate::numeric AS "overtimeRate",
  s.tds_monthly::numeric AS "tdsMonthly"
FROM hr_employee_salary s
WHERE s.employee_id = $1
  AND s.effective_from <= $2::date
ORDER BY s.effective_from DESC, s.id DESC
LIMIT 1`;

export const HR_PERFORMANCE_PAY_SALARY_EXISTS_SQL = `SELECT id
FROM hr_employee_salary
WHERE employee_id = $1 AND effective_from = $2::date
LIMIT 1`;

export const HR_PERFORMANCE_PAY_SALARY_COMPONENTS_SQL = `SELECT
  component_code AS "componentCode",
  component_name AS "componentName",
  kind,
  amount::numeric AS amount,
  is_taxable AS "isTaxable",
  is_ssf_applicable AS "isSsfApplicable",
  sort_order AS "sortOrder"
FROM hr_salary_components
WHERE salary_id = $1
ORDER BY sort_order ASC, component_code ASC`;

export const HR_PERFORMANCE_PAY_UPDATE_EMPLOYEE_SQL = `UPDATE employees SET
  designation = $2,
  designation_id = NULL,
  updated_by = $3,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
RETURNING id`;
