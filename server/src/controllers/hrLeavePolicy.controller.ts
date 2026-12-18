/**
 * P2-1 leave policy engine: monthly accrual, year-end carry-forward,
 * encashment and approval delegation.
 *
 * Reads use the HR view surface; every write uses the attendance-manage gate
 * (or the legacy payroll grant) and repeats the check here. Accrual and
 * carry-forward runs are transaction-scoped and audited with one summary row.
 * Encashment spends the same remaining balance the approval check uses, under
 * the per-employee advisory lock, so two writes cannot overspend.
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
import {
  HR_ATTENDANCE_EMPLOYEE_BY_ID_SQL,
  HR_LEAVE_TYPE_BY_ID_SQL,
} from '../models/hrAttendance.repo';
import {
  HR_LEAVE_BALANCE_BY_KEY_LOCK_SQL,
  HR_LEAVE_BALANCE_ENCASHED_SQL,
  HR_LEAVE_BALANCE_USED_SQL,
  HR_LEAVE_COMP_OFF_EARNED_SQL,
  HR_LEAVE_REQUEST_ADVISORY_LOCK_SQL,
} from '../models/hrLeave.repo';
import {
  HR_LEAVE_ACCRUAL_UPSERT_SQL,
  HR_LEAVE_CARRY_FORWARD_CALC_SQL,
  HR_LEAVE_CARRY_FORWARD_CLEAR_SQL,
  HR_LEAVE_CARRY_FORWARD_UPSERT_SQL,
  HR_LEAVE_DELEGATION_BY_ID_SQL,
  HR_LEAVE_DELEGATION_INSERT_SQL,
  HR_LEAVE_DELEGATION_LIST_SQL,
  HR_LEAVE_DELEGATION_UPDATE_SQL,
  HR_LEAVE_ENCASHMENT_BY_ID_SQL,
  HR_LEAVE_ENCASHMENT_DELETE_SQL,
  HR_LEAVE_ENCASHMENT_INSERT_SQL,
  HR_LEAVE_ENCASHMENT_LIST_SQL,
} from '../models/hrLeavePolicy.repo';

const MAX_ENTITLEMENT_DAYS = 366;

interface PolicyBranchScope {
  branchId: string | null;
  allowed: string[] | null;
  empty: boolean;
}

interface PolicyEmployee {
  id: string;
  employeeCode: string;
  name: string;
  branchId: string;
  isActive: boolean;
}

interface PolicyLeaveType {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  encashable: boolean;
  halfDayAllowed: boolean;
  workingDaysOnly: boolean;
  isCompOff: boolean;
}

function requireDb(): void {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function optionalText(value: unknown, max: number): string | null {
  const parsed = text(value, max);
  return parsed || null;
}

function actorOf(req: any): string | null {
  const user = getUserFromReq(req);
  return user.email || user.name || null;
}

function hasManagePermission(req: any): boolean {
  const user = req.user || getUserFromReq(req);
  return Boolean(
    effectivePermission(
      user,
      'hr-attendance-manage',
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

function requireManage(req: any): void {
  if (!hasManagePermission(req)) {
    throw new ApiError(403, 'Attendance and leave require the HR manage permission.');
  }
}

function parseDate(value: unknown, label: string): string {
  const date = text(value, 10);
  if (!date) throw new ApiError(400, `${label} is required.`);
  if (!isAccountingDate(date)) {
    throw new ApiError(400, `${label} must be a real date in YYYY-MM-DD form.`);
  }
  return date;
}

function parseYear(value: unknown, label = 'Balance year'): number {
  const year = Number(value);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new ApiError(400, `${label} must be a four-digit year.`);
  }
  return year;
}

function parseDays(value: unknown, label: string, min: number, max: number): number {
  const days = Number(value);
  if (!Number.isFinite(days) || days < min || days > max) {
    throw new ApiError(400, `${label} must be between ${min} and ${max} days.`);
  }
  return Math.round(days * 100) / 100;
}

function parseBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  throw new ApiError(400, `${label} must be true or false.`);
}

function readScope(req: any): PolicyBranchScope {
  const user = req.user || getUserFromReq(req);
  const allowed = allowedBranchScope(user);
  const raw = text(req.query?.branchId, 50);
  if (allowed === null) {
    return {
      branchId: raw && raw !== 'ALL' ? raw : null,
      allowed: null,
      empty: false,
    };
  }
  if (allowed.size === 0) return { branchId: null, allowed: [], empty: true };
  if (raw === 'ALL') {
    throw new ApiError(403, 'Forbidden: branch users cannot access all branches.');
  }
  if (raw && !allowed.has(raw)) {
    throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
  }
  return {
    branchId: raw || user.branchId || [...allowed][0],
    allowed: [...allowed],
    empty: false,
  };
}

/** Scope for a POST run: branchId may arrive in the body or the query. */
function readWriteScope(req: any, rawValue: unknown): PolicyBranchScope {
  const user = req.user || getUserFromReq(req);
  const allowed = allowedBranchScope(user);
  const raw = text(rawValue, 50);
  if (allowed === null) {
    return {
      branchId: raw && raw !== 'ALL' ? raw : null,
      allowed: null,
      empty: false,
    };
  }
  if (allowed.size === 0) return { branchId: null, allowed: [], empty: true };
  if (raw === 'ALL') {
    throw new ApiError(403, 'Forbidden: branch users cannot access all branches.');
  }
  if (raw && !allowed.has(raw)) {
    throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
  }
  return {
    branchId: raw || user.branchId || [...allowed][0],
    allowed: [...allowed],
    empty: false,
  };
}

