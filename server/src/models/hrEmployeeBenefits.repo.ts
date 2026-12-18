/**
 * SQL for the P2-9 employee benefits and insurance register.
 *
 * Records are branch-owned through the employee: the controller copies the
 * branch on insert and checks the row branch before ending a record. The
 * queries store nothing else and return no unrelated employee PII.
 */
export const HR_EMPLOYEE_BENEFIT_COLUMNS = `be.id,
  be.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  be.branch_id AS "branchId",
  b.name AS "branchName",
  be.benefit_type AS "benefitType",
  be.plan_name AS "planName",
  be.provider,
  be.policy_number AS "policyNumber",
  be.coverage_amount::numeric AS "coverageAmount",
  be.employee_contribution::numeric AS "employeeContribution",
  be.employer_contribution::numeric AS "employerContribution",
  be.start_date_ad::text AS "startDateAD",
  be.start_date_bs AS "startDateBS",
  be.end_date_ad::text AS "endDateAD",
  be.end_date_bs AS "endDateBS",
  be.status,
  be.notes,
  be.created_by AS "createdBy",
  be.updated_by AS "updatedBy",
  be.created_at AS "createdAt",
  be.updated_at AS "updatedAt"`;

const HR_EMPLOYEE_BENEFIT_FROM = `FROM hr_employee_benefits be
JOIN employees e ON e.id = be.employee_id
JOIN branches b ON b.id = be.branch_id`;

export interface EmployeeBenefitListOptions {
  branchId?: string | null;
  branchScope?: string[] | null;
  employeeId?: string | null;
  status?: string | null;
  benefitType?: string | null;
}

export function buildEmployeeBenefitListQuery(opts: EmployeeBenefitListOptions = {}) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (Array.isArray(opts.branchScope)) {
    if (opts.branchScope.length === 0) {
      conditions.push('FALSE');
    } else {
      params.push(opts.branchScope);
      conditions.push(`be.branch_id = ANY($${params.length}::varchar[])`);
    }
  } else if (opts.branchId) {
    params.push(opts.branchId);
    conditions.push(`be.branch_id = $${params.length}`);
  }
  if (opts.employeeId) {
    params.push(opts.employeeId);
    conditions.push(`be.employee_id = $${params.length}`);
  }
  const status = typeof opts.status === 'string' ? opts.status.trim().toUpperCase() : '';
  if (['ACTIVE', 'ENDED'].includes(status)) {
    params.push(status);
    conditions.push(`be.status = $${params.length}`);
  }
  const benefitType =
    typeof opts.benefitType === 'string' ? opts.benefitType.trim().toUpperCase() : '';
  if (benefitType) {
    params.push(benefitType);
    conditions.push(`be.benefit_type = $${params.length}`);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  return {
    sql: `SELECT ${HR_EMPLOYEE_BENEFIT_COLUMNS}
${HR_EMPLOYEE_BENEFIT_FROM}${where}
ORDER BY (be.status = 'ACTIVE') DESC, be.start_date_ad DESC, be.id DESC
LIMIT 2000`,
    params,
  };
}

export const HR_EMPLOYEE_BENEFIT_BY_ID_SQL = `SELECT ${HR_EMPLOYEE_BENEFIT_COLUMNS}
${HR_EMPLOYEE_BENEFIT_FROM}
WHERE be.id = $1`;

export const HR_EMPLOYEE_BENEFIT_LOCK_BY_ID_SQL = `SELECT be.id,
  be.employee_id AS "employeeId",
  be.branch_id AS "branchId",
  be.status,
  be.start_date_ad::text AS "startDateAD",
  be.end_date_ad::text AS "endDateAD"
FROM hr_employee_benefits be
WHERE be.id = $1
FOR UPDATE OF be`;

export const HR_EMPLOYEE_BENEFIT_INSERT_SQL = `INSERT INTO hr_employee_benefits (
  id, employee_id, branch_id, benefit_type, plan_name, provider, policy_number,
  coverage_amount, employee_contribution, employer_contribution,
  start_date_ad, start_date_bs, end_date_ad, end_date_bs, status, notes, is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'ACTIVE', $15, FALSE, $16, $16)
RETURNING id`;

export const HR_EMPLOYEE_BENEFIT_END_SQL = `UPDATE hr_employee_benefits SET
  status = 'ENDED',
  end_date_ad = $2,
  end_date_bs = $3,
  updated_by = $4,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
RETURNING id`;
