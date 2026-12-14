/**
 * Purchase VAT register HTTP surface.
 *
 *   GET /api/accounting/vat-register   the invoices that carry input VAT (or the
 *                                      zero-rated ones the screen's switch shows)
 *
 * The register is a PERIOD read, so its window is resolved here, before any SQL
 * runs: a BS month, quarter or fiscal year arrives as its one canonical selector
 * and is translated to its AD bounds by the shared rule, a plain AD range
 * resolves to itself, and a request that names no period is the coded 400
 * `EMPTY_WINDOW` instead of an unbounded list
 * (docs/dual-date-reporting-plan.md §7).
 *
 * It reads the SAME `purchase_invoices` rows and the SAME filter fragment as
 * Purchase Bills (`/api/purchase-invoices`), so the two registers cannot
 * disagree about an invoice. It lives on its own path on purpose: Purchase Bills
 * and the bootstrap/pending caches still call `/api/purchase-invoices` without a
 * period (a record lookup, a badge count), and that list must stay available.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { resolveBranchScope } from './accounting.controller';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import {
  buildPurchaseInvoiceAggregateQuery,
  buildPurchaseInvoiceKeysetQuery,
  buildPurchaseInvoicePagedQuery,
  buildPurchaseInvoiceStatusCountQuery,
  type PurchaseInvoiceQueryOptions,
} from '../models/procurement.repo';
import {
  cursorTimestamp,
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetEnvelope,
  keysetLimit,
  keysetRowsSoFar,
  requireLargeTableScope,
} from '../utils/keysetCursor';

const VAT_TYPES = ['TAXABLE', 'ZERO'] as const;
type VatType = (typeof VAT_TYPES)[number];

/** `TAXABLE` (has input VAT) or `ZERO` (none); absent means the whole register. */
function readVatType(value: unknown): VatType | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = String(value).toUpperCase();
  if (text === 'TAXABLE') return 'TAXABLE';
  if (text === 'ZERO' || text === '0%') return 'ZERO';
  throw new ApiError(400, `Unsupported VAT slice. Use one of ${VAT_TYPES.join(', ')}.`);
}

/** GET /api/accounting/vat-register?calendar=BS&bsMonth=2083-05&limit=25 */
export async function get_vatRegister(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const scope = resolveBranchScope(req, res);
  if (!scope) return;

  const vatType = readVatType(req.query?.vatType);
  const query = req.query || {};
  const hasPeriod = ['from', 'to', 'bsMonth', 'bsQuarter', 'bsFiscalYear'].some(
    (key) => typeof query[key] === 'string' && String(query[key]).trim() !== ''
  );
  if (!hasPeriod) {
    throw new ApiError(400, 'A period is required: from/to, bsMonth, bsQuarter or bsFiscalYear.', {
      code: 'EMPTY_WINDOW',
    });
  }

  const window = await resolveStatementWindow(pgPool, query, 'TRIAL_BALANCE', {
    branchId: scope.branchId || null,
    empty: Boolean(scope.empty),
  });
  const from = window.from as string;
  const to = window.to;
  const windowPayload = reportingWindowPayload(window.periodWindow);

  const cursor = req.query?.cursor;
  const limit = req.query?.limit;
  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (wantsCursor && !requireLargeTableScope(res, {
    branchId: req.query?.branchId,
    dateFrom: from,
    dateTo: to,
    report: true,
    table: 'purchase_invoices',
    cursor,
    limit,
  })) return;

  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'purchase_invoices', 2);
  if (cursor !== undefined && !parsedCursor) {
    return res.status(400).json({
      code: 'INVALID_CURSOR',
      message: 'The VAT register cursor is invalid. Reload the register and retry.',
    });
  }

  const opts: PurchaseInvoiceQueryOptions = {
    branchId: scope.branchId || null,
    query: req.query?.query,
    supplier: req.query?.supplier,
    vatType,
    dateFromAD: from,
    dateToAD: to,
  };

  if (scope.empty) {
    return res.json(keysetEnvelope([], null, false, {
      totalItems: 0,
      statusCounts: {},
      sums: { taxable: 0, vat: 0, grand: 0, unpaid: 0 },
      window: windowPayload,
    }));
  }

  const countsAndSums = async () => {
    const aggQ = buildPurchaseInvoiceAggregateQuery(opts);
    const statusQ = buildPurchaseInvoiceStatusCountQuery(opts);
    const [aggR, statusR] = await Promise.all([
      pgPool.query(aggQ.sql, aggQ.params as any[]),
      pgPool.query(statusQ.sql, statusQ.params as any[]),
    ]);
    const agg = aggR.rows[0] || {};
    const statusCounts: Record<string, number> = {};
    for (const row of statusR.rows) statusCounts[String(row.status)] = Number(row.count);
    return {
      totalItems: Number(agg.count || 0),
      statusCounts,
      sums: {
        taxable: Number(agg.taxable_sum || 0),
        vat: Number(agg.vat_sum || 0),
        grand: Number(agg.grand_sum || 0),
        unpaid: Number(agg.unpaid_sum || 0),
      },
    };
  };

  // CSV export (?all=1): every filtered row in the SAME window, no paging.
  if (req.query?.all === '1' || req.query?.all === 'true') {
    const [meta, listQ] = await Promise.all([
      countsAndSums(),
      Promise.resolve(buildPurchaseInvoicePagedQuery(opts)),
    ]);
    const r = await pgPool.query(listQ.sql, listQ.params as any[]);
    return res.json(keysetEnvelope(r.rows, null, false, { ...meta, window: windowPayload }));
  }

  const size = keysetLimit(limit, 25, 500);
  const [meta, listQ] = await Promise.all([
    countsAndSums(),
    Promise.resolve(
      buildPurchaseInvoiceKeysetQuery(
        opts,
        parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
        size
      )
    ),
  ]);
  const r = await pgPool.query(listQ.sql, listQ.params as any[]);
  const hasMore = r.rows.length > size;
  const items = hasMore ? r.rows.slice(0, size) : r.rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last
    ? encodeKeysetCursor(
        'purchase_invoices',
        [cursorTimestamp(last.createdAt), String(last.id)],
        keysetRowsSoFar(cursor, 'purchase_invoices') + items.length
      )
    : null;
  return res.json(keysetEnvelope(items, nextCursor, hasMore, { ...meta, window: windowPayload }));
}
