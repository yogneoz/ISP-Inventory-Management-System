/**
 * P2-3 employee loan/advance ledger API.
 *
 * Loans and advances are branch-owned records. Every write locks the loan row
 * and checks the session branch scope; a repayment can never exceed the
 * outstanding balance, and a zero balance closes the loan.
 */
import crypto from 'crypto';
import type { Response } from 'express';
import {
  getPgConnected,
  permissionMatrix,
  pgPool,
  userPermissionOverrides,
  userPermissionSetGrants,
} from '../app';
import { effectivePermission } from '../services/permissionOverrides.service';
import { withTransaction } from '../db/transactions';
import { logAuditEvent } from '../services/audit.service';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { ApiError } from '../errors/ApiError';
import { EMPLOYEE_BY_ID_SQL } from '../models/payroll.repo';
import {
  buildEmployeeLoanListQuery,
  HR_EMPLOYEE_LOAN_BY_ID_SQL,
  HR_EMPLOYEE_LOAN_ENTRIES_SQL,
  HR_EMPLOYEE_LOAN_ENTRY_INSERT_SQL,
  HR_EMPLOYEE_LOAN_INSERT_SQL,
  HR_EMPLOYEE_LOAN_LOCK_BY_ID_SQL,
  HR_EMPLOYEE_LOAN_SET_BALANCE_SQL,
} from '../models/hrEmployeeLoans.repo';

const PERIOD_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function actorOf(req: any): string | null {
  const user = getUserFromReq(req);
  return user.email || user.name || null;
}

function requireDb(): void {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
}

function hasWrite(req: any): boolean {
  const user = req.user || getUserFromReq(req);
  return Boolean(
    effectivePermission(
      user,
      'hr-employee-manage',
      permissionMatrix,
      userPermissionOverrides,
      userPermissionSetGrants
    ) ||
      effectivePermission(
        user,
        'gl-payroll-manage',
        permissionMatrix,
        userPermissionOverrides,
        userPermissionSetGrants
      )
  );
}

function hasRead(req: any): boolean {
  const user = req.user || getUserFromReq(req);
  const grants = [
    'gl-view',
    'hr-employee-view',
    'hr-attendance-manage',
    'hr-employee-manage',
    'gl-payroll-manage',
  ];
  return grants.some((grant) =>
    effectivePermission(
      user,
      grant,
      permissionMatrix,
      userPermissionOverrides,
      userPermissionSetGrants
    )
  );
}

function requireRead(req: any): void {
  if (!hasRead(req)) {
    throw new ApiError(403, 'Employee loans require payroll or HR read permission.');
  }
}

function requireWrite(req: any): void {
  if (!hasWrite(req)) {
    throw new ApiError(403, 'Employee loans require the HR employee-manage permission.');
  }
}

interface LoanScope {
  branchId?: string;
  allowed: Set<string> | null;
  empty?: boolean;
}

function resolveScope(req: any, res: Response): LoanScope | null {
  const user = req.user;
  if (!user) {
    res.status(401).json({ message: 'Unauthorized: Authentication required' });
    return null;
  }
  const raw = text(req.query?.branchId ?? req.body?.branchId, 50);
  const allowed = allowedBranchScope(user);
  if (!allowed) {
    return { branchId: raw && raw !== 'ALL' ? raw : undefined, allowed: null };
  }
  if (allowed.size === 0) return { empty: true, allowed };
  if (raw === 'ALL') {
    res.status(403).json({ message: 'Forbidden: branch users cannot access all branches.' });
    return null;
  }
  if (raw && !allowed.has(raw)) {
    res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
    return null;
  }
  if (!raw) {
    if (allowed.size === 1) return { branchId: [...allowed][0], allowed };
    return { branchId: undefined, allowed };
  }
  return { branchId: raw, allowed };
}

