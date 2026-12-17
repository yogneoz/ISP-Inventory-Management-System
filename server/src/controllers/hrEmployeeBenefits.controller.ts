/**
 * P2-9 employee benefits and insurance records API.
 *
 * Records are branch-owned through the employee. The controller resolves the
 * session branch scope, copies the branch from the employee on create, checks
 * the row branch before ending a record, and writes one audit row in the same
 * transaction as every mutation.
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
import { businessDateAD } from '../../../shared/businessDate';
import { resolveBsDateForLedger } from '../utils/bsDate';
import { EMPLOYEE_BY_ID_SQL } from '../models/payroll.repo';
import {
  buildEmployeeBenefitListQuery,
  HR_EMPLOYEE_BENEFIT_BY_ID_SQL,
  HR_EMPLOYEE_BENEFIT_END_SQL,
  HR_EMPLOYEE_BENEFIT_INSERT_SQL,
  HR_EMPLOYEE_BENEFIT_LOCK_BY_ID_SQL,
} from '../models/hrEmployeeBenefits.repo';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BENEFIT_TYPES = [
  'HEALTH_INSURANCE',
  'LIFE_INSURANCE',
  'ACCIDENT_INSURANCE',
  'PROVIDENT_FUND',
  'GRATUITY',
  'WELFARE',
  'OTHER',
] as const;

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

function requireRead(req: any): void {
  if (!hasRead(req)) {
    throw new ApiError(403, 'Employee benefits require the HR employee view permission.');
  }
}

function requireWrite(req: any): void {
  if (!hasWrite(req)) {
    throw new ApiError(403, 'Employee benefits require the HR employee manage permission.');
  }
}

interface BenefitScope {
  branchId?: string;
  allowed: Set<string> | null;
  empty?: boolean;
}

function resolveScope(req: any, res: Response): BenefitScope | null {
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

function validDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function shapeBenefit(row: any): any {
  return {
    ...row,
    coverageAmount: money(row.coverageAmount),
    employeeContribution: money(row.employeeContribution),
    employerContribution: money(row.employerContribution),
  };
}

/** GET /api/hr/employee-benefits?branchId=&employeeId=&status=&benefitType= */
export async function get_hrEmployeeBenefits(req: any, res: Response): Promise<any> {
  requireDb();
  requireRead(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const employeeId = text(req.query?.employeeId, 50) || null;
  const status = text(req.query?.status, 20) || null;
  if (status && !['ACTIVE', 'ENDED'].includes(status.toUpperCase())) {
    throw new ApiError(400, 'Status must be ACTIVE or ENDED.');
  }
  const benefitType = text(req.query?.benefitType, 30) || null;
  if (benefitType && !(BENEFIT_TYPES as readonly string[]).includes(benefitType.toUpperCase())) {
    throw new ApiError(400, `Benefit type must be one of ${BENEFIT_TYPES.join(', ')}.`);
  }
  const { sql, params } = buildEmployeeBenefitListQuery({
    branchId: scope.branchId ?? null,
    branchScope: scope.branchId ? null : scope.allowed ? [...scope.allowed] : null,
    employeeId,
    status,
    benefitType,
  });
  const rows = (await pgPool.query(sql, params)).rows;
  return res.json(rows.map((row: any) => shapeBenefit(row)));
}

/** POST /api/hr/employee-benefits { employeeId, benefitType, planName, ... } */
export async function post_hrEmployeeBenefit(req: any, res: Response): Promise<any> {
  requireDb();
  requireWrite(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const employeeId = text(req.body?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee is required.');
  const benefitType = text(req.body?.benefitType, 30).toUpperCase();
  if (!(BENEFIT_TYPES as readonly string[]).includes(benefitType)) {
    throw new ApiError(400, `Benefit type must be one of ${BENEFIT_TYPES.join(', ')}.`);
  }
  const planName = text(req.body?.planName, 120);
  if (!planName) throw new ApiError(400, 'Plan name is required.');
  const provider = text(req.body?.provider, 120) || null;
  const policyNumber = text(req.body?.policyNumber, 80) || null;
  const coverageAmount = money(req.body?.coverageAmount ?? 0);
  if (!Number.isFinite(coverageAmount) || coverageAmount < 0 || coverageAmount > 100000000) {
    throw new ApiError(400, 'Coverage amount must be between 0 and 100000000.');
  }
  const employeeContribution = money(req.body?.employeeContribution ?? 0);
  if (
    !Number.isFinite(employeeContribution) ||
    employeeContribution < 0 ||
    employeeContribution > 100000000
  ) {
    throw new ApiError(400, 'Employee contribution must be between 0 and 100000000.');
  }
  const employerContribution = money(req.body?.employerContribution ?? 0);
  if (
    !Number.isFinite(employerContribution) ||
    employerContribution < 0 ||
    employerContribution > 100000000
  ) {
    throw new ApiError(400, 'Employer contribution must be between 0 and 100000000.');
  }
  const startDateAD = text(req.body?.startDateAD, 10);
  if (!validDate(startDateAD)) {
    throw new ApiError(400, 'Start date must be a valid YYYY-MM-DD date.');
  }
  const endDateAD = text(req.body?.endDateAD, 10) || null;
  if (endDateAD) {
    if (!validDate(endDateAD)) {
      throw new ApiError(400, 'End date must be a valid YYYY-MM-DD date.');
    }
    if (endDateAD < startDateAD) {
      throw new ApiError(400, 'End date cannot be before the start date.');
    }
  }
  const notes = text(req.body?.notes, 500) || null;

  const created = await withTransaction(async (client) => {
    const employee = (await client.query(EMPLOYEE_BY_ID_SQL, [employeeId])).rows[0];
    if (!employee) throw new ApiError(404, 'Employee not found.');
    const branchId = String(employee.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
    }
    const id = `emp-benefit-${crypto.randomUUID()}`;
    const startDateBS = await resolveBsDateForLedger(startDateAD, client);
    const endDateBS = endDateAD ? await resolveBsDateForLedger(endDateAD, client) : null;
    await client.query(HR_EMPLOYEE_BENEFIT_INSERT_SQL, [
      id,
      employeeId,
      branchId,
      benefitType,
      planName,
      provider,
      policyNumber,
      coverageAmount,
      employeeContribution,
      employerContribution,
      startDateAD,
      startDateBS,
      endDateAD,
      endDateBS,
      notes,
      actorOf(req),
    ]);
    await logAuditEvent(
      req,
      'CREATE_HR_EMPLOYEE_BENEFIT',
      'ACCOUNTING',
      `Created ${benefitType} "${planName}" for ${employee.employeeCode}: coverage NPR ${coverageAmount.toFixed(2)}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_EMPLOYEE_BENEFIT_BY_ID_SQL, [id])).rows[0];
    return shapeBenefit(row);
  });
  return res.status(201).json(created);
}

/** POST /api/hr/employee-benefits/:id/end { endDateAD? } */
export async function post_hrEmployeeBenefitEnd(req: any, res: Response): Promise<any> {
  requireDb();
  requireWrite(req);
  const scope = resolveScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'A benefit record id is required.');
  const requestedEnd = text(req.body?.endDateAD, 10) || null;
  if (requestedEnd && !validDate(requestedEnd)) {
    throw new ApiError(400, 'End date must be a valid YYYY-MM-DD date.');
  }

  const ended = await withTransaction(async (client) => {
    const benefit = (await client.query(HR_EMPLOYEE_BENEFIT_LOCK_BY_ID_SQL, [id])).rows[0];
    if (!benefit) throw new ApiError(404, 'Employee benefit record not found.');
    const branchId = String(benefit.branchId);
    if (scope.allowed && !scope.allowed.has(branchId)) {
      throw new ApiError(403, 'Forbidden: this benefit record belongs to another branch.');
    }
    if (String(benefit.status) !== 'ACTIVE') {
      throw new ApiError(409, 'Only an ACTIVE benefit record can be ended.');
    }
    const endDate = requestedEnd || businessDateAD();
    if (endDate < String(benefit.startDateAD)) {
      throw new ApiError(400, 'End date cannot be before the start date.');
    }
    const endDateBS = await resolveBsDateForLedger(endDate, client);
    await client.query(HR_EMPLOYEE_BENEFIT_END_SQL, [id, endDate, endDateBS, actorOf(req)]);
    await logAuditEvent(
      req,
      'END_HR_EMPLOYEE_BENEFIT',
      'ACCOUNTING',
      `Ended employee benefit ${id} on ${endDate}.`,
      branchId,
      client
    );
    const row = (await client.query(HR_EMPLOYEE_BENEFIT_BY_ID_SQL, [id])).rows[0];
    return shapeBenefit(row);
  });
  return res.json(ended);
}
