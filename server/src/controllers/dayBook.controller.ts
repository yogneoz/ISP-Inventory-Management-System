/**
 * Day Book HTTP surface — GET /api/accounting/day-book.
 *
 * The read is a ledger read: it is gated by `gl-view` on the route and repeats
 * the session branch check here, so a future registration mistake cannot widen
 * one branch's documents to the company.
 *
 * Both ends of the range are required. A day book without a start would scan
 * every partition of every document table; the screen always sends the period
 * it shows, so a missing bound is a client bug and is answered with a 400.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { withReadReplay } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { resolveBranchScope } from './accounting.controller';
import {
  DAY_BOOK_KINDS,
  DAY_BOOK_SQL,
  type DayBookKind,
  type DayBookRow,
} from '../models/dayBook.repo';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function readDate(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? null : value;
}

function readKind(value: unknown): DayBookKind | null | undefined {
  if (value === undefined || value === null || value === '' || value === 'ALL') return null;
  const text = String(value).toUpperCase();
  return (DAY_BOOK_KINDS as string[]).includes(text) ? (text as DayBookKind) : undefined;
}

export interface DayBookResponse {
  from: string;
  to: string;
  branchId: string | null;
  kind: DayBookKind | null;
  rows: DayBookRow[];
  totals: {
    documents: number;
    amount: number;
    byKind: Record<string, number>;
  };
  generatedAt: string;
}

/** GET /api/accounting/day-book?from=YYYY-MM-DD&to=YYYY-MM-DD */
export async function get_dayBook(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const from = readDate(req.query?.from);
  const to = readDate(req.query?.to);
  if (!from) throw new ApiError(400, 'A day book needs a valid from date (YYYY-MM-DD).');
  if (!to) throw new ApiError(400, 'A day book needs a valid to date (YYYY-MM-DD).');
  if (from > to) throw new ApiError(400, 'The from date must not be after the to date.');

  const kind = readKind(req.query?.kind);
  if (kind === undefined) {
    throw new ApiError(400, `Unsupported document kind. Use one of ${DAY_BOOK_KINDS.join(', ')}.`);
  }

  const scope = resolveBranchScope(req, res);
  if (!scope) return;

  const rows: DayBookRow[] = scope.empty
    ? []
    : (
        await withReadReplay(() =>
          pgPool.query(DAY_BOOK_SQL, [from, to, scope.branchId || null, kind || null])
        )
      ).rows;

  const byKind: Record<string, number> = {};
  let amount = 0;
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] || 0) + 1;
    amount += Number(row.amount) || 0;
  }

  const body: DayBookResponse = {
    from,
    to,
    branchId: scope.branchId || null,
    kind: kind || null,
    rows,
    totals: {
      documents: rows.length,
      amount: Math.round(amount * 100) / 100,
      byKind,
    },
    generatedAt: new Date().toISOString(),
  };
  return res.json(body);
}
