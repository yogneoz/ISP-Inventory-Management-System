/**
 * Post-exit employee data retention: list, anonymise and purge.
 *
 * Policy (stated in the response and enforced on every write):
 *   - an employee becomes eligible for anonymisation 7 years after the stored
 *     separation date;
 *   - purging the remaining personal rows is allowed 10 years after separation
 *     and only after anonymisation;
 *   - active employees and employees without a separation date are refused;
 *   - payroll, leave and ledger rows stay linked to the stable employee id.
 *
 * Reads use the HR view permission; writes use the employee-manage permission
 * (legacy payroll-master accepted), repeat the branch check and audit both
 * actions in the same transaction as the change.
 */
import type { Response } from 'express';
import { businessDateAD } from '../../../shared/businessDate';
import {
  getPgConnected,
  permissionMatrix,
  pgPool,
  userPermissionOverrides,
  userPermissionSetGrants,
} from '../app';
import { withTransaction } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { effectivePermission } from '../services/permissionOverrides.service';
import { logAuditEvent } from '../services/audit.service';
import {
  HR_RETENTION_ANONYMISE_SQL,
  HR_RETENTION_LIST_SQL,
  HR_RETENTION_LOCK_SQL,
  HR_RETENTION_MARK_PURGED_SQL,
  HR_RETENTION_DELETE_PROFILE_SQLS,
  HR_RETENTION_SCRUB_SQLS,
} from '../models/hrRetention.repo';

export const EMPLOYEE_RETENTION_YEARS = 7;
export const EMPLOYEE_PURGE_YEARS = 10;

function addYears(dateAD: string, years: number): string {
  const [y, m, d] = dateAD.slice(0, 10).split('-').map(Number);
  const target = new Date(Date.UTC(y + years, m - 1, d));
  // 29 February + years lands on 28 February in a non-leap year.
  if (target.getUTCMonth() !== m - 1) {
    target.setUTCDate(0);
  }
  return target.toISOString().slice(0, 10);
}

export function describeRetention(row: any, asOf = businessDateAD()) {
  const separationDateAD = row.separationDateAD ? String(row.separationDateAD).slice(0, 10) : null;
  const retentionUntilAD = separationDateAD ? addYears(separationDateAD, EMPLOYEE_RETENTION_YEARS) : null;
  const purgeEligibleOnAD = separationDateAD ? addYears(separationDateAD, EMPLOYEE_PURGE_YEARS) : null;
  const anonymised = Boolean(row.anonymisedAt);
  const purged = Boolean(row.purgedAt);
  const active = Boolean(row.isActive);
  const eligibleForAnonymisation = Boolean(
    !active && separationDateAD && retentionUntilAD && asOf >= retentionUntilAD && !anonymised
  );
  const eligibleForPurge = Boolean(
    !active && anonymised && !purged && purgeEligibleOnAD && asOf >= purgeEligibleOnAD
  );
  const status = active
    ? 'ACTIVE'
    : purged
      ? 'PURGED'
      : anonymised
        ? eligibleForPurge
          ? 'ELIGIBLE_FOR_PURGE'
          : 'ANONYMISED'
        : eligibleForAnonymisation
          ? 'ELIGIBLE_FOR_ANONYMISATION'
          : 'RETAINED';
  return {
    ...row,
    separationDateAD,
    retentionUntilAD,
    purgeEligibleOnAD,
    anonymised,
    purged,
    eligibleForAnonymisation,
    eligibleForPurge,
    status,
  };
}

function hasManagePermission(req: any): boolean {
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

function readScope(
  req: any,
  requestedBranch: string | null
): { branchIds: string[] | null; branchId: string | null } {
  const user = getUserFromReq(req);
  if (!user || !user.id) throw new ApiError(401, 'Unauthorized: Authentication required');
  const allowed = allowedBranchScope(user);
  if (allowed === null) {
    return { branchIds: requestedBranch ? [requestedBranch] : null, branchId: requestedBranch };
  }
  if (allowed.size === 0) return { branchIds: [], branchId: null };
  if (requestedBranch && !allowed.has(requestedBranch)) {
    throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
  }
  if (requestedBranch) return { branchIds: [requestedBranch], branchId: requestedBranch };
  if (allowed.size === 1) {
    const only = [...allowed][0];
    return { branchIds: [only], branchId: only };
  }
  return { branchIds: [...allowed], branchId: null };
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function actorOf(req: any): string {
  const user = getUserFromReq(req);
  return user.email || user.name || 'system';
}

/** GET /api/hr/employee-retention?branchId= */
export async function get_hrEmployeeRetention(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const query = req.query || {};
  for (const key of Object.keys(query)) {
    if (key !== 'branchId') {
      throw new ApiError(403, `Unknown retention filter "${key}" is not allowed.`);
    }
  }
  if (query.branchId !== undefined && typeof query.branchId !== 'string') {
    throw new ApiError(403, 'Repeated or structured retention filter "branchId" is not allowed.');
  }
  if (query.branchId === 'ALL') {
    throw new ApiError(403, 'Forbidden: retention does not widen to all branches by name.');
  }
  const scope = readScope(req, query.branchId || null);
  const asOf = businessDateAD();
  const rows =
    scope.branchIds && scope.branchIds.length === 0
      ? []
      : (await pgPool.query(HR_RETENTION_LIST_SQL, [scope.branchIds])).rows.map((row: any) =>
          describeRetention(row, asOf)
        );
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    asOfAD: asOf,
    policy: {
      anonymiseAfterYears: EMPLOYEE_RETENTION_YEARS,
      purgeAfterYears: EMPLOYEE_PURGE_YEARS,
    },
    scope: { branchId: scope.branchId },
    summary: {
      total: rows.length,
      retained: rows.filter((row: any) => row.status === 'RETAINED').length,
      eligibleForAnonymisation: rows.filter((row: any) => row.status === 'ELIGIBLE_FOR_ANONYMISATION').length,
      anonymised: rows.filter((row: any) => row.status === 'ANONYMISED' || row.status === 'ELIGIBLE_FOR_PURGE').length,
      eligibleForPurge: rows.filter((row: any) => row.status === 'ELIGIBLE_FOR_PURGE').length,
      purged: rows.filter((row: any) => row.status === 'PURGED').length,
    },
    rows,
  });
}

