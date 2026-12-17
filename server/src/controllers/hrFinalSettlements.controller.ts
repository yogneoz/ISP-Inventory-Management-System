/**
 * P2-4 exit and final settlement API.
 *
 * The calculation is a pure function shared by preview and create:
 *   notice recovery = basic / 30 × notice shortfall days
 *   leave encashment = basic / 30 × encash days
 *   gratuity = basic × completed service years (one month basic per year)
 *   net = leave encashment + gratuity + other earnings − notice recovery − other deductions
 *
 * One live (DRAFT or FINALIZED) settlement exists per employee. Finalizing
 * locks the statement and is audited in the same transaction.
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
import { isAccountingDate } from '../services/accounting.service';
import { resolveBsDateForLedger } from '../utils/bsDate';
import { EMPLOYEE_BY_ID_SQL } from '../models/payroll.repo';
import {
  buildFinalSettlementListQuery,
  HR_FINAL_SETTLEMENT_BY_ID_SQL,
  HR_FINAL_SETTLEMENT_FINALIZE_SQL,
  HR_FINAL_SETTLEMENT_INSERT_SQL,
  HR_FINAL_SETTLEMENT_LIVE_FOR_EMPLOYEE_SQL,
  HR_FINAL_SETTLEMENT_LOCK_BY_ID_SQL,
} from '../models/hrFinalSettlements.repo';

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
    throw new ApiError(403, 'Final settlements require payroll or HR read permission.');
  }
}

function requireWrite(req: any): void {
  if (!hasWrite(req)) {
    throw new ApiError(403, 'Final settlements require the HR employee-manage permission.');
  }
}

interface SettlementScope {
  branchId?: string;
  allowed: Set<string> | null;
  empty?: boolean;
}

function resolveScope(req: any, res: Response): SettlementScope | null {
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

function integer(value: unknown, label: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ApiError(400, `${label} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function nonNegative(value: unknown, label: string): number {
  const parsed = money(value ?? 0);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100000000) {
    throw new ApiError(400, `${label} must be between 0 and 100000000.`);
  }
  return parsed;
}

function completedYears(joiningDateAD: string | null, separationDateAD: string): number {
  if (!joiningDateAD || !isAccountingDate(joiningDateAD)) return 0;
  const [jy, jm, jd] = joiningDateAD.slice(0, 10).split('-').map(Number);
  const [sy, sm, sd] = separationDateAD.slice(0, 10).split('-').map(Number);
  let years = sy - jy;
  if (sm < jm || (sm === jm && sd < jd)) years -= 1;
  return Math.max(0, years);
}

interface SettlementInput {
  employeeId: string;
  separationDateAD: string;
  basicMonthly: number;
  noticeDaysRequired: number;
  noticeDaysServed: number;
  leaveEncashDays: number;
  otherEarnings: number;
  otherDeductions: number;
  notes: string | null;
}

function parseInput(body: any): SettlementInput {
  const employeeId = text(body?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee is required.');
  const separationDateAD = text(body?.separationDateAD, 10);
  if (!separationDateAD || !isAccountingDate(separationDateAD)) {
    throw new ApiError(400, 'Separation date must be a real date in YYYY-MM-DD form.');
  }
  const basicMonthly = money(body?.basicMonthly);
  if (!Number.isFinite(basicMonthly) || basicMonthly <= 0 || basicMonthly > 100000000) {
    throw new ApiError(400, 'Basic monthly salary must be greater than zero and at most 100000000.');
  }
  const noticeDaysRequired = integer(body?.noticeDaysRequired ?? 30, 'Notice days required', 0, 180);
  const noticeDaysServed = integer(body?.noticeDaysServed ?? 0, 'Notice days served', 0, 365);
  const leaveDaysRaw = money(body?.leaveEncashDays ?? 0);
  if (!Number.isFinite(leaveDaysRaw) || leaveDaysRaw < 0 || leaveDaysRaw > 366) {
    throw new ApiError(400, 'Leave encashment days must be between 0 and 366.');
  }
  const otherEarnings = nonNegative(body?.otherEarnings, 'Other earnings');
  const otherDeductions = nonNegative(body?.otherDeductions, 'Other deductions');
  return {
    employeeId,
    separationDateAD,
    basicMonthly,
    noticeDaysRequired,
    noticeDaysServed,
    leaveEncashDays: leaveDaysRaw,
    otherEarnings,
    otherDeductions,
    notes: text(body?.notes, 500) || null,
  };
}

function computeSettlement(input: SettlementInput, joiningDateAD: string | null) {
  if (joiningDateAD && isAccountingDate(joiningDateAD) && input.separationDateAD < joiningDateAD) {
    throw new ApiError(400, 'Separation date must not be before the joining date.');
  }
  const serviceYears = completedYears(joiningDateAD, input.separationDateAD);
  const shortfallDays = Math.max(0, input.noticeDaysRequired - input.noticeDaysServed);
  const dailyBasic = input.basicMonthly / 30;
  const noticePayAmount = money(dailyBasic * shortfallDays);
  const leaveEncashAmount = money(dailyBasic * input.leaveEncashDays);
  const gratuityAmount = money(input.basicMonthly * serviceYears);
  const netSettlement = money(
    leaveEncashAmount +
      gratuityAmount +
      input.otherEarnings -
      noticePayAmount -
      input.otherDeductions
  );
  return {
    joiningDateAD: joiningDateAD ?? null,
    serviceYears,
    noticeShortfallDays: shortfallDays,
    noticePayAmount,
    leaveEncashAmount,
    gratuityAmount,
    netSettlement,
  };
}

function shapeSettlement(row: any): any {
  return {
    ...row,
    serviceYears: Number(row.serviceYears ?? 0),
    basicMonthly: money(row.basicMonthly),
    noticeDaysRequired: Number(row.noticeDaysRequired ?? 0),
    noticeDaysServed: Number(row.noticeDaysServed ?? 0),
    noticeShortfallDays: Number(row.noticeShortfallDays ?? 0),
    noticePayAmount: money(row.noticePayAmount),
    leaveEncashDays: Number(row.leaveEncashDays ?? 0),
    leaveEncashAmount: money(row.leaveEncashAmount),
    gratuityAmount: money(row.gratuityAmount),
    otherEarnings: money(row.otherEarnings),
    otherDeductions: money(row.otherDeductions),
    netSettlement: money(row.netSettlement),
  };
}

async function loadEmployeeForWrite(client: any, scope: SettlementScope, employeeId: string) {
  const employee = (await client.query(EMPLOYEE_BY_ID_SQL, [employeeId])).rows[0];
  if (!employee) throw new ApiError(404, 'Employee not found.');
  const branchId = String(employee.branchId);
  if (scope.allowed && !scope.allowed.has(branchId)) {
    throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
  }
  return employee;
}

/** POST /api/hr/final-settlements/preview — calculate without saving. */
export async function post_hrFinalSettlementPreview(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const input = parseInput(req.body);
  const employee = (await pgPool.query(EMPLOYEE_BY_ID_SQL, [input.employeeId])).rows[0];
  if (!employee) throw new ApiError(404, 'Employee not found.');
  if (scope.allowed && !scope.allowed.has(String(employee.branchId))) {
    throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
  }
  const computed = computeSettlement(input, employee.joiningDateAD ?? null);
  return res.json({
    employeeId: input.employeeId,
    employeeCode: employee.employeeCode,
    employeeName: employee.name,
    separationDateAD: input.separationDateAD,
    basicMonthly: input.basicMonthly,
    noticeDaysRequired: input.noticeDaysRequired,
    noticeDaysServed: input.noticeDaysServed,
    leaveEncashDays: input.leaveEncashDays,
    otherEarnings: input.otherEarnings,
    otherDeductions: input.otherDeductions,
    ...computed,
  });
}

