/**
 * Payroll loan recovery: when a payroll run posts, each line's loan deduction
 * repays the employee's active loans in start-period order. The run, line,
 * loan balance and repayment entries commit in the posting transaction; the
 * partial unique index on (loan_id, payroll_run_id) blocks a duplicate entry.
 */
import crypto from 'crypto';
import type { AccountingClient } from './accounting.service';
import {
  HR_EMPLOYEE_ACTIVE_LOANS_FOR_EMPLOYEE_SQL,
  HR_EMPLOYEE_LOAN_ENTRY_INSERT_SQL,
  HR_EMPLOYEE_LOAN_SET_BALANCE_SQL,
} from '../models/hrEmployeeLoans.repo';

function money(value: unknown): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export async function applyPayrollLoanRecoveries(
  client: AccountingClient,
  input: {
    runId: string;
    runNo: string;
    branchId: string;
    periodKey: string;
    lines: Array<{ employeeId: string; loan: number | string }>;
    actor?: string | null;
  }
): Promise<{ entries: number; total: number }> {
  let entries = 0;
  let total = 0;
  for (const line of input.lines) {
    let left = money(line.loan);
    if (left <= 0) continue;
    const loans = (
      await client.query(HR_EMPLOYEE_ACTIVE_LOANS_FOR_EMPLOYEE_SQL, [
        input.branchId,
        line.employeeId,
        input.periodKey,
      ])
    ).rows as Array<{ id: string; remainingBalance: number | string }>;
    for (const loan of loans) {
      if (left <= 0) break;
      const remaining = money(loan.remainingBalance);
      if (remaining <= 0) continue;
      const applied = Math.min(left, remaining);
      const nextBalance = money(remaining - applied);
      const nextStatus = nextBalance <= 0 ? 'CLOSED' : 'ACTIVE';
      await client.query(HR_EMPLOYEE_LOAN_SET_BALANCE_SQL, [
        String(loan.id),
        nextBalance,
        nextStatus,
        input.actor ?? null,
      ]);
      await client.query(HR_EMPLOYEE_LOAN_ENTRY_INSERT_SQL, [
        `emp-loan-entry-${crypto.randomUUID()}`,
        String(loan.id),
        input.branchId,
        'REPAYMENT',
        applied,
        input.periodKey,
        input.runId,
        `Payroll recovery ${input.runNo}`,
        input.actor ?? null,
      ]);
      entries += 1;
      total += applied;
      left = money(left - applied);
    }
  }
  return { entries, total: money(total) };
}
