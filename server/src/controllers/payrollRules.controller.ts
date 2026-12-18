/**
 * P2-2 payroll rules API: branch payroll policy (proration basis, overtime
 * policy) and scheduled bonus/arrears items.
 *
 * Every read and write resolves the branch from the session scope; a branch
 * account can never read or write another branch's policy or schedule.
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
import { BRANCH_EXISTS_SQL } from '../models/accounting.repo';
import { EMPLOYEE_BY_ID_SQL } from '../models/payroll.repo';
import {
  buildPayrollScheduleListQuery,
  HR_PAYROLL_POLICY_BY_BRANCH_SQL,
  HR_PAYROLL_POLICY_UPSERT_SQL,
  HR_PAYROLL_SCHEDULE_BY_ID_FOR_UPDATE_SQL,
  HR_PAYROLL_SCHEDULE_BY_ID_SQL,
  HR_PAYROLL_SCHEDULE_CANCEL_SQL,
  HR_PAYROLL_SCHEDULE_INSERT_SQL,
} from '../models/payrollRules.repo';

export const PRORATION_BASES = ['CALENDAR_DAYS', 'WORKING_DAYS', 'FIXED_30'] as const;
export type ProrationBasis = (typeof PRORATION_BASES)[number];

export interface PayrollPolicy {
  branchId: string;
  prorationBasis: ProrationBasis;
  overtimeEnabled: boolean;
  overtimeMultiplier: number;
  overtimeCapHours: number | null;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export const DEFAULT_PAYROLL_POLICY = {
  prorationBasis: 'CALENDAR_DAYS' as ProrationBasis,
  overtimeEnabled: true,
  overtimeMultiplier: 1,
  overtimeCapHours: null as number | null,
};

function holdsPermission(req: any, operation: string): boolean {
  const user = req.user || getUserFromReq(req);
  return effectivePermission(
    user,
    operation,
    permissionMatrix,
    userPermissionOverrides,
    userPermissionSetGrants
  );
}

function requirePolicyRead(req: any): void {
  for (const operation of [
    'gl-view',
    'hr-employee-view',
    'hr-attendance-manage',
    'hr-employee-manage',
    'gl-payroll-manage',
  ]) {
    if (holdsPermission(req, operation)) return;
  }
  throw new ApiError(403, 'Payroll rules reads require an HR or payroll view permission.');
}

function requirePolicyWrite(req: any): void {
  if (!holdsPermission(req, 'hr-employee-manage') && !holdsPermission(req, 'gl-payroll-manage')) {
    throw new ApiError(
      403,
      'Payroll rules writes require the HR employee-manage or payroll-manage permission.'
    );
  }
}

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

interface PolicyScope {
  branchId?: string;
  allowed: Set<string> | null;
  empty?: boolean;
}

function resolvePolicyScope(req: any, res: Response): PolicyScope | null {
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

function policyForBranch(branchId: string, row?: any): PayrollPolicy {
  if (!row) {
    return { branchId, ...DEFAULT_PAYROLL_POLICY, updatedBy: null, updatedAt: null };
  }
  return {
    branchId,
    prorationBasis: PRORATION_BASES.includes(row.prorationBasis)
      ? (row.prorationBasis as ProrationBasis)
      : DEFAULT_PAYROLL_POLICY.prorationBasis,
    overtimeEnabled: Boolean(row.overtimeEnabled),
    overtimeMultiplier: Number(row.overtimeMultiplier ?? DEFAULT_PAYROLL_POLICY.overtimeMultiplier),
    overtimeCapHours:
      row.overtimeCapHours === null || row.overtimeCapHours === undefined
        ? null
        : Number(row.overtimeCapHours),
    updatedBy: row.updatedBy ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

function parseProrationBasis(value: unknown): ProrationBasis {
  const raw = text(value, 30).toUpperCase();
  if (!PRORATION_BASES.includes(raw as ProrationBasis)) {
    throw new ApiError(400, 'Proration basis must be CALENDAR_DAYS, WORKING_DAYS or FIXED_30.');
  }
  return raw as ProrationBasis;
}

function parseOvertimeEnabled(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new ApiError(400, 'Overtime enabled must be true or false.');
  }
  return value;
}

function parseOvertimeMultiplier(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10) {
    throw new ApiError(400, 'Overtime multiplier must be between 0 and 10.');
  }
  return Math.round(parsed * 1000) / 1000;
}

function parseOvertimeCap(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 744) {
    throw new ApiError(400, 'Monthly overtime cap must be between 0 and 744 hours, or blank for no cap.');
  }
  return Math.round(parsed * 100) / 100;
}

/** GET /api/hr/payroll-policy?branchId= */
export async function get_hrPayrollPolicy(req: any, res: Response): Promise<any> {
  requireDb();
  requirePolicyRead(req);
  const scope = resolvePolicyScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json(null);
  const branchId = scope.branchId;
  if (!branchId) throw new ApiError(400, 'Name the branch whose payroll policy should be read.');
  if (scope.allowed && !scope.allowed.has(branchId)) {
    throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
  }
  const row = (await pgPool.query(HR_PAYROLL_POLICY_BY_BRANCH_SQL, [branchId])).rows[0];
  return res.json(policyForBranch(branchId, row));
}