/** GET /api/hr/final-settlements?branchId=&employeeId=&status= */
export async function get_hrFinalSettlements(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const employeeId = text(req.query?.employeeId, 50) || null;
  const status = text(req.query?.status, 20) || null;
  if (status && !['DRAFT', 'FINALIZED', 'CANCELLED'].includes(status.toUpperCase())) {
    throw new ApiError(400, 'Status must be DRAFT, FINALIZED or CANCELLED.');
  }
  const { sql, params } = buildFinalSettlementListQuery({
    branchId: scope.branchId ?? null,
    branchScope: scope.branchId ? null : scope.allowed ? [...scope.allowed] : null,
    employeeId,
    status,
  });
  const rows = (await pgPool.query(sql, params)).rows;
  return res.json(rows.map(shapeSettlement));
}

/** GET /api/hr/final-settlements/:id */
export async function get_hrFinalSettlement(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(404, 'Final settlement not found.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A settlement id is required.');
  const row = (await pgPool.query(HR_FINAL_SETTLEMENT_BY_ID_SQL, [id])).rows[0];
  if (!row) throw new ApiError(404, 'Final settlement not found.');
  if (scope.allowed && !scope.allowed.has(String(row.branchId))) {
    throw new ApiError(403, 'Forbidden: this settlement belongs to another branch.');
  }
  return res.json(shapeSettlement(row));
}

