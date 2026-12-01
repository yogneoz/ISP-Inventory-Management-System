/**
 * Cheque register HTTP surface.
 *
 *   GET   /api/accounting/cheques          the register (vouchers + manual)
 *   POST  /api/accounting/cheques          record a cheque by hand
 *   PATCH /api/accounting/cheques/:id      record that the bank cleared it
 *
 * The read is `gl-view` gated like the other ledger registers. The two writes
 * are `gl-post` gated and only ever touch `cheque_instruments`: a posted
 * voucher's lifecycle still comes from the reconciliation matches, so nothing
 * here can mark a ledger cheque cleared without a statement line behind it.
 */
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { withReadReplay } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { logAuditEvent } from '../services/audit.service';
import { bsDateOrThrow } from '../utils/bsDate';
import { getUserFromReq } from '../middleware/auth';
import { resolveBranchScope } from './accounting.controller';
import {
  CHEQUE_DIRECTIONS,
  CHEQUE_INSTRUMENT_BY_ID_SQL,
  CHEQUE_INSTRUMENT_EXISTS_SQL,
  CHEQUE_INSTRUMENT_INSERT_SQL,
  CHEQUE_INSTRUMENT_STATUSES,
  CHEQUE_INSTRUMENT_STATUS_SQL,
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

function readText(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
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

/** POST /api/accounting/cheques — record a cheque that has no voucher behind it. */
export async function post_cheque(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const body = req.body || {};
  const chequeNo = readText(body.chequeNo, 100);
  if (!chequeNo) throw new ApiError(400, 'A cheque needs a cheque number.');

  const chequeDateAD = readDate(body.chequeDateAD);
  if (!chequeDateAD) throw new ApiError(400, 'A cheque needs a valid cheque date (YYYY-MM-DD).');

  const direction = String(body.direction ?? 'ISSUED').trim().toUpperCase();
  if (!(CHEQUE_DIRECTIONS as string[]).includes(direction)) {
    throw new ApiError(400, `A cheque is either ${CHEQUE_DIRECTIONS.join(' or ')}.`);
  }

  const party = readText(body.party, 200);
  if (!party) throw new ApiError(400, 'A cheque needs a payee or drawer.');

  const bankName = readText(body.bankName, 120) || null;
  const memo = readText(body.memo, 500) || null;

  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'A cheque amount must be greater than zero.');
  }

  const scope = resolveBranchScope(req, res, body.branchId);
  if (!scope) return;
  if (scope.empty) {
    throw new ApiError(403, 'Forbidden: this account has no branch to file a cheque under.');
  }
  if (!scope.branchId) {
    throw new ApiError(400, 'Choose the branch the cheque belongs to.');
  }

  // The BS half is derived, never client-supplied: an unseeded day refuses the
  // write instead of storing an invented Nepali date.
  const chequeDateBS = await bsDateOrThrow(chequeDateAD);

  const duplicate = await pgPool.query(CHEQUE_INSTRUMENT_EXISTS_SQL, [scope.branchId, chequeNo]);
  if (duplicate.rows[0]) {
    throw new ApiError(409, `Cheque ${chequeNo} is already recorded for this branch.`);
  }

  const id = `chq-${randomUUID()}`;
  let inserted;
  try {
    inserted = await pgPool.query(CHEQUE_INSTRUMENT_INSERT_SQL, [
      id,
      scope.branchId,
      chequeNo,
      chequeDateAD,
      chequeDateBS,
      direction,
      party,
      bankName,
      Math.round(amount * 100) / 100,
      memo,
      getUserFromReq(req)?.email || null,
    ]);
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new ApiError(
        409,
        `Cheque ${chequeNo} is already recorded for this branch.`
      );
    }
    throw err;
  }

  await logAuditEvent(
    req,
    'CREATE_CHEQUE_INSTRUMENT',
    'ACCOUNTING',
    `Recorded cheque ${chequeNo} (${direction.toLowerCase()}, NPR ${amount}) for ${party}`
  );

  return res.status(201).json({
    id,
    branchId: scope.branchId,
    chequeNo,
    chequeDateAD,
    chequeDateBS: inserted.rows[0]?.chequeDateBS || chequeDateBS,
    direction,
    party,
    bankName,
    amount: Math.round(amount * 100) / 100,
    status: inserted.rows[0]?.status || 'UNCLEARED',
    memo,
  });
}

/** PATCH /api/accounting/cheques/:id — record the bank advice for a manual cheque. */
export async function patch_chequeStatus(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const id = String(req.params?.id || '').trim();
  if (!id) throw new ApiError(400, 'A cheque id is required.');

  const status = String(req.body?.status ?? '').trim().toUpperCase();
  if (!(CHEQUE_INSTRUMENT_STATUSES as string[]).includes(status)) {
    throw new ApiError(
      400,
      `A cheque is either ${CHEQUE_INSTRUMENT_STATUSES.join(' or ')}. Post-dated is derived from its date.`
    );
  }

  const existing = (await pgPool.query(CHEQUE_INSTRUMENT_BY_ID_SQL, [id])).rows[0];
  if (!existing) {
    throw new ApiError(
      404,
      'No manual cheque with that id. A cheque on a posted voucher is cleared in Cash & Bank Book, not here.'
    );
  }

  const scope = resolveBranchScope(req, res, existing.branchId);
  if (!scope) return;
  if (scope.empty || (scope.allowed && !scope.allowed.has(existing.branchId))) {
    throw new ApiError(403, 'Forbidden: that cheque belongs to another branch.');
  }

  const updated = (await pgPool.query(CHEQUE_INSTRUMENT_STATUS_SQL, [id, status])).rows[0];

  await logAuditEvent(
    req,
    'UPDATE_CHEQUE_INSTRUMENT',
    'ACCOUNTING',
    `Marked cheque ${existing.chequeNo} ${status.toLowerCase()}`
  );

  return res.json({ id, status: updated?.status || status });
}
