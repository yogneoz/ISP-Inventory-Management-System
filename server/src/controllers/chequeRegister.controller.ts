/**
 * Cheque register HTTP surface.
 *
 *   GET    /api/accounting/cheques            the register (vouchers + instruments)
 *   POST   /api/accounting/cheques            record a cheque by hand
 *   PATCH  /api/accounting/cheques/:id        correct any field, or record the
 *                                             bank advice (status + clearedOn)
 *   POST   /api/accounting/cheques/:id/post   post the cleared cheque to the
 *                                             ledger, settling its credit invoice
 *   POST   /api/accounting/cheques/:id/cancel cancel it: the settlement was cash
 *   DELETE /api/accounting/cheques/:id        remove an unposted row entirely
 *
 * The read is `gl-view` gated like the other ledger registers. Every write is
 * `gl-post` gated and only ever touches `cheque_instruments` (plus the journal
 * the posting action creates): a posted voucher's lifecycle still comes from the
 * reconciliation matches, so nothing here can mark a ledger cheque cleared
 * without a statement line behind it.
 */
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { businessDateAD } from '../../../shared/businessDate';
import { getPgConnected, pgPool, withTransaction } from '../app';
import { withReadReplay } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { logAuditEvent } from '../services/audit.service';
import { postChequeClearance } from '../services/chequePosting.service';
import { bsDateOrThrow } from '../utils/bsDate';
import { getUserFromReq } from '../middleware/auth';
import { resolveBranchScope } from './accounting.controller';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import {
  CHEQUE_DIRECTIONS,
  CHEQUE_INSTRUMENT_BY_ID_SQL,
  CHEQUE_INSTRUMENT_CANCEL_SQL,
  CHEQUE_INSTRUMENT_DELETE_SQL,
  CHEQUE_INSTRUMENT_EXISTS_SQL,
  CHEQUE_INSTRUMENT_INSERT_SQL,
  CHEQUE_INSTRUMENT_POSTED_SQL,
  CHEQUE_INSTRUMENT_STATUSES,
  CHEQUE_INSTRUMENT_UPDATE_SQL,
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
  /** The reporting window the read resolved from, in both calendars. */
  window: ReturnType<typeof reportingWindowPayload>;
  branchId: string | null;
  status: ChequeStatus | null;
  rows: ChequeRow[];
  totals: {
    cheques: number;
    amount: number;
    cleared: number;
    uncleared: number;
    pending: number;
    cancelled: number;
    /** Value of everything still on its way to the bank, the cash-flow figure. */
    unclearedAmount: number;
  };
  generatedAt: string;
}

/** GET /api/accounting/cheques?from=YYYY-MM-DD&to=YYYY-MM-DD */
export async function get_cheques(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const status = readStatus(req.query?.status);
  if (status === undefined) {
    throw new ApiError(400, `Unsupported cheque status. Use one of ${CHEQUE_STATUSES.join(', ')}.`);
  }

  const scope = resolveBranchScope(req, res);
  if (!scope) return;

  // The register is a period read, so the applied window is resolved HERE,
  // before any SQL runs: a BS month, quarter or fiscal year arrives as its one
  // canonical selector and is translated to its AD bounds, and a plain AD range
  // resolves to itself (docs/dual-date-reporting-plan.md §7). A bare request is
  // the coded 400 `EMPTY_WINDOW` instead of a defaulted fiscal-year-to-date
  // window, because a register reads the period its caller named.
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
    cancelled: 0,
    unclearedAmount: 0,
  };
  for (const row of rows) {
    const value = Number(row.amount) || 0;
    totals.amount += value;
    if (row.status === 'CLEARED') totals.cleared += 1;
    if (row.status === 'UNCLEARED') totals.uncleared += 1;
    if (row.status === 'PENDING') totals.pending += 1;
    if (row.status === 'CANCELLED') totals.cancelled += 1;
    // A cleared cheque is money in the bank and a cancelled one never arrives;
    // the figure reads as the pipeline, not as a book of history.
    if (row.status === 'UNCLEARED' || row.status === 'PENDING') {
      totals.unclearedAmount += value;
    }
  }
  totals.amount = Math.round(totals.amount * 100) / 100;
  totals.unclearedAmount = Math.round(totals.unclearedAmount * 100) / 100;

  const body: ChequeRegisterResponse = {
    from,
    to,
    window: reportingWindowPayload(window.periodWindow),
    branchId: scope.branchId || null,
    status: status || null,
    rows,
    totals,
    generatedAt: new Date().toISOString(),
  };
  return res.json(body);
}

/**
 * Refuse a write outside the operator's branch. Shared by every instrument
 * action, so no path can forget the custody rule.
 */
