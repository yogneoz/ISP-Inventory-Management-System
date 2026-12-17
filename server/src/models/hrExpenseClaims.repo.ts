/**
 * SQL for the P2-12 HR expense claims web register.
 *
 * Claims are branch-owned through the employee: the controller copies the
 * branch on submit and checks the row branch before a decision. The list also
 * reads the accounting-outbox status so the screen can show an approved claim's
 * posting state without opening the outbox separately.
 */
export const HR_EXPENSE_CLAIM_COLUMNS = `c.id,
  c.employee_id AS "employeeId",
  e.employee_code AS "employeeCode",
  e.name AS "employeeName",
  c.branch_id AS "branchId",
  b.name AS "branchName",
  c.category,
  c.amount::numeric AS "amount",
  c.currency,
  c.ticket_code AS "ticketCode",
  c.description,
  c.receipt_attached AS "receiptAttached",
  c.status,
  c.submitted_at AS "submittedAt",
  c.decided_at AS "decidedAt",
  c.decided_by AS "decidedBy",
  c.decision_note AS "decisionNote",
  o.status AS "accountingOutboxStatus",
  o.journal_no AS "journalNo"`;

const HR_EXPENSE_CLAIM_FROM = `FROM hr_expense_claims c
JOIN employees e ON e.id = c.employee_id
JOIN branches b ON b.id = c.branch_id
LEFT JOIN accounting_outbox o
  ON o.source_type = 'EXPENSE_CLAIM' AND o.source_id = c.id`;

export interface ExpenseClaimListOptions {
  branchId?: string | null;
  branchScope?: string[] | null;
  employeeId?: string | null;
  status?: string | null;
  category?: string | null;
}

export function buildExpenseClaimListQuery(opts: ExpenseClaimListOptions = {}) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (Array.isArray(opts.branchScope)) {
    if (opts.branchScope.length === 0) {
      conditions.push('FALSE');
    } else {
      params.push(opts.branchScope);
      conditions.push(`c.branch_id = ANY($${params.length}::varchar[])`);
    }
  } else if (opts.branchId) {
    params.push(opts.branchId);
    conditions.push(`c.branch_id = $${params.length}`);
  }
  if (opts.employeeId) {
    params.push(opts.employeeId);
    conditions.push(`c.employee_id = $${params.length}`);
  }
  const status = typeof opts.status === 'string' ? opts.status.trim().toUpperCase() : '';
  if (status) {
    params.push(status);
    conditions.push(`c.status = $${params.length}`);
  }
  const category = typeof opts.category === 'string' ? opts.category.trim() : '';
  if (category) {
    params.push(category);
    conditions.push(`UPPER(c.category) = UPPER($${params.length})`);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  return {
    sql: `SELECT ${HR_EXPENSE_CLAIM_COLUMNS}
${HR_EXPENSE_CLAIM_FROM}${where}
ORDER BY c.submitted_at DESC, c.id DESC
LIMIT 1000`,
    params,
  };
}

export const HR_EXPENSE_CLAIM_BY_ID_SQL = `SELECT ${HR_EXPENSE_CLAIM_COLUMNS}
${HR_EXPENSE_CLAIM_FROM}
WHERE c.id = $1`;

export const HR_EXPENSE_CLAIM_DECISION_LOOKUP_SQL = `SELECT id,
  employee_id AS "employeeId",
  branch_id AS "branchId",
  status
FROM hr_expense_claims
WHERE id = $1`;

export const HR_EXPENSE_CLAIM_INSERT_SQL = `INSERT INTO hr_expense_claims (
  id, employee_id, branch_id, category, amount, currency, ticket_code,
  description, receipt_attached
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
RETURNING id, status, submitted_at AS "submittedAt"`;

/** The status check is in the UPDATE: a second decision is a 409, not a rewrite. */
export const HR_EXPENSE_CLAIM_DECIDE_SQL = `UPDATE hr_expense_claims
SET status = $2,
    decided_at = now(),
    decided_by = $3,
    decision_note = $4
WHERE id = $1 AND status = 'SUBMITTED'
RETURNING id,
  status,
  decided_at AS "decidedAt",
  decided_by AS "decidedBy",
  decision_note AS "decisionNote"`;

/** Employee link resolved from the authenticated account for self-service paths. */
export const HR_EXPENSE_CLAIM_USER_EMPLOYEE_SQL = `SELECT e.id,
  e.employee_code AS "employeeCode",
  e.name,
  e.branch_id AS "branchId"
FROM employees e
WHERE e.user_id = $1
ORDER BY e.created_at
LIMIT 1`;