function money(value: unknown): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function shapeLoan(row: any, entries?: any[]): any {
  const loan = {
    ...row,
    principalAmount: money(row.principalAmount),
    installmentAmount: money(row.installmentAmount),
    remainingBalance: money(row.remainingBalance),
  };
  if (!entries) return loan;
  return {
    ...loan,
    entries: entries.map((entry) => ({ ...entry, amount: money(entry.amount) })),
  };
}

async function loadEntries(clientOrPool: any, loanId: string): Promise<any[]> {
  return (await clientOrPool.query(HR_EMPLOYEE_LOAN_ENTRIES_SQL, [loanId])).rows;
}

/** GET /api/hr/employee-loans?branchId=&employeeId=&status=&kind= */
export async function get_hrEmployeeLoans(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const employeeId = text(req.query?.employeeId, 50) || null;
  const status = text(req.query?.status, 20) || null;
  if (status && !['ACTIVE', 'CLOSED', 'CANCELLED'].includes(status.toUpperCase())) {
    throw new ApiError(400, 'Status must be ACTIVE, CLOSED or CANCELLED.');
  }
  const kind = text(req.query?.kind, 20) || null;
  if (kind && !['LOAN', 'ADVANCE'].includes(kind.toUpperCase())) {
    throw new ApiError(400, 'Kind must be LOAN or ADVANCE.');
  }
  const { sql, params } = buildEmployeeLoanListQuery({
    branchId: scope.branchId ?? null,
    branchScope: scope.branchId ? null : scope.allowed ? [...scope.allowed] : null,
    employeeId,
    status,
    kind,
  });
  const rows = (await pgPool.query(sql, params)).rows;
  return res.json(rows.map((row: any) => shapeLoan(row)));
}

/** GET /api/hr/employee-loans/:id */
export async function get_hrEmployeeLoan(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(404, 'Employee loan not found.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A loan id is required.');
  const row = (await pgPool.query(HR_EMPLOYEE_LOAN_BY_ID_SQL, [id])).rows[0];
  if (!row) throw new ApiError(404, 'Employee loan not found.');
  if (scope.allowed && !scope.allowed.has(String(row.branchId))) {
    throw new ApiError(403, 'Forbidden: this loan belongs to another branch.');
  }
  const entries = await loadEntries(pgPool, id);
  return res.json(shapeLoan(row, entries));
}

/** POST /api/hr/employee-loans { employeeId, kind, principalAmount, installmentAmount, startPeriodKey, notes? } */
export async function post_hrEmployeeLoan(req: any, res: Response): Promise<any> {
  requireDb();
  requireWrite(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const employeeId = text(req.body?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee is required.');
  const kind = text(req.body?.kind, 10).toUpperCase() || 'LOAN';
  if (!['LOAN', 'ADVANCE'].includes(kind)) {
    throw new ApiError(400, 'Kind must be LOAN or ADVANCE.');
  }
  const principal = money(req.body?.principalAmount);
  if (!Number.isFinite(principal) || principal <= 0 || principal > 100000000) {
    throw new ApiError(400, 'Principal must be greater than zero and at most 100000000.');
  }
  const installment = money(req.body?.installmentAmount);
  if (!Number.isFinite(installment) || installment <= 0 || installment > principal) {
    throw new ApiError(400, 'Installment must be greater than zero and not more than the principal.');
  }
  const startPeriodKey = text(req.body?.startPeriodKey, 7);
  if (!PERIOD_RE.test(startPeriodKey)) {
    throw new ApiError(400, 'Start period must use YYYY-MM form.');
  }
  const notes = text(req.body?.notes, 500) || null;

  const created = await withTransaction(async (client) => {
    const employee = (await client.query(EMPLOYEE_BY_ID_SQL, [employeeId])).rows[0];
    if (!employee) throw new ApiError(404, 'Employee not found.');
    if (!employee.isActive) {
      throw new ApiError(400, `Employee ${employee.employeeCode} is inactive and cannot take a loan.`);
    }
    const branchId = String(employee.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
    }
    const id = `emp-loan-${crypto.randomUUID()}`;
    const loanNo = `HRLOAN-${startPeriodKey.replace('-', '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    await client.query(HR_EMPLOYEE_LOAN_INSERT_SQL, [
      id,
      loanNo,
      employeeId,
      branchId,
      kind,
      principal,
      installment,
      startPeriodKey,
      notes,
      actorOf(req),
    ]);
    await client.query(HR_EMPLOYEE_LOAN_ENTRY_INSERT_SQL, [
      `emp-loan-entry-${crypto.randomUUID()}`,
      id,
      branchId,
      'DISBURSEMENT',
      principal,
      startPeriodKey,
      null,
      notes,
      actorOf(req),
    ]);
    await logAuditEvent(
      req,
      'CREATE_HR_EMPLOYEE_LOAN',
      'ACCOUNTING',
      `Created ${kind} ${loanNo} for ${employee.employeeCode}: principal NPR ${principal.toFixed(2)}, installment NPR ${installment.toFixed(2)} from ${startPeriodKey}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_EMPLOYEE_LOAN_BY_ID_SQL, [id])).rows[0];
    const entries = await loadEntries(client, id);
    return shapeLoan(row, entries);
  });
  return res.status(201).json(created);
}