function assertWriteBranch(req: any, branchId: string): void {
  const allowed = allowedBranchScope(req.user || getUserFromReq(req));
  if (allowed && !allowed.has(branchId)) {
    throw new ApiError(403, 'Forbidden: this record belongs to another branch.');
  }
}

async function loadEmployee(employeeId: string): Promise<PolicyEmployee> {
  const employee = (await pgPool.query(HR_ATTENDANCE_EMPLOYEE_BY_ID_SQL, [employeeId])).rows[0];
  if (!employee) throw new ApiError(404, 'Employee not found.');
  return employee;
}

async function loadLeaveType(leaveTypeId: string): Promise<PolicyLeaveType> {
  const type = (await pgPool.query(HR_LEAVE_TYPE_BY_ID_SQL, [leaveTypeId])).rows[0];
  if (!type) throw new ApiError(400, 'The selected leave type does not exist.');
  return type;
}

function encashmentResponse(row: any): any {
  return { ...row, days: Number(row.days ?? 0) };
}

/**
 * Remaining balance for one employee + leave type + year inside a transaction,
 * matching the balance projection: entitlement + adjustment + accrued + usable
 * carried-forward + comp-off earned - used - encashed.
 */
async function remainingInTx(
  client: any,
  employeeId: string,
  leaveTypeId: string,
  year: number
): Promise<number> {
  const balance = (
    await client.query(HR_LEAVE_BALANCE_BY_KEY_LOCK_SQL, [employeeId, leaveTypeId, year])
  ).rows[0];
  if (!balance) {
    throw new ApiError(
      409,
      `No ${year} leave balance is configured for this employee and leave type.`
    );
  }
  const used = (
    await client.query(HR_LEAVE_BALANCE_USED_SQL, [employeeId, leaveTypeId, year])
  ).rows[0];
  const encashed = (
    await client.query(HR_LEAVE_BALANCE_ENCASHED_SQL, [employeeId, leaveTypeId, year])
  ).rows[0];
  let earnedDays = 0;
  if (balance.isCompOff) {
    const earned = (await client.query(HR_LEAVE_COMP_OFF_EARNED_SQL, [employeeId, year])).rows[0];
    earnedDays = Number(earned?.earnedDays ?? 0);
  }
  return (
    Number(balance.entitlementDays ?? 0) +
    Number(balance.adjustmentDays ?? 0) +
    Number(balance.accruedDays ?? 0) +
    Number(balance.usableCarriedForwardDays ?? 0) +
    earnedDays -
    Number(used?.usedDays ?? 0) -
    Number(encashed?.encashedDays ?? 0)
  );
}

