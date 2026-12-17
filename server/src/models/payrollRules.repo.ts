/**
 * SQL for the P2-2 payroll rules engine: branch payroll policy (proration
 * basis, overtime policy), scheduled bonus/arrears items and working-day
 * lookup for the draft builder.
 */
export const HR_PAYROLL_POLICY_COLUMNS = `branch_id AS "branchId",
  proration_basis AS "prorationBasis",
  overtime_enabled AS "overtimeEnabled",
  overtime_multiplier::numeric AS "overtimeMultiplier",
  overtime_cap_hours_month::numeric AS "overtimeCapHours",
  updated_by AS "updatedBy",
  updated_at AS "updatedAt"`;

export const HR_PAYROLL_POLICY_BY_BRANCH_SQL = `SELECT ${HR_PAYROLL_POLICY_COLUMNS}
FROM hr_payroll_policies
WHERE branch_id = $1`;

export const HR_PAYROLL_POLICY_UPSERT_SQL = `INSERT INTO hr_payroll_policies (
  branch_id, proration_basis, overtime_enabled, overtime_multiplier,
  overtime_cap_hours_month, updated_by
) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (branch_id) DO UPDATE SET
  proration_basis = EXCLUDED.proration_basis,
  overtime_enabled = EXCLUDED.overtime_enabled,
  overtime_multiplier = EXCLUDED.overtime_multiplier,
  overtime_cap_hours_month = EXCLUDED.overtime_cap_hours_month,
  updated_by = EXCLUDED.updated_by,
  updated_at = CURRENT_TIMESTAMP
RETURNING ${HR_PAYROLL_POLICY_COLUMNS}`;

export const HR_PAYROLL_WORKING_DAYS_SQL = `SELECT COUNT(*)::int AS days
FROM generate_series($2::date, $3::date, interval '1 day') AS d(day)
WHERE EXTRACT(ISODOW FROM d.day) < 6
  AND NOT EXISTS (
    SELECT 1 FROM hr_holidays h
    WHERE h.branch_id = $1 AND h.holiday_date_ad = d.day::date
  )`;

export const HR_PAYROLL_SCHEDULE_COLUMNS = `s.id,
  s.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  s.branch_id AS "branchId",
  b.name AS "branchName",
  s.kind,
  s.amount::numeric AS "amount",
  s.target_period_key AS "targetPeriodKey",
  s.notes,
  s.status,
  s.applied_run_id AS "appliedRunId",
  s.created_by AS "createdBy",
  s.updated_by AS "updatedBy",
  s.created_at AS "createdAt",
  s.updated_at AS "updatedAt"`;

const HR_PAYROLL_SCHEDULE_FROM = `FROM hr_payroll_schedule_items s
JOIN employees e ON e.id = s.employee_id
JOIN branches b ON b.id = s.branch_id`;

export interface PayrollScheduleListOptions {
  branchId?: string | null;
  branchScope?: string[] | null;
  periodKey?: string | null;
  employeeId?: string | null;
  status?: string | null;
}

export function buildPayrollScheduleListQuery(opts: PayrollScheduleListOptions = {}) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (Array.isArray(opts.branchScope)) {
    if (opts.branchScope.length === 0) {
      conditions.push('FALSE');
    } else {
      params.push(opts.branchScope);
      conditions.push(`s.branch_id = ANY($${params.length}::varchar[])`);
    }
  } else if (opts.branchId) {
    params.push(opts.branchId);
    conditions.push(`s.branch_id = $${params.length}`);
  }
  if (opts.periodKey) {
    params.push(opts.periodKey);
    conditions.push(`s.target_period_key = $${params.length}`);
  }
  if (opts.employeeId) {
    params.push(opts.employeeId);
    conditions.push(`s.employee_id = $${params.length}`);
  }
  const status = typeof opts.status === 'string' ? opts.status.trim().toUpperCase() : '';
  if (['PENDING', 'APPLIED', 'CANCELLED'].includes(status)) {
    params.push(status);
    conditions.push(`s.status = $${params.length}`);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  return {
    sql: `SELECT ${HR_PAYROLL_SCHEDULE_COLUMNS}
${HR_PAYROLL_SCHEDULE_FROM}${where}
ORDER BY s.target_period_key ASC, e.employee_code ASC, s.id ASC
LIMIT 2000`,
    params,
  };
}

export const HR_PAYROLL_SCHEDULE_BY_ID_SQL = `SELECT ${HR_PAYROLL_SCHEDULE_COLUMNS}
${HR_PAYROLL_SCHEDULE_FROM}
WHERE s.id = $1`;

export const HR_PAYROLL_SCHEDULE_BY_ID_FOR_UPDATE_SQL = `SELECT ${HR_PAYROLL_SCHEDULE_COLUMNS}
${HR_PAYROLL_SCHEDULE_FROM}
WHERE s.id = $1
FOR UPDATE OF s`;

export const HR_PAYROLL_SCHEDULE_INSERT_SQL = `INSERT INTO hr_payroll_schedule_items (
  id, employee_id, branch_id, kind, amount, target_period_key, notes,
  status, is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', FALSE, $8, $8)
RETURNING id`;

export const HR_PAYROLL_SCHEDULE_CANCEL_SQL = `UPDATE hr_payroll_schedule_items SET
  status = 'CANCELLED',
  updated_by = $2,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1 AND status = 'PENDING'
RETURNING id`;

export const HR_PAYROLL_SCHEDULE_PENDING_FOR_PERIOD_SQL = `SELECT ${HR_PAYROLL_SCHEDULE_COLUMNS}
${HR_PAYROLL_SCHEDULE_FROM}
WHERE s.branch_id = $1
  AND s.target_period_key = $2
  AND s.status = 'PENDING'
ORDER BY s.employee_id ASC, s.kind ASC, s.id ASC
FOR UPDATE OF s`;

export const HR_PAYROLL_SCHEDULE_MARK_APPLIED_SQL = `UPDATE hr_payroll_schedule_items SET
  status = 'APPLIED',
  applied_run_id = $2,
  updated_by = $3,
  updated_at = CURRENT_TIMESTAMP
WHERE id = ANY($1::varchar[]) AND status = 'PENDING'
RETURNING id`;

export const HR_PAYROLL_SCHEDULE_RESET_FOR_RUN_SQL = `UPDATE hr_payroll_schedule_items SET
  status = 'PENDING',
  applied_run_id = NULL,
  updated_by = $2,
  updated_at = CURRENT_TIMESTAMP
WHERE applied_run_id = $1 AND status = 'APPLIED'
RETURNING id`;