/** POST /api/hr/employee-loans/:id/repayments { amount, periodKey?, notes? } */
export async function post_hrEmployeeLoanRepayment(req: any, res: Response): Promise<any> {
  requireDb();
  requireWrite(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A loan id is required.');
  const amount = money(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'Repayment amount must be greater than zero.');
  }
  const rawPeriod = req.body?.periodKey === undefined ? null : text(req.body.periodKey, 7);
  if (rawPeriod && !PERIOD_RE.test(rawPeriod)) {
    throw new ApiError(400, 'Period must use YYYY-MM form.');
  }
  const notes = text(req.body?.notes, 500) || null;

  const repaid = await withTransaction(async (client) => {
    const loan = (await client.query(HR_EMPLOYEE_LOAN_LOCK_BY_ID_SQL, [id])).rows[0];
    if (!loan) throw new ApiError(404, 'Employee loan not found.');
    const branchId = String(loan.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this loan belongs to another branch.');
    }
    if (String(loan.status) !== 'ACTIVE') {
      throw new ApiError(409, `Only an ACTIVE loan can take a repayment (this one is ${loan.status}).`);
    }
    const remaining = money(loan.remainingBalance);
    if (amount > remaining) {
      throw new ApiError(
        400,
        `Repayment NPR ${amount.toFixed(2)} exceeds the remaining balance NPR ${remaining.toFixed(2)}.`
      );
    }
    const nextBalance = money(remaining - amount);
    const nextStatus = nextBalance <= 0 ? 'CLOSED' : 'ACTIVE';
    await client.query(HR_EMPLOYEE_LOAN_SET_BALANCE_SQL, [
      id,
      nextBalance,
      nextStatus,
      actorOf(req),
    ]);
    await client.query(HR_EMPLOYEE_LOAN_ENTRY_INSERT_SQL, [
      `emp-loan-entry-${crypto.randomUUID()}`,
      id,
      branchId,
      'REPAYMENT',
      amount,
      rawPeriod,
      null,
      notes,
      actorOf(req),
    ]);
    await logAuditEvent(
      req,
      'REPAY_HR_EMPLOYEE_LOAN',
      'ACCOUNTING',
      `Recorded repayment NPR ${amount.toFixed(2)} on ${loan.loanNo} for ${loan.employeeCode}; remaining NPR ${nextBalance.toFixed(2)}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_EMPLOYEE_LOAN_BY_ID_SQL, [id])).rows[0];
    const entries = await loadEntries(client, id);
    return shapeLoan(row, entries);
  });
  return res.json(repaid);
}
