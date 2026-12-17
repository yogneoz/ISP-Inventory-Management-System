/**
 * SQL for P2-14 privacy controls.
 *
 * `hr_sensitive_access_logs` is append-only; the controller reads it with the
 * session branch scope and never accepts a by-id change. The self-service
 * export projections start from `employees.user_id`, so the caller can only
 * receive rows that belong to the signed-in employee.
 */

export const HR_SENSITIVE_ACCESS_INSERT_SQL = `INSERT INTO hr_sensitive_access_logs (
  id,
  user_id,
  user_email,
  user_name,
  user_role,
  employee_id,
  employee_code,
  employee_name,
  branch_id,
  access_scope,
  fields_accessed,
  source
) VALUES (
  $1,
  $2,
  $3,
  $4,
  $5,
  $6,
  $7,
  $8,
  $9,
  $10,
  $11::text[],
  $12
)`;

export interface SensitiveAccessQueryOptions {
  branchId?: string | null;
  branchScope?: string[] | null;
  employeeId?: string | null;
  accessScope?: 'HR' | 'SELF' | null;
  limit?: number | null;
}

export const HR_SENSITIVE_ACCESS_DEFAULT_LIMIT = 100;
export const HR_SENSITIVE_ACCESS_MAX_LIMIT = 200;

export function buildSensitiveAccessLogQuery(opts: SensitiveAccessQueryOptions = {}): {
  sql: string;
  params: unknown[];
  limit: number;
} {
  const where: string[] = [];
  const params: unknown[] = [];

  if (opts.branchId) {
    params.push(opts.branchId);
    where.push(`branch_id = $${params.length}`);
  } else if (opts.branchScope) {
    params.push(opts.branchScope);
    where.push(`branch_id = ANY($${params.length}::varchar[])`);
  }
  if (opts.employeeId) {
    params.push(opts.employeeId);
    where.push(`employee_id = $${params.length}`);
  }
  if (opts.accessScope) {
    params.push(opts.accessScope);
    where.push(`access_scope = $${params.length}`);
  }

  const requested = Math.trunc(Number(opts.limit) || HR_SENSITIVE_ACCESS_DEFAULT_LIMIT);
  const limit = Math.min(HR_SENSITIVE_ACCESS_MAX_LIMIT, Math.max(1, requested));
  params.push(limit);

  const sql = `SELECT
    id,
    user_id AS "userId",
    user_email AS "userEmail",
    user_name AS "userName",
    user_role AS "userRole",
    employee_id AS "employeeId",
    employee_code AS "employeeCode",
    employee_name AS "employeeName",
    branch_id AS "branchId",
    access_scope AS "accessScope",
    fields_accessed AS "fields",
    source,
    accessed_at AS "accessedAt"
  FROM hr_sensitive_access_logs
  ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
  ORDER BY accessed_at DESC, id DESC
  LIMIT $${params.length}`;

  return { sql, params, limit };
}

/** The caller's own benefit and insurance records for the self-service export. */
export const HR_SELF_EXPORT_BENEFITS_SQL = `SELECT
  be.id,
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
  be.notes
FROM hr_employee_benefits be
JOIN employees e ON e.id = be.employee_id
WHERE e.user_id = $1
ORDER BY be.start_date_ad DESC, be.id DESC`;

/** The caller's own expense claims for the self-service export. */
export const HR_SELF_EXPORT_CLAIMS_SQL = `SELECT
  c.id,
  c.category,
  c.amount::numeric AS amount,
  c.currency,
  c.ticket_code AS "ticketCode",
  c.description,
  c.receipt_attached AS "receiptAttached",
  c.status,
  c.submitted_at AS "submittedAt",
  c.decided_at AS "decidedAt",
  c.decided_by AS "decidedBy",
  c.decision_note AS "decisionNote"
FROM hr_expense_claims c
JOIN employees e ON e.id = c.employee_id
WHERE e.user_id = $1
ORDER BY c.submitted_at DESC, c.id DESC`;

/** The caller's own employee loans and advances for the self-service export. */
export const HR_SELF_EXPORT_LOANS_SQL = `SELECT
  l.id,
  l.loan_no AS "loanNo",
  l.kind,
  l.principal_amount::numeric AS "principalAmount",
  l.installment_amount::numeric AS "installmentAmount",
  l.start_period_key AS "startPeriodKey",
  l.remaining_balance::numeric AS "remainingBalance",
  l.status,
  l.notes
FROM hr_employee_loans l
JOIN employees e ON e.id = l.employee_id
WHERE e.user_id = $1
ORDER BY l.created_at DESC, l.id DESC`;
