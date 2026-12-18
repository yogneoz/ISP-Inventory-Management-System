/**
 * P2-10 performance linked to pay.
 *
 * Only a SIGNED_OFF appraisal cycle can produce a pay outcome. The weighted
 * final goal rating is stored on the outcome, an increment creates a new
 * effective-dated salary structure with scaled earning components, and a
 * promotion updates the employee designation. One outcome per employee per
 * cycle is enforced by the table's unique key.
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
import { isAccountingDate, isUniqueViolation } from '../services/accounting.service';
import { HR_REVIEW_CYCLE_BY_ID_SQL } from '../models/hrPerformance.repo';
import {
  HR_PERFORMANCE_PAY_ACTION_BY_CYCLE_EMPLOYEE_SQL,
  HR_PERFORMANCE_PAY_ACTION_BY_ID_SQL,
  HR_PERFORMANCE_PAY_ACTION_INSERT_SQL,
  HR_PERFORMANCE_PAY_ACTION_LIST_SQL,
  HR_PERFORMANCE_PAY_EFFECTIVE_SALARY_SQL,
  HR_PERFORMANCE_PAY_EMPLOYEE_SQL,
  HR_PERFORMANCE_PAY_GOALS_SQL,
  HR_PERFORMANCE_PAY_SALARY_COMPONENTS_SQL,
  HR_PERFORMANCE_PAY_SALARY_EXISTS_SQL,
  HR_PERFORMANCE_PAY_UPDATE_EMPLOYEE_SQL,
} from '../models/hrPerformancePay.repo';
import {
  HR_SALARY_COMPONENT_INSERT_SQL,
  HR_SALARY_INSERT_SQL,
} from '../models/hrSalary.repo';

const PAY_ACTION_FILTERS = new Set(['branchId', 'cycleId', 'employeeId']);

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

function requireManage(req: any): void {
  const user = req.user || getUserFromReq(req);
  const allowed =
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
    );
  if (!allowed) {
    throw new ApiError(403, 'Performance pay outcomes require the HR manage permission.');
  }
}

function privateNoStore(res: Response): void {
  res.set('Cache-Control', 'private, no-store');
}

function parseDate(value: unknown, label: string): string {
  const date = text(value, 10);
  if (!date) throw new ApiError(400, `${label} is required.`);
  if (!isAccountingDate(date)) {
    throw new ApiError(400, `${label} must be a real date in YYYY-MM-DD form.`);
  }
  return date;
}

function readFilters(req: any, allowedKeys: Set<string>): Record<string, string | null> {
  const query = req.query || {};
  for (const key of Object.keys(query)) {
    if (!allowedKeys.has(key)) {
      throw new ApiError(403, `Unknown performance pay filter "${key}" is not allowed.`);
    }
  }
  for (const key of allowedKeys) {
    const value = query[key];
    if (value !== undefined && typeof value !== 'string') {
      throw new ApiError(403, `Repeated or structured performance pay filter "${key}" is not allowed.`);
    }
  }
  if (query.branchId === 'ALL') {
    throw new ApiError(403, 'Forbidden: performance pay outcomes do not widen to all branches by name.');
  }
  const filters: Record<string, string | null> = {};
  for (const key of allowedKeys) {
    filters[key] = query[key] === undefined ? null : text(query[key], 60);
  }
  return filters;
}

interface PayScope {
  branchId: string | null;
  branchIds: string[] | null;
}

function readScope(req: any, requestedBranch: string | null): PayScope {
  const user = getUserFromReq(req);
  if (!user || !user.id) throw new ApiError(401, 'Unauthorized: Authentication required');
  const allowed = allowedBranchScope(user);
  if (allowed === null) {
    return {
      branchId: requestedBranch,
      branchIds: requestedBranch ? [requestedBranch] : null,
    };
  }
  if (allowed.size === 0) return { branchId: null, branchIds: [] };
  if (requestedBranch && !allowed.has(requestedBranch)) {
    throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
  }
  if (requestedBranch) return { branchId: requestedBranch, branchIds: [requestedBranch] };
  if (allowed.size === 1) {
    const only = [...allowed][0];
    return { branchId: only, branchIds: [only] };
  }
  return { branchId: null, branchIds: [...allowed] };
}

function assertBranch(req: any, branchId: string): void {
  const allowed = allowedBranchScope(req.user || getUserFromReq(req));
  if (allowed && !allowed.has(branchId)) {
    throw new ApiError(403, 'Forbidden: this record belongs to another branch.');
  }
}

function money(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100) / 100;
}

function shapeAction(row: any): any {
  const numberOrNull = (value: unknown) =>
    value === null || value === undefined ? null : Number(value);
  return {
    ...row,
    appraisalRating: numberOrNull(row.appraisalRating),
    incrementPercent: money(row.incrementPercent),
    previousMonthlyGross: numberOrNull(row.previousMonthlyGross),
    newMonthlyGross: numberOrNull(row.newMonthlyGross),
  };
}

/** GET /api/hr/performance/pay-actions?branchId=&cycleId=&employeeId= */
export async function get_hrPerformancePayActions(req: any, res: Response): Promise<any> {
  requireDb();
  privateNoStore(res);
  const filters = readFilters(req, PAY_ACTION_FILTERS);
  const scope = readScope(req, filters.branchId);
  if (scope.branchIds && scope.branchIds.length === 0) return res.json([]);
  const rows = (
    await pgPool.query(HR_PERFORMANCE_PAY_ACTION_LIST_SQL, [
      scope.branchId,
      scope.branchIds,
      filters.cycleId,
      filters.employeeId,
    ])
  ).rows;
  return res.json(rows.map((row: any) => shapeAction(row)));
}