/** POST /api/hr/leave-policies/run-accrual { year, month, branchId? } */
export async function post_hrLeavePolicyAccrual(req: any, res: Response): Promise<any> {
  requireDb();
  requireManage(req);
  const year = parseYear(req.body?.year ?? req.query?.year);
  const month = Number(req.body?.month ?? req.query?.month);
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new ApiError(400, 'Accrual month must be between 1 and 12.');
  }
  const scope = readWriteScope(req, req.body?.branchId ?? req.query?.branchId);
  if (scope.empty) return res.json({ year, month, updated: 0 });
  const updated = await withTransaction(async (client) => {
    const rows = (
      await client.query(HR_LEAVE_ACCRUAL_UPSERT_SQL, [
        year,
        month,
        actorOf(req),
        scope.branchId,
        scope.allowed,
      ])
    ).rows;
    await logAuditEvent(
      req,
      'RUN_HR_LEAVE_ACCRUAL',
      'ACCOUNTING',
      `Ran ${year}-${String(month).padStart(2, '0')} leave accrual: ${rows.length} balance row(s) updated`,
      scope.branchId || undefined,
      client
    );
    return rows.length;
  });
  return res.json({ year, month, updated });
}

/** POST /api/hr/leave-policies/run-carry-forward { fromYear, branchId? } */
export async function post_hrLeavePolicyCarryForward(req: any, res: Response): Promise<any> {
  requireDb();
  requireManage(req);
  const fromYear = parseYear(req.body?.fromYear ?? req.query?.fromYear, 'Carry-forward from year');
  if (fromYear >= 2100) {
    throw new ApiError(400, 'Carry-forward from year must be before 2100.');
  }
  const toYear = fromYear + 1;
  const scope = readWriteScope(req, req.body?.branchId ?? req.query?.branchId);
  if (scope.empty) return res.json({ fromYear, toYear, carried: 0, totalDays: 0 });
  const result = await withTransaction(async (client) => {
    await client.query(HR_LEAVE_CARRY_FORWARD_CLEAR_SQL, [
      actorOf(req),
      toYear,
      scope.branchId,
      scope.allowed,
    ]);
    const candidates = (
      await client.query(HR_LEAVE_CARRY_FORWARD_CALC_SQL, [
        fromYear,
        toYear,
        scope.branchId,
        scope.allowed,
      ])
    ).rows;
    let carried = 0;
    let totalDays = 0;
    for (const row of candidates) {
      const days = Number(row.carryDays ?? 0);
      if (days <= 0) continue;
      const expiryDate = row.expiryDate ? String(row.expiryDate) : null;
      const expiryDateBS = expiryDate
        ? await resolveBsDateForLedger(expiryDate, client)
        : null;
      await client.query(HR_LEAVE_CARRY_FORWARD_UPSERT_SQL, [
        String(row.employeeId),
        String(row.leaveTypeId),
        toYear,
        String(row.branchId),
        days,
        expiryDate,
        actorOf(req),
        expiryDateBS,
      ]);
      carried += 1;
      totalDays = Math.round((totalDays + days) * 100) / 100;
    }
    await logAuditEvent(
      req,
      'RUN_HR_LEAVE_CARRY_FORWARD',
      'ACCOUNTING',
      `Ran leave carry-forward from ${fromYear} to ${toYear}: ${carried} balance row(s), ${totalDays} day(s)`,
      scope.branchId || undefined,
      client
    );
    return { carried, totalDays };
  });
  return res.json({ fromYear, toYear, ...result });
}

/** GET /api/hr/leave-encashments?branchId=&year=&employeeId=&leaveTypeId= */
export async function get_hrLeaveEncashments(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = readScope(req);
  if (scope.empty) return res.json([]);
  const employeeId = optionalText(req.query?.employeeId, 50);
  const leaveTypeId = optionalText(req.query?.leaveTypeId, 50);
  const rawYear = text(req.query?.year, 4);
  const year = rawYear ? parseYear(rawYear) : null;
  if (employeeId) {
    const employee = await loadEmployee(employeeId);
    const allowed = allowedBranchScope(req.user || getUserFromReq(req));
    if (allowed && !allowed.has(String(employee.branchId))) {
      throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
    }
  }
  const rows = (
    await pgPool.query(HR_LEAVE_ENCASHMENT_LIST_SQL, [
      scope.branchId,
      scope.allowed,
      year,
      employeeId,
      leaveTypeId,
    ])
  ).rows;
  return res.json(rows.map(encashmentResponse));
}