/** PUT /api/hr/payroll-policy { branchId, prorationBasis, overtimeEnabled, overtimeMultiplier, overtimeCapHours } */
export async function put_hrPayrollPolicy(req: any, res: Response): Promise<any> {
  requireDb();
  requirePolicyWrite(req);
  const scope = resolvePolicyScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const branchId = scope.branchId;
  if (!branchId) throw new ApiError(400, 'Name the branch whose payroll policy should be saved.');

  const saved = await withTransaction(async (client) => {
    if (!(await client.query(BRANCH_EXISTS_SQL, [branchId])).rows[0]) {
      throw new ApiError(400, `Branch ${branchId} does not exist.`);
    }
    const existingRow = (
      await client.query(HR_PAYROLL_POLICY_BY_BRANCH_SQL, [branchId])
    ).rows[0];
    const existing = policyForBranch(branchId, existingRow);
    const prorationBasis =
      req.body?.prorationBasis === undefined
        ? existing.prorationBasis
        : parseProrationBasis(req.body?.prorationBasis);
    const overtimeEnabled =
      req.body?.overtimeEnabled === undefined
        ? existing.overtimeEnabled
        : parseOvertimeEnabled(req.body?.overtimeEnabled);
    const overtimeMultiplier =
      req.body?.overtimeMultiplier === undefined
        ? existing.overtimeMultiplier
        : parseOvertimeMultiplier(req.body?.overtimeMultiplier);
    const overtimeCapHours =
      req.body?.overtimeCapHours === undefined
        ? existing.overtimeCapHours
        : parseOvertimeCap(req.body?.overtimeCapHours);
    const row = (
      await client.query(HR_PAYROLL_POLICY_UPSERT_SQL, [
        branchId,
        prorationBasis,
        overtimeEnabled,
        overtimeMultiplier,
        overtimeCapHours,
        actorOf(req),
      ])
    ).rows[0];
    await logAuditEvent(
      req,
      'SAVE_HR_PAYROLL_POLICY',
      'ACCOUNTING',
      `Saved payroll policy for ${branchId}: proration ${prorationBasis}, overtime ${
        overtimeEnabled ? `x${overtimeMultiplier}` : 'off'
      }${overtimeCapHours === null ? '' : `, cap ${overtimeCapHours}h`}.`,
      branchId,
      client
    );
    return policyForBranch(branchId, row);
  });
  return res.json(saved);
}

/** GET /api/hr/payroll-schedules?branchId=&periodKey=&employeeId=&status= */
export async function get_hrPayrollSchedules(req: any, res: Response): Promise<any> {
  requireDb();
  requirePolicyRead(req);
  const scope = resolvePolicyScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const rawPeriod = text(req.query?.periodKey, 7);
  if (rawPeriod && !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(rawPeriod)) {
    throw new ApiError(400, 'Period must use YYYY-MM form.');
  }
  const employeeId = text(req.query?.employeeId, 50) || null;
  const status = text(req.query?.status, 20) || null;
  if (status && !['PENDING', 'APPLIED', 'CANCELLED'].includes(status.toUpperCase())) {
    throw new ApiError(400, 'Status must be PENDING, APPLIED or CANCELLED.');
  }
  const { sql, params } = buildPayrollScheduleListQuery({
    branchId: scope.branchId ?? null,
    branchScope: scope.branchId ? null : scope.allowed ? [...scope.allowed] : null,
    periodKey: rawPeriod || null,
    employeeId,
    status,
  });
  const rows = (await pgPool.query(sql, params)).rows;
  return res.json(rows.map((row: any) => ({ ...row, amount: Number(row.amount ?? 0) })));
}