function assertBranch(req: any, res: Response, branchId: string): boolean {
  const scope = resolveBranchScope(req, res, branchId);
  if (!scope) return false;
  if (scope.empty || (scope.allowed && !scope.allowed.has(branchId))) {
    throw new ApiError(403, 'Forbidden: that cheque belongs to another branch.');
  }
  return true;
}

/**
 * The instrument a write is aimed at, or a 404 that explains where a voucher
 * cheque is corrected instead. Every action needs the stored row first.
 */
async function loadInstrument(id: string): Promise<any> {
  const existing = (await pgPool.query(CHEQUE_INSTRUMENT_BY_ID_SQL, [id])).rows[0];
  if (!existing) {
    throw new ApiError(
      404,
      'No manual cheque with that id. A cheque on a posted voucher is corrected in Cash & Bank Book, not here.'
    );
  }
  return existing;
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
  const partyId = readText(body.partyId, 100) || null;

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
      null,
      null,
      null,
      partyId,
    ]);
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new ApiError(409, `Cheque ${chequeNo} is already recorded for this branch.`);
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
    partyId,
    bankName,
    amount: Math.round(amount * 100) / 100,
    status: inserted.rows[0]?.status || 'UNCLEARED',
    memo,
  });
}

/** PATCH /api/accounting/cheques/:id — correct any field, or record the bank advice. */
export async function patch_cheque(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const id = String(req.params?.id || '').trim();
  if (!id) throw new ApiError(400, 'A cheque id is required.');

  const existing = await loadInstrument(id);
  if (!assertBranch(req, res, existing.branchId)) return;

  if (existing.status === 'CANCELLED') {
    throw new ApiError(
      400,
      `Cheque ${existing.chequeNo} was cancelled (${existing.cancelReason || 'no reason given'}); a cancelled cheque is closed. Record a new instrument instead.`
    );
  }

  const body = req.body || {};
  const given = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const posted = Boolean(existing.postedJournalId);
  if (posted) {
    const locked = ['chequeNo', 'chequeDateAD', 'direction', 'party', 'partyId', 'amount', 'status'].filter(given);
    if (locked.length > 0) {
      throw new ApiError(
        400,
        `Cheque ${existing.chequeNo} is already posted to the ledger; only its notes, bank and clearance date can still change. Reverse the journal in Voucher Entries to change the money.`
      );
    }
  }

  const chequeNo = given('chequeNo') ? readText(body.chequeNo, 100) : existing.chequeNo;
  if (!chequeNo) throw new ApiError(400, 'A cheque needs a cheque number.');

  const chequeDateAD = given('chequeDateAD')
    ? readDate(body.chequeDateAD)
    : existing.chequeDateAD;
  if (!chequeDateAD) throw new ApiError(400, 'A cheque needs a valid cheque date (YYYY-MM-DD).');

  const direction = given('direction')
    ? String(body.direction ?? '').trim().toUpperCase()
    : existing.direction;
  if (!(CHEQUE_DIRECTIONS as string[]).includes(direction)) {
    throw new ApiError(400, `A cheque is either ${CHEQUE_DIRECTIONS.join(' or ')}.`);
  }

  const party = given('party') ? readText(body.party, 200) : String(existing.party || '');
  if (!party) throw new ApiError(400, 'A cheque needs a payee or drawer.');
  const partyId = given('partyId') ? readText(body.partyId, 100) || null : existing.partyId || null;

  const bankName = given('bankName')
    ? readText(body.bankName, 120) || null
    : existing.bankName;
  const memo = given('memo') ? readText(body.memo, 500) || null : existing.memo;

  const amount = given('amount') ? Number(body.amount) : Number(existing.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'A cheque amount must be greater than zero.');
  }

  const status = given('status')
    ? String(body.status ?? '').trim().toUpperCase()
    : existing.status;
  if (status === 'CANCELLED') {
    throw new ApiError(
      400,
      'Cancelling a cheque needs a reason; use the cancel action rather than editing the status.'
    );
  }
  if (!(CHEQUE_INSTRUMENT_STATUSES as string[]).includes(status)) {
    throw new ApiError(
      400,
      `A cheque is either UNCLEARED or CLEARED. Post-dated is derived from its date; cancellation is its own action.`
    );
  }

  // The BS half belongs to the AD date. An unchanged date keeps the stored BS
  // (it was derived when the cheque was recorded); a moved date is re-derived,
  // and an unseeded day refuses the write instead of inventing one.
  const chequeDateBS =
    chequeDateAD === existing.chequeDateAD
      ? existing.chequeDateBS
      : await bsDateOrThrow(chequeDateAD);

  // The clearance date is evidence, so it is only kept beside a CLEARED status:
  // marking a cheque uncleared again clears the day the bank reported.
  const clearedOn: string | null =
    status === 'CLEARED'
      ? given('clearedOn')
        ? readDate(body.clearedOn)
        : String(existing.clearedOn || businessDateAD())
      : null;
  if (status === 'CLEARED' && !clearedOn) {
    throw new ApiError(400, 'The clearance date must be a valid date (YYYY-MM-DD).');
  }
  if (clearedOn && clearedOn < chequeDateAD) {
    throw new ApiError(400, 'A cheque cannot clear before its own cheque date.');
  }
  if (status !== 'CLEARED' && given('clearedOn') && body.clearedOn) {
    throw new ApiError(400, 'Only a cleared cheque carries a clearance date.');
  }

  if (chequeNo !== existing.chequeNo) {
    const duplicate = await pgPool.query(CHEQUE_INSTRUMENT_EXISTS_SQL, [
      existing.branchId,
      chequeNo,
    ]);
    if (duplicate.rows[0] && duplicate.rows[0].id !== id) {
      throw new ApiError(409, `Cheque ${chequeNo} is already recorded for this branch.`);
    }
  }

  const rounded = Math.round(amount * 100) / 100;
  let updated;
  try {
    updated = await pgPool.query(CHEQUE_INSTRUMENT_UPDATE_SQL, [
      id,
      chequeNo,
      chequeDateAD,
      chequeDateBS,
      direction,
      party,
      bankName,
      rounded,
      memo,
      status,
      clearedOn,
      partyId,
    ]);
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new ApiError(409, `Cheque ${chequeNo} is already recorded for this branch.`);
    }
    throw err;
  }

  const changed: string[] = [];
  if (chequeNo !== existing.chequeNo) changed.push(`number ${existing.chequeNo} → ${chequeNo}`);
  if (chequeDateAD !== existing.chequeDateAD) {
    changed.push(`date ${existing.chequeDateAD} → ${chequeDateAD}`);
  }
  if (direction !== existing.direction) changed.push(`direction ${direction.toLowerCase()}`);
  if (party !== existing.party) changed.push(`payee → ${party}`);
  if (rounded !== Number(existing.amount)) changed.push(`amount NPR ${existing.amount} → ${rounded}`);
  if (status !== existing.status) {
    changed.push(
      status === 'CLEARED' ? `cleared on ${clearedOn}` : 'marked uncleared'
    );
  } else if (clearedOn && clearedOn !== existing.clearedOn) {
    changed.push(`clearance date ${existing.clearedOn || 'unset'} → ${clearedOn}`);
  }
  await logAuditEvent(
    req,
    'UPDATE_CHEQUE_INSTRUMENT',
    'ACCOUNTING',
    changed.length
      ? `Corrected cheque ${chequeNo}: ${changed.join(', ')}`
      : `Re-saved cheque ${chequeNo} with no changes`
  );

  return res.json({
    id,
    branchId: existing.branchId,
    chequeNo,
    chequeDateAD,
    chequeDateBS: updated?.rows?.[0]?.chequeDateBS || chequeDateBS,
    direction,
    party,
    partyId,
    bankName,
    amount: rounded,
    status: updated?.rows?.[0]?.status || status,
    clearedOn,
    memo,
    sourceDocType: existing.sourceDocType || null,
    sourceDocId: existing.sourceDocId || null,
    sourceDocNo: existing.sourceDocNo || null,
    postedJournalId: existing.postedJournalId || null,
  });
}

