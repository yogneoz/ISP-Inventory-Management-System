/**
 * Physical Stock Audit HTTP surface.
 *
 *   GET /api/stock-audit/register
 *
 * The consolidated audit matrix is a PERIOD report, so its window is resolved
 * here, BEFORE any SQL runs: a BS month, quarter or fiscal year arrives as its
 * one canonical selector and the shared resolver turns it into its AD bounds; a
 * typed AD range resolves to itself; a request that names no period is the
 * coded 400 `EMPTY_WINDOW` (docs/dual-date-reporting-plan.md §8).
 *
 * The payload carries the resolved `window`, one row per product/branch pair
 * (book quantity AT the window end, counted quantity from the latest audit
 * inside it, and their variance) and the window's own audit submissions.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import {
  buildStockAuditQuery,
  buildStockAuditRequestsQuery,
  type StockAuditScope,
} from '../models/stockAuditRegister.repo';

/** A matrix lists product/branch pairs, not movements: one bounded read. */
const STOCK_AUDIT_ROW_CAP = 5000;
const STOCK_AUDIT_REQUEST_CAP = 500;

/** GET /api/stock-audit/register?calendar=BS&bsMonth=2083-05 */
export async function get_stockAuditRegister(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const query = req.query || {};
  const hasPeriod = ['from', 'to', 'bsMonth', 'bsQuarter', 'bsFiscalYear'].some(
    (key) => typeof query[key] === 'string' && String(query[key]).trim() !== ''
  );
  if (!hasPeriod) {
    throw new ApiError(400, 'A period is required: from/to, bsMonth, bsQuarter or bsFiscalYear.', {
      code: 'EMPTY_WINDOW',
    });
  }

  const { branchId } = query;
  const user = req.user;
  let branchScope: string[] | undefined;
  let globalBranchId: unknown;
  let noBranches = false;
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requestedBranchId = typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
    if (requestedBranchId && !allowed.has(requestedBranchId)) {
      throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
    }
    branchScope = requestedBranchId ? [requestedBranchId] : [...allowed];
    noBranches = allowed.size === 0;
  } else {
    globalBranchId = branchId;
  }

  const window = await resolveStatementWindow(pgPool, query, 'TRIAL_BALANCE', {
    branchId: typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : null,
    empty: noBranches,
  });
  const windowPayload = reportingWindowPayload(window.periodWindow);
  const from = window.from as string;
  const to = window.to;

  if (noBranches) {
    return res.json({ rows: [], audits: [], window: windowPayload, capped: false });
  }

  const scope: StockAuditScope = { branchScope, branchId: globalBranchId };
  const rowQuery = buildStockAuditQuery(scope, from, to, STOCK_AUDIT_ROW_CAP);
  const r = await pgPool.query(rowQuery.sql, rowQuery.params);
  const auditQuery = buildStockAuditRequestsQuery(scope, from, to, STOCK_AUDIT_REQUEST_CAP);
  const a = await pgPool.query(auditQuery.sql, auditQuery.params);
  return res.json({
    rows: r.rows,
    audits: a.rows,
    window: windowPayload,
    capped: r.rows.length >= STOCK_AUDIT_ROW_CAP,
  });
}