/** POST /api/hr/payroll-schedules { employeeId, kind, amount, targetPeriodKey, notes? } */
export async function post_hrPayrollSchedule(req: any, res: Response): Promise<any> {
  requireDb();
  requirePolicyWrite(req);
  const scope = resolvePolicyScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const employeeId = text(req.body?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee is required.');
  const kind = text(req.body?.kind, 10).toUpperCase();
  if (!['BONUS', 'ARREARS'].includes(kind)) {
    throw new ApiError(400, 'Schedule kind must be BONUS or ARREARS.');
  }
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
    throw new ApiError(400, 'Schedule amount must be greater than zero and at most 100000000.');
  }
  const targetPeriodKey = text(req.body?.targetPeriodKey, 7);
  if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(targetPeriodKey)) {
    throw new ApiError(400, 'Target period must use YYYY-MM form.');
  }
  const notes = text(req.body?.notes, 500) || null;

  const created = await withTransaction(async (client) => {
    const employee = (await client.query(EMPLOYEE_BY_ID_SQL, [employeeId])).rows[0];
    if (!employee) throw new ApiError(404, 'Employee not found.');
    if (!employee.isActive) {
      throw new ApiError(400, `Employee ${employee.employeeCode} is inactive and cannot be scheduled.`);
    }
    const branchId = String(employee.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
    }
    const id = `pay-sched-${crypto.randomUUID()}`;
    await client.query(HR_PAYROLL_SCHEDULE_INSERT_SQL, [
      id,
      employeeId,
      branchId,
      kind,
      Math.round(amount * 100) / 100,
      targetPeriodKey,
      notes,
      actorOf(req),
    ]);
    const row = (
      await client.query(HR_PAYROLL_SCHEDULE_BY_ID_SQL, [id])
    ).rows[0];
    await logAuditEvent(
      req,
      'CREATE_HR_PAYROLL_SCHEDULE',
      'ACCOUNTING',
      `Scheduled ${kind} NPR ${Number(row.amount).toFixed(2)} for ${employee.employeeCode} in ${targetPeriodKey}.`,
      branchId,
      client
    );
    return { ...row, amount: Number(row.amount ?? 0) };
  });
  return res.status(201).json(created);
}

/** DELETE /api/hr/payroll-schedules/:id — cancel a PENDING schedule. */
export async function delete_hrPayrollSchedule(req: any, res: Response): Promise<any> {
  requireDb();
  requirePolicyWrite(req);
  const scope = resolvePolicyScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A schedule id is required.');

  const cancelled = await withTransaction(async (client) => {
    const existing = (
      await client.query(HR_PAYROLL_SCHEDULE_BY_ID_FOR_UPDATE_SQL, [id])
    ).rows[0];
    if (!existing) throw new ApiError(404, 'Payroll schedule not found.');
    if (scope.allowed && !scope.allowed.has(String(existing.branchId))) {
      throw new ApiError(403, 'Forbidden: this schedule belongs to another branch.');
    }
    if (String(existing.status) !== 'PENDING') {
      throw new ApiError(
        409,
        `Only a PENDING payroll schedule can be cancelled (this one is ${existing.status}).`
      );
    }
    await client.query(HR_PAYROLL_SCHEDULE_CANCEL_SQL, [id, actorOf(req)]);
    const row = (await client.query(HR_PAYROLL_SCHEDULE_BY_ID_SQL, [id])).rows[0];
    await logAuditEvent(
      req,
      'CANCEL_HR_PAYROLL_SCHEDULE',
      'ACCOUNTING',
      `Cancelled ${existing.kind} schedule ${id} for ${existing.employeeCode} in ${existing.targetPeriodKey}.`,
      String(existing.branchId),
      client
    );
    return { ...row, amount: Number(row.amount ?? 0) };
  });
  return res.json(cancelled);
}