/**
 * POST /api/accounting/cheques/:id/post — the cheque cleared, so settle it.
 *
 * Refused until the bank advice is recorded (CLEARED), refused twice, and
 * refused for an instrument that was cancelled. The journal, the invoice's paid
 * amount and the link back to the instrument commit together.
 */
export async function post_cheque_journal(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const id = String(req.params?.id || '').trim();
  if (!id) throw new ApiError(400, 'A cheque id is required.');

  const existing = await loadInstrument(id);
  if (!assertBranch(req, res, existing.branchId)) return;

  if (existing.status === 'CANCELLED') {
    throw new ApiError(400, `Cheque ${existing.chequeNo} was cancelled; there is nothing to post.`);
  }
  if (existing.status !== 'CLEARED') {
    throw new ApiError(
      400,
      `Cheque ${existing.chequeNo} has not cleared yet. Record the bank advice first, then post the clearance.`
    );
  }
  if (existing.postedJournalId) {
    throw new ApiError(409, `Cheque ${existing.chequeNo} is already posted to the ledger.`);
  }

  const body = req.body || {};
  const postingDateAD =
    readDate(body.postingDateAD) || readDate(existing.clearedOn) || businessDateAD();
  const settlementAccountId = readText(body.settlementAccountId, 50) || null;
  const actor = getUserFromReq(req)?.email || null;

  const result = await withTransaction(async (client: any) => {
    const journal = await postChequeClearance(client, {
      instrument: {
        id: existing.id,
        branchId: existing.branchId,
        chequeNo: existing.chequeNo,
        direction: existing.direction,
        party: existing.party,
        partyId: existing.partyId || null,
        amount: existing.amount,
        sourceDocType: existing.sourceDocType,
        sourceDocId: existing.sourceDocId,
        sourceDocNo: existing.sourceDocNo,
      },
      postingDateAD,
      settlementAccountId,
      actor,
    });
    const linked = await client.query(CHEQUE_INSTRUMENT_POSTED_SQL, [
      id,
      journal.journalId,
      journal.settlementAccountId,
    ]);
    if (!linked.rows[0]) {
      throw new ApiError(409, `Cheque ${existing.chequeNo} is already posted to the ledger.`);
    }
    await logAuditEvent(
      req,
      'POST_CLEARED_CHEQUE',
      'ACCOUNTING',
      `Posted cleared cheque ${existing.chequeNo} (NPR ${existing.amount}) as journal ${journal.journalNo}`,
      existing.branchId,
      client
    );
    return journal;
  });

  return res.json({
    id,
    postedJournalId: result.journalId,
    postedJournalNo: result.journalNo,
    postingDateAD,
    settlementAccountId: result.settlementAccountId,
    settledInvoice: result.settledInvoice,
  });
}

