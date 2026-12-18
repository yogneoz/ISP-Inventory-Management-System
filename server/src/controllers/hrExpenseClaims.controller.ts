/**
 * P2-12 HR expense claims web API.
 *
 * Claims are submitted for an employee in the caller's branch, start as
 * SUBMITTED, and get one decision (APPROVED or REJECTED). An approval queues
 * the accounting-outbox posting in the same transaction; a rejection cancels
 * it. The earlier mobile self-service endpoint stays in place.
 *
 * Self-service accounts may submit their own claim and decide a colleague's
 * claim only through an active `approve.expense` delegation. Nobody can decide
 * their own claim, and branch scope is checked on every read and write.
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
import {
  cancelExpenseClaimPosting,
  enqueueExpenseClaimOutbox,
  queueExpenseClaimPosting,
} from '../services/accountingOutbox.service';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { ApiError } from '../errors/ApiError';
import { EMPLOYEE_BY_ID_SQL } from '../models/payroll.repo';
import { APPROVAL_DELEGATION_COVERS_SQL } from '../models/approvalInbox.repo';
import {
  buildExpenseClaimListQuery,
  HR_EXPENSE_CLAIM_BY_ID_SQL,
  HR_EXPENSE_CLAIM_DECIDE_SQL,
  HR_EXPENSE_CLAIM_DECISION_LOOKUP_SQL,
  HR_EXPENSE_CLAIM_INSERT_SQL,
  HR_EXPENSE_CLAIM_USER_EMPLOYEE_SQL,
} from '../models/hrExpenseClaims.repo';

const CLAIM_STATUSES = ['SUBMITTED', 'APPROVED', 'REJECTED', 'PAID'] as const;
const CURRENCY_RE = /^[A-Z]{3}$/;

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function optionalText(value: unknown, max: number): string | null {
  return text(value, max) || null;
}

function actorOf(req: any): string | null {
  const user = getUserFromReq(req);
  return user.email || user.name || null;
}

function requireDb(): void {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
}

function hasSalaryWrite(req: any): boolean {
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
  const grants = ['hr-employee-view', 'hr-employee-manage', 'gl-payroll-manage'];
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

function hasSelfService(req: any): boolean {
  const user = req.user || getUserFromReq(req);
  return effectivePermission(
    user,
    'hr-self-service',
    permissionMatrix,
    userPermissionOverrides,
    userPermissionSetGrants
  );
}

function requireRead(req: any): void {
  if (!hasRead(req)) {
    throw new ApiError(403, 'Expense claims require the HR employee view permission.');
  }
}

interface ClaimScope {
  branchId?: string;
  allowed: Set<string> | null;
  empty?: boolean;
}

function resolveScope(req: any, res: Response): ClaimScope | null {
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

function shapeClaim(row: any): any {
  return {
    ...row,
    amount: money(row.amount),
    receiptAttached: Boolean(row.receiptAttached),
    accountingOutboxStatus: row.accountingOutboxStatus || null,
    journalNo: row.journalNo || null,
  };
}

async function linkedEmployee(req: any): Promise<any | null> {
  const user = req.user || getUserFromReq(req);
  const userId = String(user?.id || '');
  if (!userId) return null;
  return (await pgPool.query(HR_EXPENSE_CLAIM_USER_EMPLOYEE_SQL, [userId])).rows[0] || null;
}

/** GET /api/hr/expense-claims?branchId=&employeeId=&status=&category= */
export async function get_hrExpenseClaims(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const employeeId = text(req.query?.employeeId, 50) || null;
  const status = text(req.query?.status, 20) || null;
  if (status && !(CLAIM_STATUSES as readonly string[]).includes(status.toUpperCase())) {
    throw new ApiError(400, `Status must be one of ${CLAIM_STATUSES.join(', ')}.`);
  }
  const category = text(req.query?.category, 60) || null;
  const { sql, params } = buildExpenseClaimListQuery({
    branchId: scope.branchId ?? null,
    branchScope: scope.branchId ? null : scope.allowed ? [...scope.allowed] : null,
    employeeId,
    status,
    category,
  });
  const rows = (await pgPool.query(sql, params)).rows;
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(rows.map((row: any) => shapeClaim(row)));
}