async function lockEmployeeInScope(
  client: any,
  req: any,
  employeeId: string,
  asOf: string
): Promise<ReturnType<typeof describeRetention> & { isActive: boolean; anonymisedAt: string | null; purgedAt: string | null }> {
  const raw = (await client.query(HR_RETENTION_LOCK_SQL, [employeeId])).rows[0];
  if (!raw) throw new ApiError(404, 'Employee not found.');
  const allowed = allowedBranchScope(req.user || getUserFromReq(req));
  if (allowed && !allowed.has(String(raw.branchId))) {
    throw new ApiError(403, 'Forbidden: this employee belongs to another branch.');
  }
  const row = describeRetention(raw, asOf);
  if (row.isActive) {
    throw new ApiError(409, 'Active employees cannot be anonymised or purged.');
  }
  if (!row.separationDateAD) {
    throw new ApiError(409, 'A separation date is required before the retention flow.');
  }
  return row;
}

async function runProfileCleanup(client: any, employeeId: string): Promise<void> {
  for (const sql of HR_RETENTION_DELETE_PROFILE_SQLS) {
    await client.query(sql, [employeeId]);
  }
  for (const sql of HR_RETENTION_SCRUB_SQLS) {
    await client.query(sql, [employeeId]);
  }
}

/** POST /api/hr/employee-retention/:id/anonymise { confirmEmployeeCode } */
export async function post_hrEmployeeRetentionAnonymise(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  if (!hasManagePermission(req)) {
    throw new ApiError(403, 'Employee anonymisation requires the employee-manage permission.');
  }
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'An employee id is required.');
  const confirm = text(req.body?.confirmEmployeeCode, 50);
  const asOf = businessDateAD();

  const row = await withTransaction(async (client) => {
    const locked = await lockEmployeeInScope(client, req, id, asOf);
    if (confirm !== String(locked.employeeCode)) {
      throw new ApiError(400, 'Type the employee code to confirm anonymisation.');
    }
    if (locked.anonymisedAt) {
      throw new ApiError(409, 'This employee is already anonymised.');
    }
    if (!locked.eligibleForAnonymisation) {
      throw new ApiError(
        409,
        `This employee is still inside the retention period until ${locked.retentionUntilAD}.`
      );
    }
    const updated = await client.query(HR_RETENTION_ANONYMISE_SQL, [id, actorOf(req)]);
    if (!updated.rows[0]) throw new ApiError(409, 'Employee could not be anonymised.');
    await runProfileCleanup(client, id);
    await logAuditEvent(
      req,
      'ANONYMISE_HR_EMPLOYEE',
      'ACCOUNTING',
      `Anonymised exited employee ${locked.employeeCode} (${locked.employeeName || locked.name}); direct identifiers and personal files removed, payroll history kept.`,
      String(locked.branchId),
      client
    );
    return (await client.query(HR_RETENTION_LOCK_SQL, [id])).rows[0];
  });

  return res.json({ employee: describeRetention(row, asOf) });
}

/** POST /api/hr/employee-retention/:id/purge { confirmEmployeeCode } */
export async function post_hrEmployeeRetentionPurge(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  if (!hasManagePermission(req)) {
    throw new ApiError(403, 'Employee purge requires the employee-manage permission.');
  }
  const id = text(req.params?.id, 60);
  if (!id) throw new ApiError(400, 'An employee id is required.');
  const confirm = text(req.body?.confirmEmployeeCode, 50);
  const asOf = businessDateAD();

  const row = await withTransaction(async (client) => {
    const locked = await lockEmployeeInScope(client, req, id, asOf);
    if (confirm !== String(locked.employeeCode)) {
      throw new ApiError(400, 'Type the employee code to confirm the purge.');
    }
    if (!locked.anonymisedAt) {
      throw new ApiError(409, 'Anonymise the employee before purging the remaining personal data.');
    }
    if (locked.purgedAt) {
      throw new ApiError(409, 'This employee has already been purged.');
    }
    if (!locked.eligibleForPurge) {
      throw new ApiError(
        409,
        `Remaining personal data cannot be purged until ${locked.purgeEligibleOnAD}.`
      );
    }
    const updated = await client.query(HR_RETENTION_MARK_PURGED_SQL, [id, actorOf(req)]);
    if (!updated.rows[0]) throw new ApiError(409, 'Employee could not be purged.');
    await runProfileCleanup(client, id);
    await logAuditEvent(
      req,
      'PURGE_HR_EMPLOYEE',
      'ACCOUNTING',
      `Purged remaining personal data for anonymised employee ${locked.employeeCode}; payroll and ledger history kept.`,
      String(locked.branchId),
      client
    );
    return (await client.query(HR_RETENTION_LOCK_SQL, [id])).rows[0];
  });

  return res.json({ employee: describeRetention(row, asOf) });
}
