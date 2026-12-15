/**
 * Consumables issue register HTTP surface.
 *
 *   GET /api/consumables/register
 *
 * The register is a PERIOD read, so its window is resolved here, BEFORE any
 * SQL runs: a BS month, quarter or fiscal year arrives as its one canonical
 * selector and the shared resolver turns it into its AD bounds; a typed AD
 * range resolves to itself; a request that names no period is the coded 400
 * `EMPTY_WINDOW` (docs/dual-date-reporting-plan.md §8).
 *
 * The window owns every figure the screen prints:
 *   - the rows are the CONSUMABLE_ISSUE operations whose `date_ad` falls
 *     inside the window;
 *   - the status pill (Logged / Reversed) is read AS OF the window's last day,
 *     so a reversal recorded after that day is not visible in a past window;
 *   - the filtered total, the Logged / Reversed KPI counts and the `all=1`
 *     CSV walk are computed over the same two days.
 *
 * It lives on its own path because `/api/stock-operations` also feeds the
 * other stock panels and its periodless shapes (bootstrap lists, branch
 * lookups) that carry no window.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import {
  buildConsumableRegisterCountQuery,
  buildConsumableRegisterExportQuery,
  buildConsumableRegisterKeysetQuery,
  buildConsumableRegisterSummaryQuery,
  type ConsumableRegisterOptions,
} from '../models/consumablesRegister.repo';
import {
  cursorTimestamp,
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetEnvelope,
  keysetLimit,
  requireLargeTableScope,
} from '../utils/keysetCursor';

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 200;
const EMPTY_COUNTS = { total: 0, logged: 0, reversed: 0 };

/** GET /api/consumables/register?calendar=BS&bsMonth=2083-04&limit=20 */
export async function get_consumablesRegister(req: any, res: Response): Promise<any> {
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

  const { branchId, all, cursor, limit, status } = query;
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

  const opts: ConsumableRegisterOptions = {
    branchScope,
    branchId: globalBranchId,
    status,
    query: query.query,
    from,
    to,
    // The status pill and the KPI counts belong to the window's last day.
    asOf: to,
  };

  const summaryCounts = async () => {
    const summaryQ = buildConsumableRegisterSummaryQuery(opts);
    const summaryR = await pgPool.query(summaryQ.sql, summaryQ.params as any[]);
    return {
      total: Number(summaryR.rows[0]?.total) || 0,
      logged: Number(summaryR.rows[0]?.logged) || 0,
      reversed: Number(summaryR.rows[0]?.reversed) || 0,
    };
  };

  // CSV walk (?all=1): every issue dated in the SAME window, no paging.
  if (String(all ?? '') === '1' || String(all ?? '') === 'true') {
    const exportQ = buildConsumableRegisterExportQuery(opts);
    const countQ = buildConsumableRegisterCountQuery(opts);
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
      table: 'stock_operations',
      cursor,
      limit,
    })
  ) {
    return;
  }

  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'stock_operations', 2);
  if (cursor !== undefined && !parsedCursor) {
    throw new ApiError(400, 'The consumable register cursor is invalid. Reload the register and retry.', {
      code: 'INVALID_CURSOR',
    });
  }

  const size = keysetLimit(limit, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const rowsQ = buildConsumableRegisterKeysetQuery(
    opts,
    parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
    size
  );
  const countQ = buildConsumableRegisterCountQuery(opts);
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
      ? encodeKeysetCursor('stock_operations', [
          cursorTimestamp(last.cursorCreatedAt ?? last.createdAt),
          String(last.id),
        ])
      : null;
  return res.json(
    keysetEnvelope(items, nextCursor, hasMore, {
      totalItems: Number(count.rows[0]?.count) || 0,
      counts,
      window: windowPayload,
    })
  );
}