/** POST /api/hr/expense-claims — submits a new claim (status SUBMITTED). */
export async function post_hrExpenseClaim(req: any, res: Response): Promise<any> {
  requireDb();
  if (!hasSalaryWrite(req) && !hasSelfService(req)) {
    throw new ApiError(403, 'Expense claims require the HR employee manage permission.');
  }
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');

  const managerWrite = hasSalaryWrite(req);
  const linked = managerWrite ? null : await linkedEmployee(req);
  const suppliedEmployee = text(req.body?.employeeId, 50);
  let employeeId = suppliedEmployee;
  if (!managerWrite) {
    if (!linked) {
      throw new ApiError(403, 'Self-service expense claims need an employee record linked to this account.');
    }
    if (suppliedEmployee && suppliedEmployee !== String(linked.id)) {
      throw new ApiError(403, 'A self-service claim always belongs to the signed-in employee.');
    }
    employeeId = String(linked.id);
  }
  if (!employeeId) throw new ApiError(400, 'An employee is required.');

  const category = text(req.body?.category, 60).toUpperCase() || 'GENERAL';
  const rawAmount = Number(req.body?.amount);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    throw new ApiError(400, 'Amount must be a positive number.');
  }
  const amount = Math.round(rawAmount * 100) / 100;
  if (amount <= 0 || amount > 100000000) {
    throw new ApiError(400, 'Amount must be between 0 and 100000000.');
  }
  const currency = (text(req.body?.currency, 3).toUpperCase() || 'NPR');
  if (!CURRENCY_RE.test(currency)) {
    throw new ApiError(400, 'Currency must be a 3-letter code.');
  }
  const ticketCode = optionalText(req.body?.ticketCode, 60);
  const description = text(req.body?.description, 500);
  const receiptAttached = Boolean(req.body?.receiptAttached);

  const created = await withTransaction(async (client) => {
    const employee = (await client.query(EMPLOYEE_BY_ID_SQL, [employeeId])).rows[0];
    if (!employee) throw new ApiError(404, 'Employee not found.');
    const branchId = String(employee.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
    }
    const id = `hr-claim-${crypto.randomUUID()}`;
    await client.query(HR_EXPENSE_CLAIM_INSERT_SQL, [
      id,
      employeeId,
      branchId,
      category,
      amount,
      currency,
      ticketCode,
      description,
      receiptAttached,
    ]);
    await enqueueExpenseClaimOutbox(client, {
      claimId: id,
      employeeId,
      employeeName: employee.name || null,
      branchId,
      amount,
      currency,
      category,
      description: description || null,
    });
    await logAuditEvent(
      req,
      'CREATE_HR_EXPENSE_CLAIM',
      'ACCOUNTING',
      `Submitted expense claim ${category} for ${employee.employeeCode}: ${currency} ${amount.toFixed(2)}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_EXPENSE_CLAIM_BY_ID_SQL, [id])).rows[0];
    return shapeClaim(row);
  });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(201).json(created);
}

async function decideExpenseClaim(req: any, res: Response, approve: boolean): Promise<any> {
  requireDb();
  const managerWrite = hasSalaryWrite(req);
  if (!managerWrite && !hasSelfService(req)) {
    throw new ApiError(403, 'Expense claims require the HR employee manage permission.');
  }
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'An expense claim id is required.');
  const note = optionalText(req.body?.note, 500);

  const claim = (await pgPool.query(HR_EXPENSE_CLAIM_DECISION_LOOKUP_SQL, [id])).rows[0];
  if (!claim) throw new ApiError(404, 'Expense claim not found.');
  const claimBranchId = String(claim.branchId);
  if (scope.allowed && !scope.allowed.has(claimBranchId)) {
    throw new ApiError(403, 'Forbidden: this expense claim belongs to another branch.');
  }
  const linked = await linkedEmployee(req);
  if (linked && String(linked.id) === String(claim.employeeId)) {
    throw new ApiError(403, 'Forbidden: nobody may approve their own claim.');
  }
  let delegation: any | null = null;
  if (!managerWrite) {
    if (!linked) {
      throw new ApiError(
        403,
        "Forbidden: approving needs 'hr-employee-manage' or an active delegation for approve.expense."
      );
    }
    if (String(linked.branchId) !== claimBranchId) {
      throw new ApiError(403, 'Forbidden: this expense claim belongs to another branch.');
    }
    delegation = (
      await pgPool.query(APPROVAL_DELEGATION_COVERS_SQL, [String(linked.id), 'approve.expense'])
    ).rows[0];
    if (!delegation) {
      throw new ApiError(
        403,
        "Forbidden: approving needs 'hr-employee-manage' or an active delegation for approve.expense."
      );
    }
  }
  if (String(claim.status) !== 'SUBMITTED') {
    throw new ApiError(409, 'This claim was already decided.');
  }

  const decision = await withTransaction(async (client) => {
    const decided = (
      await client.query(HR_EXPENSE_CLAIM_DECIDE_SQL, [
        id,
        approve ? 'APPROVED' : 'REJECTED',
        actorOf(req),
        note,
      ])
    ).rows[0];
    if (!decided) return null;
    const outboxStatus = approve
      ? await queueExpenseClaimPosting(client, id)
      : await cancelExpenseClaimPosting(client, id);
    return { decided, outboxStatus };
  });
  if (!decision) throw new ApiError(409, 'This claim was already decided.');
  const { decided, outboxStatus } = decision;
  await logAuditEvent(
    req,
    'DECIDE_HR_EXPENSE_CLAIM',
    'ACCOUNTING',
    `${approve ? 'Approved' : 'Rejected'} expense claim ${id} (${delegation ? `delegated from ${delegation.delegatorEmployeeId}` : 'own authority'})`,
    claimBranchId
  );
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    id: decided.id,
    status: decided.status,
    accountingOutboxStatus: outboxStatus,
    decidedAt: decided.decidedAt,
    decidedBy: decided.decidedBy,
    decisionNote: decided.decisionNote ?? note,
    delegated: Boolean(delegation),
  });
}

/** POST /api/hr/expense-claims/:id/approve { note? } */
export async function post_hrExpenseClaimApprove(req: any, res: Response): Promise<any> {
  return decideExpenseClaim(req, res, true);
}

/** POST /api/hr/expense-claims/:id/reject { note? } */
export async function post_hrExpenseClaimReject(req: any, res: Response): Promise<any> {
  return decideExpenseClaim(req, res, false);
}