/**
 * POST /api/accounting/cheques/:id/cancel — the customer paid cash after all.
 *
 * The instrument stays on file with its number and reason, stops counting as
 * money on its way to the bank, and the invoice stays unpaid: the cash receipt
 * is a separate document in Cash & Bank Entry, so one action never writes two
 * postings. A posted cheque must be reversed in Voucher Entries first.
 */
export async function cancel_cheque(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const id = String(req.params?.id || '').trim();
  if (!id) throw new ApiError(400, 'A cheque id is required.');

  const existing = await loadInstrument(id);
  if (!assertBranch(req, res, existing.branchId)) return;

  if (existing.postedJournalId) {
    throw new ApiError(
      400,
      `Cheque ${existing.chequeNo} is already posted to the ledger. Reverse that journal in Voucher Entries before cancelling it.`
    );
  }
  if (existing.status === 'CANCELLED') {
    throw new ApiError(409, `Cheque ${existing.chequeNo} is already cancelled.`);
  }

  const reason = readText(req.body?.reason, 500);
  if (reason.length < 3) {
    throw new ApiError(400, 'Cancelling a cheque needs a reason of at least 3 characters.');
  }
  const cancelledOn = readDate(req.body?.cancelledOn) || businessDateAD();

  const updated = await pgPool.query(CHEQUE_INSTRUMENT_CANCEL_SQL, [id, reason, cancelledOn]);
  if (!updated.rows[0]) {
    throw new ApiError(409, `Cheque ${existing.chequeNo} is already cancelled.`);
  }

  await logAuditEvent(
    req,
    'CANCEL_CHEQUE_INSTRUMENT',
    'ACCOUNTING',
    `Cancelled cheque ${existing.chequeNo} (${String(existing.direction).toLowerCase()}, NPR ${existing.amount}): ${reason}`
  );

  return res.json({
    id,
    status: 'CANCELLED',
    cancelReason: reason,
    cancelledOn,
  });
}

/** DELETE /api/accounting/cheques/:id — remove a cheque that was recorded by mistake. */
export async function delete_cheque(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');

  const id = String(req.params?.id || '').trim();
  if (!id) throw new ApiError(400, 'A cheque id is required.');

  const existing = await loadInstrument(id);
  if (!assertBranch(req, res, existing.branchId)) return;

  if (existing.postedJournalId) {
    throw new ApiError(
      400,
      `Cheque ${existing.chequeNo} is posted to the ledger; reverse its journal first, then cancel it rather than delete it.`
    );
  }

  await pgPool.query(CHEQUE_INSTRUMENT_DELETE_SQL, [id]);

  await logAuditEvent(
    req,
    'DELETE_CHEQUE_INSTRUMENT',
    'ACCOUNTING',
    `Deleted cheque ${existing.chequeNo} (${String(existing.direction).toLowerCase()}, NPR ${existing.amount}) for ${existing.party}`
  );

  return res.json({ id, deleted: true });
}
