/**
 * HR compliance alerts (P2-7) — session-scoped reminders for document,
 * contract and probation expiry plus missing bank, PAN and SSF data.
 *
 * The endpoint is read-only. It accepts only branchId, withinDays and
 * category; the branch scope is re-derived from the session, `branchId=ALL` is
 * refused, and every unknown or repeated filter is refused.
 */
import type { Response } from 'express';
import { businessDateAD } from '../../../shared/businessDate';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { HR_ALERTS_SQL } from '../models/hrAlerts.repo';
import { listHrJobs } from '../services/hrJobs.service';

const ALERT_FILTERS = new Set(['branchId', 'withinDays', 'category']);
const ALERT_CATEGORIES = [
  'DOCUMENT_EXPIRY',
  'CONTRACT_EXPIRY',
  'PROBATION_END',
  'MISSING_BANK',
  'MISSING_PAN',
  'MISSING_SSF',
] as const;

interface AlertFilters {
  branchId: string | null;
  withinDays: number;
  category: string | null;
}

function readFilters(req: any): AlertFilters {
  const query = req.query || {};
  for (const key of Object.keys(query)) {
    if (!ALERT_FILTERS.has(key)) {
      throw new ApiError(403, `Unknown alert filter "${key}" is not allowed.`);
    }
  }
  for (const key of ALERT_FILTERS) {
    const value = query[key];
    if (value !== undefined && typeof value !== 'string') {
      throw new ApiError(403, `Repeated or structured alert filter "${key}" is not allowed.`);
    }
  }

  const rawBranch = query.branchId;
  if (rawBranch === 'ALL') {
    throw new ApiError(403, 'Forbidden: alerts do not widen to all branches by name.');
  }

  let withinDays = 30;
  if (query.withinDays !== undefined) {
    if (!/^\d+$/.test(query.withinDays)) {
      throw new ApiError(400, 'withinDays must be a whole number between 0 and 365.');
    }
    withinDays = Number(query.withinDays);
    if (withinDays < 0 || withinDays > 365) {
      throw new ApiError(400, 'withinDays must be a whole number between 0 and 365.');
    }
  }

  let category: string | null = null;
  if (query.category !== undefined) {
    if (!(ALERT_CATEGORIES as readonly string[]).includes(query.category)) {
      throw new ApiError(
        400,
        `category must be one of ${ALERT_CATEGORIES.join(', ')}.`
      );
    }
    category = query.category;
  }

  return { branchId: rawBranch || null, withinDays, category };
}

function readScope(
  req: any,
  requestedBranch: string | null
): { branchIds: string[] | null; branchId: string | null } {
  const user = getUserFromReq(req);
  if (!user || !user.id) throw new ApiError(401, 'Unauthorized: Authentication required');

  const allowed = allowedBranchScope(user);
  if (allowed === null) {
    return {
      branchIds: requestedBranch ? [requestedBranch] : null,
      branchId: requestedBranch,
    };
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

function severityFor(row: any): 'OVERDUE' | 'DUE' | 'MISSING' {
  if (typeof row.daysRemaining === 'number') {
    return row.daysRemaining < 0 ? 'OVERDUE' : 'DUE';
  }
  return 'MISSING';
}

function describeAlert(row: any): { title: string; detail: string } {
  switch (row.category) {
    case 'DOCUMENT_EXPIRY':
      return {
        title: `${row.referenceType || 'Document'} expires`,
        detail: `${row.referenceName || row.referenceType || 'Document'} expires on ${row.dueDateAD}.`,
      };
    case 'CONTRACT_EXPIRY':
      return {
        title: 'Contract expires',
        detail: `The employment contract expires on ${row.dueDateAD}.`,
      };
    case 'PROBATION_END':
      return {
        title: 'Probation ends',
        detail: `The probation period ends on ${row.dueDateAD}.`,
      };
    case 'MISSING_BANK':
      return {
        title: 'Missing bank details',
        detail: 'Bank name or bank account number is not recorded.',
      };
    case 'MISSING_PAN':
      return {
        title: 'Missing PAN number',
        detail: 'PAN number is not recorded.',
      };
    case 'MISSING_SSF':
      return {
        title: 'Missing SSF number',
        detail: 'The employee is SSF-eligible but has no SSF number.',
      };
    default:
      return { title: 'HR alert', detail: '' };
  }
}

/** GET /api/hr/alerts — read-only compliance reminders in session scope. */
export async function get_hrAlerts(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const filters = readFilters(req);
  const scope = readScope(req, filters.branchId);
  const asOf = businessDateAD();
  const [result, jobs] = await Promise.all([
    pgPool.query(HR_ALERTS_SQL, [
      asOf,
      filters.withinDays,
      scope.branchIds,
      filters.category,
    ]),
    listHrJobs(pgPool, scope.branchIds, asOf),
  ]);

  const alerts = result.rows.map((row: any) => {
    const severity = severityFor(row);
    const { title, detail } = describeAlert(row);
    return {
      id: row.id,
      category: row.category,
      severity,
      employeeId: row.employeeId,
      employeeCode: row.employeeCode,
      employeeName: row.employeeName,
      branchId: row.branchId,
      branchName: row.branchName,
      dueDateAD: row.dueDateAD ?? null,
      daysRemaining: row.daysRemaining ?? null,
      referenceType: row.referenceType ?? null,
      referenceId: row.referenceId ?? null,
      title,
      detail,
    };
  });

  const byCategory = Object.fromEntries(
    ALERT_CATEGORIES.map((category) => [
      category,
      alerts.filter((alert: any) => alert.category === category).length,
    ])
  );

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    asOfAD: asOf,
    withinDays: filters.withinDays,
    category: filters.category,
    scope: { branchId: scope.branchId },
    summary: {
      total: alerts.length,
      overdue: alerts.filter((alert: any) => alert.severity === 'OVERDUE').length,
      due: alerts.filter((alert: any) => alert.severity === 'DUE').length,
      missing: alerts.filter((alert: any) => alert.severity === 'MISSING').length,
      byCategory,
    },
    // Scheduled HR job failures are a compliance reminder too: the HR Reports
    // screen renders this as a warning banner with the failed job and reason.
    jobFailureWarning: {
      warning: jobs.warning,
      failureCount: jobs.failureCount,
      jobs: jobs.jobs
        .filter((job) => job.warning)
        .map((job) => ({
          key: job.key,
          name: job.name,
          periodKey: job.lastRun?.periodKey || null,
          errorMessage: job.lastRun?.errorMessage || null,
          failedAt: job.lastRun?.createdAt || null,
        })),
    },
    alerts,
  });
}
