/**
 * Scheduled HR jobs API:
 *   GET  /api/hr/jobs                 — definitions, latest runs and failure warning
 *   POST /api/hr/jobs/:jobKey/run     — run or safely re-run one job
 *
 * Reads are session-scoped; writes use the attendance/manage gate and the same
 * branch scope as the manual leave-policy endpoints. Job keys and periods are
 * validated by the service, and unknown/repeated query filters are refused.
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
import { ApiError } from '../errors/ApiError';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { effectivePermission } from '../services/permissionOverrides.service';
import {
  findHrJobDefinition,
  listHrJobs,
  normalizeHrJobPeriod,
  runHrJob,
  suggestedPeriodKey,
  type HrJobActor,
} from '../services/hrJobs.service';

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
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

function actorFromReq(req: any): HrJobActor {
  const user = getUserFromReq(req);
  return {
    id: user.id || null,
    email: user.email || 'system',
    name: user.name || 'HR user',
    role: user.role || null,
    branchId: user.branchId || null,
  };
}

/** GET /api/hr/jobs?branchId= */
export async function get_hrJobs(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const query = req.query || {};
  for (const key of Object.keys(query)) {
    if (key !== 'branchId') throw new ApiError(403, `Unknown job filter "${key}" is not allowed.`);
  }
  if (query.branchId !== undefined && typeof query.branchId !== 'string') {
    throw new ApiError(403, 'Repeated or structured job filter "branchId" is not allowed.');
  }
  if (query.branchId === 'ALL') {
    throw new ApiError(403, 'Forbidden: jobs do not widen to all branches by name.');
  }
  const scope = readScope(req, query.branchId || null);
  const asOf = businessDateAD();
  const payload = await listHrJobs(pgPool, scope.branchIds, asOf);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    asOfAD: asOf,
    scope: { branchId: scope.branchId },
    ...payload,
  });
}

/** POST /api/hr/jobs/:jobKey/run { periodKey?, branchId? } */
export async function post_hrJobRun(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  if (!hasManagePermission(req)) {
    throw new ApiError(403, 'Scheduled HR jobs require the HR manage permission.');
  }
  const jobKey = text(req.params?.jobKey, 60).toUpperCase();
  const definition = findHrJobDefinition(jobKey);
  if (!definition) throw new ApiError(404, `Unknown HR job "${jobKey}".`);

  const allowed = allowedBranchScope(req.user || getUserFromReq(req));
  if (allowed && allowed.size === 0) {
    throw new ApiError(403, 'Forbidden: this account has no branch scope.');
  }
  const rawBranch = text(req.body?.branchId ?? req.query?.branchId, 50);
  if (allowed && rawBranch === 'ALL') {
    throw new ApiError(403, 'Forbidden: branch users cannot run jobs for all branches.');
  }
  if (allowed && rawBranch && !allowed.has(rawBranch)) {
    throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
  }
  const user = getUserFromReq(req);
  const branchId = rawBranch && rawBranch !== 'ALL' ? rawBranch : allowed ? user.branchId || [...allowed][0] : null;
  const allowedList = allowed ? [...allowed] : null;

  const rawPeriod = req.body?.periodKey ?? req.query?.periodKey;
  const periodKey = normalizeHrJobPeriod(
    definition.key,
    rawPeriod === undefined || rawPeriod === null || rawPeriod === ''
      ? suggestedPeriodKey(definition.key, businessDateAD())
      : rawPeriod
  );

  const result = await runHrJob({
    jobKey: definition.key,
    periodKey,
    branchId,
    allowed: allowedList,
    actor: actorFromReq(req),
    triggeredBy: actorFromReq(req).email,
  });
  return res.json({
    jobKey: definition.key,
    periodKey,
    branchId,
    skipped: result.skipped,
    run: result.run,
  });
}