/** POST /api/hr/final-settlements — create a DRAFT full-and-final statement. */
export async function post_hrFinalSettlement(req: any, res: Response): Promise<any> {
  requireDb();
  requireWrite(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const input = parseInput(req.body);
  const created = await withTransaction(async (client) => {
    const employee = await loadEmployeeForWrite(client, scope, input.employeeId);
    const branchId = String(employee.branchId);
    const existing = (
      await client.query(HR_FINAL_SETTLEMENT_LIVE_FOR_EMPLOYEE_SQL, [input.employeeId])
    ).rows[0];
    if (existing) {
      throw new ApiError(
        409,
        `Employee ${employee.employeeCode} already has a ${existing.status} final settlement (${existing.settlementNo}).`
      );
    }
    const computed = computeSettlement(input, employee.joiningDateAD ?? null);
    const separationDateBS = await resolveBsDateForLedger(input.separationDateAD, client);
    const joiningDateBS = computed.joiningDateAD
      ? await resolveBsDateForLedger(computed.joiningDateAD, client)
      : null;
    const id = `final-settle-${crypto.randomUUID()}`;
    const settlementNo = `FNS-${input.separationDateAD.slice(0, 7).replace('-', '')}-${crypto
      .randomUUID()
      .slice(0, 6)
      .toUpperCase()}`;
    await client.query(HR_FINAL_SETTLEMENT_INSERT_SQL, [
      id,
      settlementNo,
      input.employeeId,
      branchId,
      input.separationDateAD,
      separationDateBS,
      computed.joiningDateAD,
      joiningDateBS,
      computed.serviceYears,
      input.basicMonthly,
      input.noticeDaysRequired,
      input.noticeDaysServed,
      computed.noticeShortfallDays,
      computed.noticePayAmount,
      input.leaveEncashDays,
      computed.leaveEncashAmount,
      computed.gratuityAmount,
      input.otherEarnings,
      input.otherDeductions,
      computed.netSettlement,
      input.notes,
      actorOf(req),
    ]);
    await logAuditEvent(
      req,
      'CREATE_HR_FINAL_SETTLEMENT',
      'ACCOUNTING',
      `Created draft final settlement ${settlementNo} for ${employee.employeeCode}: net NPR ${computed.netSettlement.toFixed(2)}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_FINAL_SETTLEMENT_BY_ID_SQL, [id])).rows[0];
    return shapeSettlement(row);
  });
  return res.status(201).json(created);
}

/** POST /api/hr/final-settlements/:id/finalize */
export async function post_hrFinalSettlementFinalize(req: any, res: Response): Promise<any> {
  requireDb();
  requireWrite(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A settlement id is required.');
  const finalized = await withTransaction(async (client) => {
    const existing = (await client.query(HR_FINAL_SETTLEMENT_LOCK_BY_ID_SQL, [id])).rows[0];
    if (!existing) throw new ApiError(404, 'Final settlement not found.');
    const branchId = String(existing.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this settlement belongs to another branch.');
    }
    if (String(existing.status) !== 'DRAFT') {
      throw new ApiError(
        409,
        `Only a DRAFT settlement can be finalized (this one is ${existing.status}).`
      );
    }
    await client.query(HR_FINAL_SETTLEMENT_FINALIZE_SQL, [id, actorOf(req)]);
    await logAuditEvent(
      req,
      'FINALIZE_HR_FINAL_SETTLEMENT',
      'ACCOUNTING',
      `Finalized final settlement ${existing.settlementNo} for ${existing.employeeCode}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_FINAL_SETTLEMENT_BY_ID_SQL, [id])).rows[0];
    return shapeSettlement(row);
  });
  return res.json(finalized);
}
