/**
 * Stock Movement Ledger HTTP surface.
 *
 *   GET /api/stock-movements/register
 *
 * The ledger is a PERIOD read, so its window is resolved here, BEFORE any SQL
 * runs: a BS month, quarter or fiscal year arrives as its one canonical
 * selector and is translated to its AD bounds by the shared rule, a typed AD
 * range resolves to itself, and a request that names no period is the coded 400
 * `EMPTY_WINDOW` (docs/dual-date-reporting-plan.md §8).
 *
 * The payload carries the resolved `window`, the page of movements inside it,
 * the window's `totals`, the footer's `totalItems`, and the exact
 * `opening` balances for the whole window. Opening is computed in SQL from the
 * authoritative stock baseline minus every later movement, so paging (or the
 * export cap) can never move it.
 *
 * `/api/transaction-logs` is untouched: the dashboard and the audit trail still
 * read it without a period.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import {
  buildMovementCountQuery,
  buildMovementExportQuery,
  buildMovementKeysetQuery,
  buildMovementOpeningQuery,
  buildMovementWindowTotalsQuery,
  type MovementScope,
} from '../models/stockMovementRegister.repo';
import {
  cursorTimestamp,
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetEnvelope,
  keysetLimit,
  keysetRowsSoFar,
  requireLargeTableScope,
} from '../utils/keysetCursor';

/** Hard cap for the `all=1` CSV walk, mirroring the movement export cap. */
const MOVEMENT_EXPORT_CAP = 5000;

/** GET /api/stock-movements/register?calendar=BS&bsMonth=2083-05&limit=25 */
export async function get_stockMovementRegister(req: any, res: Response): Promise<any> {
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

  const { branchId, cursor, limit, all } = query;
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
    return res.json(keysetEnvelope([], null, false, {
      window: windowPayload,
      opening: [],
      totals: [],
      totalItems: 0,
      capped: false,
    }));
  }

  const scope: MovementScope = { branchScope, branchId: globalBranchId };

  const aggregates = async () => {
    const openingQ = buildMovementOpeningQuery(scope, from);
    const totalsQ = buildMovementWindowTotalsQuery(scope, from, to);
    const countQ = buildMovementCountQuery(scope, from, to);
    const [openingR, totalsR, countR] = await Promise.all([
      pgPool.query(openingQ.sql, openingQ.params),
      pgPool.query(totalsQ.sql, totalsQ.params),
      pgPool.query(countQ.sql, countQ.params),
    ]);
    return {
      opening: openingR.rows,
      totals: totalsR.rows,
      totalItems: Number(countR.rows[0]?.count || 0),
    };
  };

  // CSV export (?all=1): every filtered row in the SAME window, no paging.
  if (all === '1' || all === 'true') {
    const [meta, listQ] = await Promise.all([aggregates(), Promise.resolve(
      buildMovementExportQuery(scope, from, to, MOVEMENT_EXPORT_CAP)
    )]);
    const r = await pgPool.query(listQ.sql, listQ.params);
    return res.json(keysetEnvelope(r.rows, null, false, {
      ...meta,
      window: windowPayload,
      capped: meta.totalItems > r.rows.length,
    }));
  }

  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (wantsCursor && !requireLargeTableScope(res, {
    branchId, dateFrom: from, dateTo: to, report: true,
    table: 'transaction_logs', cursor, limit,
  })) return;

  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'transaction_logs', 3);
  if (cursor !== undefined && !parsedCursor) {
    throw new ApiError(400, 'The movement ledger cursor is invalid. Reload the ledger and retry.', {
      code: 'INVALID_CURSOR',
    });
  }

  const size = keysetLimit(limit, 25, 500);
  const [meta, listQ] = await Promise.all([aggregates(), Promise.resolve(
    buildMovementKeysetQuery(
      scope,
      from,
      to,
      parsedCursor
        ? [String(parsedCursor[0]), String(parsedCursor[1]), String(parsedCursor[2])]
        : undefined,
      size
    )
  )]);
  const r = await pgPool.query(listQ.sql, listQ.params);
  const hasMore = r.rows.length > size;
  const items = hasMore ? r.rows.slice(0, size) : r.rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last
    ? encodeKeysetCursor(
        'transaction_logs',
        [cursorTimestamp(last.recordedAt ?? last.timestampAD), cursorTimestamp(last.timestampAD), String(last.id)],
        keysetRowsSoFar(cursor, 'transaction_logs') + items.length
      )
    : null;
  return res.json(keysetEnvelope(items, nextCursor, hasMore, {
    ...meta,
    window: windowPayload,
    capped: false,
  }));
}
