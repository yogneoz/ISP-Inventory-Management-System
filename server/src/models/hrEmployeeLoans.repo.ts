/**
 * SQL for the P2-3 employee loan/advance ledger: loan records, immutable
 * disbursement/repayment entries and the active-loan lookups used by payroll
 * drafts and posting.
 */
export const HR_EMPLOYEE_LOAN_COLUMNS = `l.id,
  l.loan_no AS "loanNo",
  l.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  l.branch_id AS "branchId",
  b.name AS "branchName",
  l.kind,
  l.principal_amount::numeric AS "principalAmount",
  l.installment_amount::numeric AS "installmentAmount",
  l.start_period_key AS "startPeriodKey",
  l.remaining_balance::numeric AS "remainingBalance",
  l.status,
  l.notes,
  l.created_by AS "createdBy",
  l.updated_by AS "updatedBy",
  l.created_at AS "createdAt",
  l.updated_at AS "updatedAt"`;

const HR_EMPLOYEE_LOAN_FROM = `FROM hr_employee_loans l
JOIN employees e ON e.id = l.employee_id
JOIN branches b ON b.id = l.branch_id`;

export const HR_EMPLOYEE_LOAN_ENTRY_COLUMNS = `x.id,
  x.loan_id AS "loanId",
  x.branch_id AS "branchId",
  x.entry_type AS "entryType",
  x.amount::numeric AS "amount",
  x.period_key AS "periodKey",
  x.payroll_run_id AS "payrollRunId",
  x.notes,
  x.created_by AS "createdBy",
  x.created_at AS "createdAt"`;

export const HR_EMPLOYEE_LOAN_ENTRIES_SQL = `SELECT ${HR_EMPLOYEE_LOAN_ENTRY_COLUMNS}
FROM hr_employee_loan_entries x
WHERE x.loan_id = $1
ORDER BY x.created_at ASC, x.id ASC`;

export interface EmployeeLoanListOptions {
  branchId?: string | null;
  branchScope?: string[] | null;
  employeeId?: string | null;
  status?: string | null;
  kind?: string | null;
}

export function buildEmployeeLoanListQuery(opts: EmployeeLoanListOptions = {}) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (Array.isArray(opts.branchScope)) {
    if (opts.branchScope.length === 0) {
      conditions.push('FALSE');
    } else {
      params.push(opts.branchScope);
      conditions.push(`l.branch_id = ANY($${params.length}::varchar[])`);
    }
  } else if (opts.branchId) {
    params.push(opts.branchId);
    conditions.push(`l.branch_id = $${params.length}`);
  }
  if (opts.employeeId) {
    params.push(opts.employeeId);
    conditions.push(`l.employee_id = $${params.length}`);
  }
  const status = typeof opts.status === 'string' ? opts.status.trim().toUpperCase() : '';
  if (['ACTIVE', 'CLOSED', 'CANCELLED'].includes(status)) {
    params.push(status);
    conditions.push(`l.status = $${params.length}`);
  }
  const kind = typeof opts.kind === 'string' ? opts.kind.trim().toUpperCase() : '';
  if (['LOAN', 'ADVANCE'].includes(kind)) {
    params.push(kind);
    conditions.push(`l.kind = $${params.length}`);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  return {
    sql: `SELECT ${HR_EMPLOYEE_LOAN_COLUMNS}
${HR_EMPLOYEE_LOAN_FROM}${where}
ORDER BY (l.status = 'ACTIVE') DESC, l.start_period_key DESC, e.employee_code ASC, l.id ASC
LIMIT 2000`,
    params,
  };
}

export const HR_EMPLOYEE_LOAN_BY_ID_SQL = `SELECT ${HR_EMPLOYEE_LOAN_COLUMNS}
${HR_EMPLOYEE_LOAN_FROM}
WHERE l.id = $1`;

export const HR_EMPLOYEE_LOAN_LOCK_BY_ID_SQL = `SELECT l.id,
  l.loan_no AS "loanNo",
  l.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  l.branch_id AS "branchId",
  l.kind,
  l.principal_amount::numeric AS "principalAmount",
  l.installment_amount::numeric AS "installmentAmount",
  l.start_period_key AS "startPeriodKey",
  l.remaining_balance::numeric AS "remainingBalance",
  l.status
FROM hr_employee_loans l
JOIN employees e ON e.id = l.employee_id
WHERE l.id = $1
FOR UPDATE OF l`;

export const HR_EMPLOYEE_LOAN_INSERT_SQL = `INSERT INTO hr_employee_loans (
  id, loan_no, employee_id, branch_id, kind, principal_amount,
  installment_amount, start_period_key, remaining_balance, status, notes,
  is_demo, created_by, updated_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6, 'ACTIVE', $9, FALSE, $10, $10)
RETURNING id`;

export const HR_EMPLOYEE_LOAN_ENTRY_INSERT_SQL = `INSERT INTO hr_employee_loan_entries (
  id, loan_id, branch_id, entry_type, amount, period_key, payroll_run_id,
  notes, is_demo, created_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9)
RETURNING id`;

export const HR_EMPLOYEE_LOAN_SET_BALANCE_SQL = `UPDATE hr_employee_loans SET
  remaining_balance = $2,
  status = $3,
  updated_by = $4,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
RETURNING id`;

/** Active loans whose recovery starts on or before the payroll period. */
export const HR_EMPLOYEE_ACTIVE_LOANS_FOR_PERIOD_SQL = `SELECT l.id,
  l.employee_id AS "employeeId",
  l.loan_no AS "loanNo",
  l.installment_amount::numeric AS "installmentAmount",
  l.remaining_balance::numeric AS "remainingBalance",
  LEAST(l.installment_amount, l.remaining_balance)::numeric AS "scheduledAmount"
FROM hr_employee_loans l
JOIN employees e ON e.id = l.employee_id
WHERE l.branch_id = $1
  AND l.status = 'ACTIVE'
  AND l.remaining_balance > 0
  AND l.start_period_key <= $2
  AND e.is_active = TRUE
ORDER BY l.employee_id ASC, l.start_period_key ASC, l.id ASC`;

export const HR_EMPLOYEE_ACTIVE_LOANS_FOR_EMPLOYEE_SQL = `SELECT l.id,
  l.loan_no AS "loanNo",
  l.installment_amount::numeric AS "installmentAmount",
  l.remaining_balance::numeric AS "remainingBalance"
FROM hr_employee_loans l
WHERE l.branch_id = $1
  AND l.employee_id = $2
  AND l.status = 'ACTIVE'
  AND l.remaining_balance > 0
  AND l.start_period_key <= $3
ORDER BY l.start_period_key ASC, l.id ASC
FOR UPDATE OF l`;
