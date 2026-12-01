/**
 * Cheque register HTTP surface — GET /api/accounting/cheques.
 *
 * Read-only and `gl-view` gated, like the other ledger registers. The lifecycle
 * status is derived by the read model from the reconciliation matches, so this
 * controller has nothing to write and no state to repair.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { withReadReplay } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { resolveBranchScope } from './accounting.controller';
import {
  CHEQUE_REGISTER_SQL,
  CHEQUE_STATUSES,
  type ChequeRow,
  type ChequeStatus,
} from '../models/chequeRegister.repo';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function readDate(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? null : value;
}

function readStatus(value: unknown): ChequeStatus | null | undefined {
  if (value === undefined || value === null || value === '' || value === 'ALL') return null;
  const text = String(value).toUpperCase();
  return (CHEQUE_STATUSES as string[]).includes(text) ? (text as ChequeStatus) : undefined;
}

export interface ChequeRegisterResponse {
  from: string;
  to: string;
  branchId: string | null;
  status: ChequeStatus | null;
  rows: ChequeRow[];
  totals: {
    cheques: number;
    amount: number;
    cleared: number;
    uncleared: number;
    pending: number;
    /** Value of everything not yet cleared, the cash-flow figure. */
    unclearedAmount: number;
  };
  generatedAt: string;
}

/** GET /api/accounting/cheques?from=YYYY-MM-DD&to=YYYY-MM-DD */
export async function get_cheques(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const from = readDate(req.query?.from);
  const to = readDate(req.query?.to);
  if (!from) throw new ApiError(400, 'A cheque register needs a valid from date (YYYY-MM-DD).');
  if (!to) throw new ApiError(400, 'A cheque register needs a valid to date (YYYY-MM-DD).');
  if (from > to) throw new ApiError(400, 'The from date must not be after the to date.');

  const status = readStatus(req.query?.status);
  if (status === undefined) {
    throw new ApiError(400, `Unsupported cheque status. Use one of ${CHEQUE_STATUSES.join(', ')}.`);
  }

  const scope = resolveBranchScope(req, res);
  if (!scope) return;

  const rows: ChequeRow[] = scope.empty
    ? []
    : (
        await withReadReplay(() =>
          pgPool.query(CHEQUE_REGISTER_SQL, [from, to, scope.branchId || null, status || null])
        )
      ).rows;

  const totals = {
    cheques: rows.length,
    amount: 0,
    cleared: 0,
    uncleared: 0,
    pending: 0,
    unclearedAmount: 0,
  };
  for (const row of rows) {
    const value = Number(row.amount) || 0;
    totals.amount += value;
    if (row.status === 'CLEARED') totals.cleared += 1;
    if (row.status === 'UNCLEARED') totals.uncleared += 1;
    if (row.status === 'PENDING') totals.pending += 1;
    if (row.status !== 'CLEARED') totals.unclearedAmount += value;
  }
  totals.amount = Math.round(totals.amount * 100) / 100;
  totals.unclearedAmount = Math.round(totals.unclearedAmount * 100) / 100;

  const body: ChequeRegisterResponse = {
    from,
    to,
    branchId: scope.branchId || null,
    status: status || null,
    rows,
    totals,
    generatedAt: new Date().toISOString(),
  };
  return res.json(body);
}
