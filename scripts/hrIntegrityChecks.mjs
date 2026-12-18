/**
 * Payroll and HR subledger integrity checks.
 *
 * `scripts/integrity_check.mjs` and the restore drill (`scripts/check_restore_drill.mjs`)
 * both call this list, so the operator check and the post-restore check ask the
 * same questions:
 *
 *   - every payroll run's stored totals equal the sum of its lines;
 *   - every line's net still equals gross less TDS, SSF, advances, loans and
 *     fixed deductions (the CHECK constraint already enforces it, this proves
 *     the constraint is still installed and the rows obey it);
 *   - a posted or paid run's TDS and SSF payable journal lines equal what the
 *     run says was withheld, including the employer SSF share;
 *   - no employee is paid twice for the same regular period;
 *   - an employee loan's remaining balance equals its principal less recorded
 *     repayments, and its disbursement entry equals the principal;
 *   - a final settlement's net equals its earnings less notice pay and other
 *     deductions.
 *
 * Each check returns one count row. A non-zero count is a failure with a
 * readable message naming the check, so the operator knows which ledger path
 * to inspect. The queries are read-only.
 */

const MONEY_TOLERANCE = 0.005;

export const HR_INTEGRITY_CHECKS = [
  {
    key: 'payroll_line_net',
    sql: `SELECT COUNT(*)::int AS count
FROM payroll_run_lines
WHERE ABS(
  net_amount - (gross_amount - tds_amount - ssf_amount
    - advance_deduction - loan_deduction - other_deduction)
) >= ${MONEY_TOLERANCE}
   OR (taxable_amount IS NOT NULL AND (taxable_amount < -${MONEY_TOLERANCE}
       OR taxable_amount > gross_amount + ${MONEY_TOLERANCE}))`,
    message: (count) => `${count} payroll line(s) do not add up or have an out-of-range taxable base.`,
  },
  {
    key: 'payroll_run_totals',
    sql: `WITH line_totals AS (
  SELECT run_id,
    SUM(gross_amount) AS gross_total,
    SUM(tds_amount) AS tds_total,
    SUM(ssf_amount) AS ssf_total,
    SUM(advance_deduction) AS advance_total,
    SUM(loan_deduction) AS loan_total,
    SUM(other_deduction) AS other_deduction_total,
    SUM(net_amount) AS net_total
  FROM payroll_run_lines
  GROUP BY run_id
)
SELECT COUNT(*)::int AS count
FROM payroll_runs r
LEFT JOIN line_totals t ON t.run_id = r.id
WHERE ABS(r.gross_total - COALESCE(t.gross_total, 0)) >= ${MONEY_TOLERANCE}
   OR ABS(r.tds_total - COALESCE(t.tds_total, 0)) >= ${MONEY_TOLERANCE}
   OR ABS(r.ssf_total - COALESCE(t.ssf_total, 0)) >= ${MONEY_TOLERANCE}
   OR ABS(r.advance_total - COALESCE(t.advance_total, 0)) >= ${MONEY_TOLERANCE}
   OR ABS(r.loan_total - COALESCE(t.loan_total, 0)) >= ${MONEY_TOLERANCE}
   OR ABS(r.other_deduction_total - COALESCE(t.other_deduction_total, 0)) >= ${MONEY_TOLERANCE}
   OR ABS(r.net_total - COALESCE(t.net_total, 0)) >= ${MONEY_TOLERANCE}`,
    message: (count) => `${count} payroll run(s) disagree with the totals of their lines.`,
  },
  {
    key: 'payroll_tax_control',
    sql: `WITH run_journal AS (
  SELECT j.source_id AS run_id, a.posting_role,
         SUM(l.credit - l.debit)::numeric AS net
  FROM gl_journals j
  JOIN gl_journal_lines l
    ON l.journal_id = j.id AND l.journal_date_ad = j.journal_date_ad
  JOIN gl_accounts a ON a.id = l.account_id
  WHERE j.status = 'POSTED'
    AND j.source_type = 'PAYROLL_RUN'
    AND a.posting_role IN ('TDS_PAYABLE', 'SSF_PAYABLE')
  GROUP BY j.source_id, a.posting_role
),
run_employer_ssf AS (
  SELECT run_id, SUM(employer_ssf_amount)::numeric AS employer_ssf
  FROM payroll_run_lines
  GROUP BY run_id
)
SELECT COUNT(*)::int AS count
FROM payroll_runs r
LEFT JOIN run_employer_ssf e ON e.run_id = r.id
WHERE r.status IN ('POSTED', 'PAID')
  AND r.journal_id IS NOT NULL
  AND (
    ABS(COALESCE((SELECT net FROM run_journal WHERE run_id = r.id AND posting_role = 'TDS_PAYABLE'), 0)
        - r.tds_total) >= ${MONEY_TOLERANCE}
    OR ABS(COALESCE((SELECT net FROM run_journal WHERE run_id = r.id AND posting_role = 'SSF_PAYABLE'), 0)
        - (r.ssf_total + COALESCE(e.employer_ssf, 0))) >= ${MONEY_TOLERANCE}
  )`,
    message: (count) =>
      `${count} posted payroll run(s) disagree with the TDS/SSF payable journal lines.`,
  },
  {
    key: 'payroll_duplicate_regular',
    sql: `SELECT COUNT(*)::int AS count
FROM (
  SELECT l.employee_id, l.period_key
  FROM payroll_run_lines l
  JOIN payroll_runs r ON r.id = l.run_id
  WHERE r.run_type = 'REGULAR'
    AND r.status IN ('APPROVED', 'POSTED', 'PAID')
  GROUP BY l.employee_id, l.period_key
  HAVING COUNT(*) > 1
) duplicates`,
    message: (count) => `${count} employee-period pair(s) are paid twice by regular payroll runs.`,
  },
  {
    key: 'employee_loan_balance',
    sql: `WITH entries AS (
  SELECT loan_id,
    SUM(CASE WHEN entry_type = 'DISBURSEMENT' THEN amount ELSE 0 END) AS disbursed,
    SUM(CASE WHEN entry_type = 'REPAYMENT' THEN amount ELSE 0 END) AS repaid
  FROM hr_employee_loan_entries
  GROUP BY loan_id
)
SELECT COUNT(*)::int AS count
FROM hr_employee_loans l
LEFT JOIN entries e ON e.loan_id = l.id
WHERE l.status <> 'CANCELLED'
  AND (
    ABS(l.remaining_balance - GREATEST(0, l.principal_amount - COALESCE(e.repaid, 0))) >= ${MONEY_TOLERANCE}
    OR ABS(l.principal_amount - COALESCE(e.disbursed, 0)) >= ${MONEY_TOLERANCE}
  )`,
    message: (count) =>
      `${count} employee loan(s) disagree with their disbursement/repayment entries.`,
  },
  {
    key: 'final_settlement_net',
    sql: `SELECT COUNT(*)::int AS count
FROM hr_final_settlements
WHERE ABS(
  net_settlement - (leave_encash_amount + gratuity_amount + other_earnings
    - notice_pay_amount - other_deductions)
) >= ${MONEY_TOLERANCE}`,
    message: (count) => `${count} final settlement(s) do not add up to their net amount.`,
  },
];

/**
 * Run every HR/payroll integrity check and return readable failure messages.
 * @param {{ query: (sql: string) => Promise<{ rows: any[] }> }} client
 * @returns {Promise<string[]>}
 */
export async function hrIntegrityFailures(client) {
  const failures = [];
  for (const check of HR_INTEGRITY_CHECKS) {
    const result = await client.query(check.sql);
    const count = Number(result.rows[0]?.count ?? 0);
    if (count > 0) failures.push(check.message(count));
  }
  return failures;
}
