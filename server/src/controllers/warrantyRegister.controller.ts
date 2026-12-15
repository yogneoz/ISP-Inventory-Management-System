/**
 * Warranty coverage register HTTP surface.
 *
 *   GET /api/warranties/register?coverageType=VENDOR|SELLER
 *
 * The warranty register is a PERIOD read, so its window is resolved here,
 * BEFORE any SQL runs: a BS month, quarter or fiscal year arrives as its one
 * canonical selector and the shared resolver turns it into its AD bounds; a
 * typed AD range resolves to itself; a request that names no period is the
 * coded 400 `EMPTY_WINDOW` (docs/dual-date-reporting-plan.md §8).
 *
 * The window owns every figure the screen prints:
 *   - the rows are the coverages whose warranty START falls inside the window;
 *   - the state pill (Valid / Expiring soon / Expired / Returned) and the
 *     `daysRemaining` column are read AS OF the window's last day, so a past
 *     BS month reports the coverages that were valid, expiring or expired at
 *     that month's end;
 *   - the filtered total, the three state counts (the KPI cards) and the
 *     `all=1` CSV walk are computed over the same two days.
 *
 * It lives on its own path because `/api/warranties/vendor|seller` also
 * answer lookups (capture prefill, claims context) that carry no period.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import {
  buildWarrantyCountQuery,
  buildWarrantyExportQuery,
  buildWarrantyKeysetQuery,
  buildWarrantySummaryQuery,
  type WarrantyQueryOptions,
} from '../models/warranty.repo';
import {
  cursorTimestamp,
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetEnvelope,
  keysetLimit,
  requireLargeTableScope,
} from '../utils/keysetCursor';

const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 200;
const EMPTY_COUNTS = { total: 0, valid: 0, expiring: 0, expired: 0 };

/** GET /api/warranties/register?coverageType=VENDOR&calendar=BS&bsMonth=2083-04 */
export async function get_warrantyRegister(req: any, res: Response): Promise<any> {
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

  const coverageType = String(query.coverageType || '').trim().toUpperCase();
  if (coverageType !== 'VENDOR' && coverageType !== 'SELLER') {
    throw new ApiError(400, 'coverageType is required: VENDOR or SELLER.', {
      code: 'INVALID_COVERAGE_TYPE',
    });
  }

  const { branchId, all, cursor, limit } = query;
  const user = req.user;
  let branchScope: string[] | undefined;
  let globalBranchId: unknown;
  let noBranches = false;
  // Branch scoping: non-global users may only read their own branches.
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requestedBranchId =
      typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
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

  // A scoped account with no branch reads nothing, but its payload still names
  // the window it was asked for.
  if (noBranches) {
    if (String(all ?? '') === '1' || String(all ?? '') === 'true') {
      return res.json({ data: [], totalItems: 0, counts: EMPTY_COUNTS, window: windowPayload });
    }
    return res.json(keysetEnvelope([], null, false, { totalItems: 0, counts: EMPTY_COUNTS, window: windowPayload }));
  }

  const opts: WarrantyQueryOptions = {
    coverageType: coverageType as WarrantyQueryOptions['coverageType'],
    branchScope,
    branchId: globalBranchId,
    query: query.query,
    status: query.status,
    category: query.category,
    startFrom: from,
    startTo: to,
    // The state pill and the three KPI counts belong to the window's last day.
    asOf: to,
  };

  const summaryCounts = async () => {
    const summaryQ = buildWarrantySummaryQuery(opts);
    const summaryR = await pgPool.query(summaryQ.sql, summaryQ.params as any[]);
    return {
      total: Number(summaryR.rows[0]?.total) || 0,
      valid: Number(summaryR.rows[0]?.valid) || 0,
      expiring: Number(summaryR.rows[0]?.expiring) || 0,
      expired: Number(summaryR.rows[0]?.expired) || 0,
    };
  };

  // CSV export (?all=1): every covered unit started in the SAME window, no paging.
  if (String(all ?? '') === '1' || String(all ?? '') === 'true') {
    const exportQ = buildWarrantyExportQuery(opts);
    const countQ = buildWarrantyCountQuery(opts);
    const [rows, count, counts] = await Promise.all([
      pgPool.query(exportQ.sql, exportQ.params as any[]),
      pgPool.query(countQ.sql, countQ.params as any[]),
      summaryCounts(),
    ]);
    return res.json({
      data: rows.rows,
      totalItems: Number(count.rows[0]?.count) || 0,
      counts,
      window: windowPayload,
    });
  }

  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (
    wantsCursor &&
    !requireLargeTableScope(res, {
      branchId,
      dateFrom: from,
      dateTo: to,
      report: true,
      table: 'warranty_coverages',
      cursor,
      limit,
    })
  ) {
    return;
  }

  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'warranty_coverages', 2);
  if (cursor !== undefined && !parsedCursor) {
    throw new ApiError(400, 'The warranty cursor is invalid. Reload the register and retry.', {
      code: 'INVALID_CURSOR',
    });
  }

  const size = keysetLimit(limit, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const rowsQ = buildWarrantyKeysetQuery(
    opts,
    parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
    size
  );
  const countQ = buildWarrantyCountQuery(opts);
  const [rows, count, counts] = await Promise.all([
    pgPool.query(rowsQ.sql, rowsQ.params as any[]),
    pgPool.query(countQ.sql, countQ.params as any[]),
    summaryCounts(),
  ]);
  const hasMore = rows.rows.length > size;
  const items = hasMore ? rows.rows.slice(0, size) : rows.rows;
  const last = items[items.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeKeysetCursor('warranty_coverages', [cursorTimestamp(last.cursorCreatedAt ?? last.createdAt), String(last.id)])
      : null;
  return res.json(
    keysetEnvelope(items, nextCursor, hasMore, {
      totalItems: Number(count.rows[0]?.count) || 0,
      counts,
      window: windowPayload,
    })
  );
}