/** POST /api/hr/performance/pay-actions { cycleId, employeeId, effectiveFrom, incrementPercent?, newDesignation?, notes? } */
export async function post_hrPerformancePayAction(req: any, res: Response): Promise<any> {
  requireDb();
  privateNoStore(res);
  requireManage(req);
  const cycleId = text(req.body?.cycleId, 60);
  if (!cycleId) throw new ApiError(400, 'An appraisal cycle is required.');
  const cycle = (await pgPool.query(HR_REVIEW_CYCLE_BY_ID_SQL, [cycleId])).rows[0];
  if (!cycle) throw new ApiError(404, 'Review cycle not found.');
  assertBranch(req, String(cycle.branchId));
  if (cycle.status !== 'SIGNED_OFF') {
    throw new ApiError(409, 'Sign off the appraisal cycle before applying a pay outcome.');
  }
  const employeeId = text(req.body?.employeeId, 50);
  if (!employeeId) throw new ApiError(400, 'An employee is required.');
  const employee = (await pgPool.query(HR_PERFORMANCE_PAY_EMPLOYEE_SQL, [employeeId])).rows[0];
  if (!employee) throw new ApiError(400, 'The selected employee does not exist.');
  if (employee.branchId !== cycle.branchId) {
    throw new ApiError(400, 'A pay outcome employee must belong to the cycle branch.');
  }
  const effectiveFrom = parseDate(req.body?.effectiveFrom, 'Effective date');
  const rawIncrement =
    req.body?.incrementPercent === undefined ||
    req.body?.incrementPercent === null ||
    req.body?.incrementPercent === ''
      ? 0
      : Number(req.body.incrementPercent);
  if (!Number.isFinite(rawIncrement) || rawIncrement < 0 || rawIncrement > 100) {
    throw new ApiError(400, 'Increment percent must be between 0 and 100.');
  }
  const incrementPercent = Math.round(rawIncrement * 100) / 100;
  let newDesignation = optionalText(req.body?.newDesignation, 120);
  if (newDesignation && newDesignation === text(employee.designation, 120)) {
    newDesignation = null;
  }
  if (incrementPercent === 0 && !newDesignation) {
    throw new ApiError(400, 'Choose a new designation or an increment.');
  }
  const notes = optionalText(req.body?.notes, 500);
  const actionType =
    incrementPercent > 0 && newDesignation
      ? 'INCREMENT_AND_PROMOTION'
      : incrementPercent > 0
        ? 'INCREMENT'
        : 'PROMOTION';

  let createdId = '';
  try {
    createdId = await withTransaction(async (client) => {
      const duplicate = (
        await client.query(HR_PERFORMANCE_PAY_ACTION_BY_CYCLE_EMPLOYEE_SQL, [cycleId, employeeId])
      ).rows[0];
      if (duplicate) {
        throw new ApiError(409, 'This employee already has a pay outcome for this appraisal cycle.');
      }
      const goals = (
        await client.query(HR_PERFORMANCE_PAY_GOALS_SQL, [cycleId, employeeId])
      ).rows;
      const rated = goals.filter(
        (goal: any) => goal.finalRating !== null && goal.finalRating !== undefined
      );
      const ratedWeight = rated.reduce((sum: number, goal: any) => sum + Number(goal.weight ?? 0), 0);
      if (rated.length === 0 || ratedWeight <= 0) {
        throw new ApiError(
          400,
          'No final goal ratings exist for this employee in the appraisal cycle.'
        );
      }
      const appraisalRating = Math.round(
        (rated.reduce(
          (sum: number, goal: any) => sum + Number(goal.finalRating) * Number(goal.weight ?? 0),
          0
        ) /
          ratedWeight) *
          100
      ) / 100;

      let previousSalaryId: string | null = null;
      let newSalaryId: string | null = null;
      let previousGross: number | null = null;
      let newGross: number | null = null;
      if (incrementPercent > 0) {
        const salary = (
          await client.query(HR_PERFORMANCE_PAY_EFFECTIVE_SALARY_SQL, [employeeId, effectiveFrom])
        ).rows[0];
        if (!salary) {
          throw new ApiError(
            400,
            `Add a salary structure effective on or before ${effectiveFrom} before applying an increment.`
          );
        }
        const exists = (
          await client.query(HR_PERFORMANCE_PAY_SALARY_EXISTS_SQL, [employeeId, effectiveFrom])
        ).rows[0];
        if (exists) {
          throw new ApiError(409, 'A salary structure already exists for that employee and effective date.');
        }
        const components = (
          await client.query(HR_PERFORMANCE_PAY_SALARY_COMPONENTS_SQL, [salary.id])
        ).rows;
        const earnings = components.filter((component: any) => component.kind === 'EARNING');
        const oldGross = money(
          earnings.reduce((sum: number, component: any) => sum + Number(component.amount ?? 0), 0)
        );
        if (oldGross <= 0) {
          throw new ApiError(400, 'The effective salary structure has no earnings to increment.');
        }
        const factor = 1 + incrementPercent / 100;
        const scaled = components.map((component: any, index: number) => ({
          ...component,
          amount:
            component.kind === 'EARNING'
              ? money(Number(component.amount ?? 0) * factor)
              : money(component.amount ?? 0),
          sortOrder: Number(component.sortOrder ?? index * 10),
        }));
        const scaledGross = money(
          scaled
            .filter((component: any) => component.kind === 'EARNING')
            .reduce((sum: number, component: any) => sum + Number(component.amount ?? 0), 0)
        );
        const salaryId = `hr-salary-${crypto.randomUUID()}`;
        const salaryNotes =
          `Appraisal ${actionType.toLowerCase().replace(/_/g, ' ')} from ${cycle.cycleNo}` +
          (notes ? `: ${notes}` : '');
        await client.query(HR_SALARY_INSERT_SQL, [
          salaryId,
          employeeId,
          employee.branchId,
          effectiveFrom,
          Boolean(salary.ssfEligible),
          Boolean(salary.ssfEligible) ? false : Boolean(salary.tdsApplicable ?? true),
          money(salary.overtimeRate),
          money(salary.tdsMonthly),
          salaryNotes.slice(0, 500),
          actorOf(req),
        ]);
        for (const component of scaled) {
          await client.query(HR_SALARY_COMPONENT_INSERT_SQL, [
            `hr-salary-comp-${crypto.randomUUID()}`,
            salaryId,
            component.componentCode,
            component.componentName,
            component.kind,
            component.amount,
            component.isTaxable,
            component.isSsfApplicable,
            component.sortOrder,
          ]);
        }
        previousSalaryId = String(salary.id);
        newSalaryId = salaryId;
        previousGross = oldGross;
        newGross = scaledGross;
      }

      if (newDesignation) {
        await client.query(HR_PERFORMANCE_PAY_UPDATE_EMPLOYEE_SQL, [
          employeeId,
          newDesignation,
          actorOf(req),
        ]);
      }

      const actionId = `hr-pay-action-${crypto.randomUUID()}`;
      await client.query(HR_PERFORMANCE_PAY_ACTION_INSERT_SQL, [
        actionId,
        cycleId,
        employeeId,
        String(cycle.branchId),
        actionType,
        appraisalRating,
        incrementPercent,
        effectiveFrom,
        previousSalaryId,
        newSalaryId,
        previousGross,
        newGross,
        employee.designation ?? null,
        newDesignation,
        notes,
        actorOf(req),
      ]);
      await logAuditEvent(
        req,
        'APPLY_HR_APPRAISAL_PAY_ACTION',
        'ACCOUNTING',
        `Applied ${actionType} for ${employee.employeeCode} from ${cycle.cycleNo} effective ${effectiveFrom}` +
          (incrementPercent > 0 ? ` (${incrementPercent}% increment)` : '') +
          (newDesignation ? ` with designation ${newDesignation}` : '') +
          '.',
        String(cycle.branchId),
        client
      );
      return actionId;
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (isUniqueViolation(err)) {
      throw new ApiError(
        409,
        'A salary structure or pay outcome already exists for this employee and entry.'
      );
    }
    throw err;
  }

  const row = (await pgPool.query(HR_PERFORMANCE_PAY_ACTION_BY_ID_SQL, [createdId])).rows[0];
  return res.status(201).json(shapeAction(row));
}
