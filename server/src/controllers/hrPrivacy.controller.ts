/**
 * P2-14 privacy controls — sensitive-field access log read.
 *
 * GET /api/hr/privacy/sensitive-access returns recent access-log rows in the
 * caller's branch scope. It accepts only branchId, employeeId, scope and limit;
 * an unknown or repeated filter is refused, `branchId=ALL` is refused for a
 * branch account, and the branch scope is re-derived from the session.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import {
  buildSensitiveAccessLogQuery,
  HR_SENSITIVE_ACCESS_MAX_LIMIT,
} from '../models/hrPrivacy.repo';

const FILTERS = new Set(['branchId', 'employeeId', 'scope', 'limit']);

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

interface AccessLogFilters {
  branchId: string | null;
  employeeId: string | null;
  accessScope: 'HR' | 'SELF' | null;
  limit: number | null;
}

function readFilters(req: any): AccessLogFilters {
  const query = req.query || {};
  for (const key of Object.keys(query)) {
    if (!FILTERS.has(key)) {
      throw new ApiError(403, `Unknown privacy log filter "${key}" is not allowed.`);
    }
  }
  for (const key of FILTERS) {
    const value = query[key];
    if (value !== undefined && typeof value !== 'string') {
      throw new ApiError(403, `Repeated or structured privacy log filter "${key}" is not allowed.`);
    }
  }

  const rawBranch = query.branchId;
  if (rawBranch === 'ALL') {
    throw new ApiError(403, 'Forbidden: privacy logs do not widen to all branches by name.');
  }

  let accessScope: 'HR' | 'SELF' | null = null;
  if (query.scope !== undefined && query.scope !== '') {
    if (query.scope !== 'HR' && query.scope !== 'SELF') {
      throw new ApiError(400, 'scope must be HR or SELF.');
    }
    accessScope = query.scope;
  }

  let limit: number | null = null;
  if (query.limit !== undefined && query.limit !== '') {
    if (!/^\d+$/.test(query.limit)) {
      throw new ApiError(400, `limit must be a whole number between 1 and ${HR_SENSITIVE_ACCESS_MAX_LIMIT}.`);
    }
    limit = Number(query.limit);
    if (limit < 1 || limit > HR_SENSITIVE_ACCESS_MAX_LIMIT) {
      throw new ApiError(400, `limit must be a whole number between 1 and ${HR_SENSITIVE_ACCESS_MAX_LIMIT}.`);
    }
  }

  return {
    branchId: rawBranch || null,
    employeeId: text(query.employeeId, 50) || null,
    accessScope,
    limit,
  };
}

interface AccessScope {
  branchIds: string[] | null;
  branchId: string | null;
}

function readScope(req: any, requestedBranch: string | null): AccessScope {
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

/** GET /api/hr/privacy/sensitive-access — session-scoped access-log rows. */
export async function get_hrSensitiveAccessLog(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const filters = readFilters(req);
  const scope = readScope(req, filters.branchId);
  const query = buildSensitiveAccessLogQuery({
    branchId: scope.branchId,
    branchScope: scope.branchId ? null : scope.branchIds,
    employeeId: filters.employeeId,
    accessScope: filters.accessScope,
    limit: filters.limit,
  });

  const rows =
    scope.branchIds && scope.branchIds.length === 0
      ? []
      : (await pgPool.query(query.sql, query.params)).rows.map((row: any) => ({
          ...row,
          fields: Array.isArray(row.fields) ? row.fields : [],
        }));

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    scope: { branchId: scope.branchId },
    limit: query.limit,
    rows,
  });
}