/** POST /api/hr/leave-encashments */
export async function post_hrLeaveEncashment(req: any, res: Response): Promise<any> {
  requireDb();
  requireManage(req);
  const employeeId = text(req.body?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee is required.');
  const employee = await loadEmployee(employeeId);
  assertWriteBranch(req, String(employee.branchId));
  const leaveTypeId = text(req.body?.leaveTypeId, 50);
  if (!leaveTypeId) throw new ApiError(400, 'A leave type is required.');
  const leaveType = await loadLeaveType(leaveTypeId);
  if (!employee.isActive) {
    throw new ApiError(409, 'Inactive employees cannot encash leave.');
  }
  if (!leaveType.isActive) {
    throw new ApiError(400, 'The selected leave type is inactive.');
  }
  if (!leaveType.encashable) {
    throw new ApiError(400, 'This leave type does not allow encashment.');
  }
  const encashYear = parseYear(req.body?.encashYear, 'Encashment year');
  const days = parseDays(req.body?.days, 'Encashment days', 0.5, MAX_ENTITLEMENT_DAYS);
  const notes = optionalText(req.body?.notes, 500);

  const saved = await withTransaction(async (client) => {
    await client.query(HR_LEAVE_REQUEST_ADVISORY_LOCK_SQL, [employeeId]);
    const remaining = await remainingInTx(client, employeeId, leaveTypeId, encashYear);
    if (remaining < days) {
      throw new ApiError(
        409,
        `Insufficient leave balance for ${encashYear}: ${remaining} day(s) remaining, ${days} requested.`
      );
    }
    const id = `hr-leave-enc-${crypto.randomUUID()}`;
    await client.query(HR_LEAVE_ENCASHMENT_INSERT_SQL, [
      id,
      employeeId,
      String(employee.branchId),
      leaveTypeId,
      encashYear,
      days,
      notes,
      actorOf(req),
    ]);
    await logAuditEvent(
      req,
      'CREATE_HR_LEAVE_ENCASHMENT',
      'ACCOUNTING',
      `Encashed ${days} day(s) of ${leaveType.code} for ${employee.employeeCode} in ${encashYear}`,
      String(employee.branchId),
      client
    );
    return (await client.query(HR_LEAVE_ENCASHMENT_BY_ID_SQL, [id])).rows[0];
  });
  return res.status(201).json(encashmentResponse(saved));
}

/** DELETE /api/hr/leave-encashments/:id */
export async function delete_hrLeaveEncashment(req: any, res: Response): Promise<any> {
  requireDb();
  requireManage(req);
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'An encashment id is required.');
  const existing = (await pgPool.query(HR_LEAVE_ENCASHMENT_BY_ID_SQL, [id])).rows[0];
  if (!existing) throw new ApiError(404, 'Leave encashment not found.');
  assertWriteBranch(req, String(existing.branchId));
  await withTransaction(async (client) => {
    await client.query(HR_LEAVE_ENCASHMENT_DELETE_SQL, [id]);
    await logAuditEvent(
      req,
      'DELETE_HR_LEAVE_ENCASHMENT',
      'ACCOUNTING',
      `Deleted leave encashment for ${existing.employeeCode}: ${existing.days} day(s) in ${existing.encashYear}`,
      String(existing.branchId),
      client
    );
  });
  return res.json({ id });
}

/** GET /api/hr/leave-delegations?branchId=&activeOnly=1 */
export async function get_hrLeaveDelegations(req: any, res: Response): Promise<any> {
  requireDb();
  const scope = readScope(req);
  if (scope.empty) return res.json([]);
  const activeOnly = String(req.query?.activeOnly ?? '') === '1';
  const rows = (
    await pgPool.query(HR_LEAVE_DELEGATION_LIST_SQL, [
      scope.branchId,
      scope.allowed,
      activeOnly,
    ])
  ).rows;
  return res.json(rows);
}

/** POST /api/hr/leave-delegations */
export async function post_hrLeaveDelegation(req: any, res: Response): Promise<any> {
  requireDb();
  requireManage(req);
  const delegatorId = text(req.body?.delegatorEmployeeId, 50);
  const delegateId = text(req.body?.delegateEmployeeId, 50);
  if (!delegatorId || !delegateId) {
    throw new ApiError(400, 'A delegator and a delegate are required.');
  }
  if (delegatorId === delegateId) {
    throw new ApiError(400, 'The delegator and delegate must be different employees.');
  }
  const delegator = await loadEmployee(delegatorId);
  const delegate = await loadEmployee(delegateId);
  assertWriteBranch(req, String(delegator.branchId));
  if (!delegator.isActive || !delegate.isActive) {
    throw new ApiError(409, 'Inactive employees cannot be part of a leave delegation.');
  }
  if (String(delegator.branchId) !== String(delegate.branchId)) {
    throw new ApiError(400, 'The delegator and delegate must belong to the same branch.');
  }
  const startDateAD = parseDate(req.body?.startDateAD, 'Delegation start date');
  const endDateAD = parseDate(req.body?.endDateAD, 'Delegation end date');
  if (endDateAD < startDateAD) {
    throw new ApiError(400, 'Delegation end date must not be before the start date.');
  }
  const notes = optionalText(req.body?.notes, 500);
  const id = `hr-leave-del-${crypto.randomUUID()}`;
  const saved = await withTransaction(async (client) => {
    const startDateBS = await resolveBsDateForLedger(startDateAD, client);
    const endDateBS = await resolveBsDateForLedger(endDateAD, client);
    await client.query(HR_LEAVE_DELEGATION_INSERT_SQL, [
      id,
      String(delegator.branchId),
      delegatorId,
      delegateId,
      startDateAD,
      startDateBS,
      endDateAD,
      endDateBS,
      true,
      notes,
      actorOf(req),
    ]);
    await logAuditEvent(
      req,
      'CREATE_HR_LEAVE_DELEGATION',
      'ACCOUNTING',
      `Delegated leave approvals from ${delegator.employeeCode} to ${delegate.employeeCode} for ${startDateAD}–${endDateAD}`,
      String(delegator.branchId),
      client
    );
    return (await client.query(HR_LEAVE_DELEGATION_BY_ID_SQL, [id])).rows[0];
  });
  return res.status(201).json(saved);
}

/** PATCH /api/hr/leave-delegations/:id — activate/deactivate or edit notes. */
export async function patch_hrLeaveDelegation(req: any, res: Response): Promise<any> {
  requireDb();
  requireManage(req);
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A delegation id is required.');
  const existing = (await pgPool.query(HR_LEAVE_DELEGATION_BY_ID_SQL, [id])).rows[0];
  if (!existing) throw new ApiError(404, 'Leave delegation not found.');
  assertWriteBranch(req, String(existing.branchId));
  const isActive = parseBoolean(
    req.body?.isActive,
    'Delegation active flag',
    Boolean(existing.isActive)
  );
  const notes =
    req.body?.notes === undefined ? existing.notes : optionalText(req.body.notes, 500);
  const saved = await withTransaction(async (client) => {
    await client.query(HR_LEAVE_DELEGATION_UPDATE_SQL, [id, isActive, notes, actorOf(req)]);
    await logAuditEvent(
      req,
      'UPDATE_HR_LEAVE_DELEGATION',
      'ACCOUNTING',
      `Updated leave delegation ${existing.delegatorEmployeeCode} → ${existing.delegateEmployeeCode}: ${isActive ? 'active' : 'inactive'}`,
      String(existing.branchId),
      client
    );
    return (await client.query(HR_LEAVE_DELEGATION_BY_ID_SQL, [id])).rows[0];
  });
  return res.json(saved);
}
