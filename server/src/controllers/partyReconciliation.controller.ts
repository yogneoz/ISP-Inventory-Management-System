/**
 * Party reconciliation HTTP surface.
 *
 * A session snapshots the party's posted subledger lines for a period and keeps
 * the balance the party's own statement claims. Matching a line means "the
 * party agrees with this entry"; locking closes the comparison and refuses
 * further matches so the working paper cannot change after it was signed off.
 *
 * All reads and writes are branch-scoped from the session, exactly like the
 * other ledger registers. The UI gates the screen on `gl-view`; the route
 * repeats the same permission.
 */
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { getPgConnected, pgPool } from '../app';
import { withTransaction } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { resolveBranchScope } from './accounting.controller';
import { bsDateOrThrow } from '../utils/bsDate';
import {
  PARTY_RECONCILIATION_GET_SQL,
  PARTY_RECONCILIATION_LINE_INSERT_SQL,
  PARTY_RECONCILIATION_LINE_UPDATE_SQL,
  PARTY_RECONCILIATION_LINES_SQL,
  PARTY_RECONCILIATION_LIST_SQL,
  PARTY_RECONCILIATION_LOCK_SQL,
  PARTY_RECONCILIATION_SESSION_INSERT_SQL,
  PARTY_RECONCILIATION_SNAPSHOT_SQL,
  PARTY_RECONCILIATION_STATUS_SQL,
  PARTY_RECONCILIATION_TYPES,
  type PartyReconciliationType,
} from '../models/partyReconciliation.repo';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function readDate(value: unknown, label: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!ISO_DATE.test(raw)) throw new ApiError(400, `${label} must be a YYYY-MM-DD date.`);
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    throw new ApiError(400, `${label} must be a real calendar date.`);
  }
  return raw;
}

function readPartyType(value: unknown): PartyReconciliationType {
  const text = String(value || '').trim().toUpperCase();
  if (!(PARTY_RECONCILIATION_TYPES as string[]).includes(text)) {
    throw new ApiError(400, 'A reconciliation is for a CUSTOMER or a SUPPLIER.');
  }
  return text as PartyReconciliationType;
}

function readStatementBalance(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw new ApiError(400, 'The statement closing balance must be a number.');
  return Math.round(amount * 100) / 100;
}

function optionalText(value: unknown, max: number): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, max) : null;
}

interface SessionSummary {
  id: string;
  partyType: PartyReconciliationType;
  partyId: string;
  partyName: string;
  branchId: string | null;
  from: string;
  fromBS: string;
  to: string;
  toBS: string;
  statementClosingBalance: number | null;
  notes: string | null;
  status: 'OPEN' | 'LOCKED';
  createdBy: string | null;
  createdAt: string;
  lockedAt: string | null;
  lockedBy: string | null;
  ledgerBalance: number;
  lineCount: number;
  matchedCount: number;
}

interface SnapshotLine {
  id: string;
  sortOrder: number;
  entryDateAD: string;
  entryDateBS: string;
  reference: string | null;
  particulars: string | null;
  debit: number;
  credit: number;
  matched: boolean;
  note: string | null;
}

async function detail(id: string, branchId?: string): Promise<{
  session: SessionSummary;
  lines: SnapshotLine[];
  totals: {
    debit: number;
    credit: number;
    ledgerBalance: number;
    statementBalance: number | null;
    difference: number | null;
    lineCount: number;
    matchedCount: number;
  };
}> {
  const sessionResult = await pgPool.query(PARTY_RECONCILIATION_GET_SQL, [id, branchId || null]);
  const session = sessionResult.rows[0] as SessionSummary | undefined;
  if (!session) throw new ApiError(404, 'That reconciliation session was not found.');
  const lines = (await pgPool.query(PARTY_RECONCILIATION_LINES_SQL, [id])).rows as SnapshotLine[];

  let debit = 0;
  let credit = 0;
  let matchedCount = 0;
  for (const line of lines) {
    debit += Number(line.debit) || 0;
    credit += Number(line.credit) || 0;
    if (line.matched) matchedCount += 1;
  }
  const ledgerBalance = Math.round((debit - credit) * 100) / 100;
  const statementBalance = session.statementClosingBalance;
  const difference =
    statementBalance === null ? null : Math.round((statementBalance - ledgerBalance) * 100) / 100;

  return {
    session,
    lines,
    totals: {
      debit: Math.round(debit * 100) / 100,
      credit: Math.round(credit * 100) / 100,
      ledgerBalance,
      statementBalance,
      difference,
      lineCount: lines.length,
      matchedCount,
    },
  };
}

/** GET /api/accounting/party-reconciliation */
export async function get_partyReconciliations(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json({ rows: [] });

  const partyType = optionalText(req.query?.partyType, 10)?.toUpperCase() || null;
  if (partyType && !(PARTY_RECONCILIATION_TYPES as string[]).includes(partyType)) {
    throw new ApiError(400, 'The party type must be CUSTOMER or SUPPLIER.');
  }
  const partyId = optionalText(req.query?.partyId, 100);
  const rows = (
    await pgPool.query(PARTY_RECONCILIATION_LIST_SQL, [scope.branchId || null, partyType, partyId])
  ).rows as SessionSummary[];
  return res.json({ rows });
}

/** GET /api/accounting/party-reconciliation/:id */
export async function get_partyReconciliation(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(404, 'That reconciliation session was not found.');
  return res.json(await detail(req.params.id, scope.branchId));
}

/** POST /api/accounting/party-reconciliation */
export async function post_partyReconciliation(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const body = req.body || {};
  const partyType = readPartyType(body.partyType);
  const partyId = optionalText(body.partyId, 100);
  if (!partyId) throw new ApiError(400, 'Choose the party to reconcile.');
  const partyName = optionalText(body.partyName, 200) || partyId;
  const from = readDate(body.from, 'From date');
  const to = readDate(body.to, 'To date');
  if (from > to) throw new ApiError(400, 'The from date must not be after the to date.');
  // The working paper stores both calendars, like every other finance write:
  // the BS half is derived, never taken from the request.
  const fromBS = await bsDateOrThrow(from);
  const toBS = await bsDateOrThrow(to);
  const statementClosingBalance = readStatementBalance(body.statementClosingBalance);
  const notes = optionalText(body.notes, 2000);

  const scope = resolveBranchScope(req, res, body.branchId);
  if (!scope) return;
  if (scope.empty) throw new ApiError(403, 'This account has no branch to reconcile for.');
  const branchId = scope.branchId || null;

  const snapshot = (
    await pgPool.query(PARTY_RECONCILIATION_SNAPSHOT_SQL, [partyType, partyId, from, to, branchId])
  ).rows as Array<{ entryId: string; dateAD: string; entryDateBS: string; journalNo: string; particulars: string; debit: number; credit: number }>;

  const id = `prs-${randomUUID()}`;
  const actor = String(req.user?.email || req.user?.name || 'system').slice(0, 150);

  try {
    await withTransaction(async (client: any) => {
      await client.query(PARTY_RECONCILIATION_SESSION_INSERT_SQL, [
        id,
        partyType,
        partyId,
        partyName,
        branchId,
        from,
        fromBS,
        to,
        toBS,
        statementClosingBalance,
        notes,
        actor,
      ]);
      for (let index = 0; index < snapshot.length; index += 1) {
        const line = snapshot[index];
        await client.query(PARTY_RECONCILIATION_LINE_INSERT_SQL, [
          `prl-${randomUUID()}`,
          id,
          index,
          line.dateAD,
          line.entryDateBS,
          line.journalNo,
          line.particulars,
          Number(line.debit) || 0,
          Number(line.credit) || 0,
        ]);
      }
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new ApiError(409, 'That party already has an open reconciliation. Lock it first.');
    }
    throw err;
  }

  return res.status(201).json(await detail(id, branchId || undefined));
}

/** PATCH /api/accounting/party-reconciliation/:id/lines/:lineId */
export async function patch_partyReconciliationLine(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(404, 'That reconciliation session was not found.');

  const { id, lineId } = req.params;
  const statusRow = (await pgPool.query(PARTY_RECONCILIATION_STATUS_SQL, [id, scope.branchId || null])).rows[0];
  if (!statusRow) throw new ApiError(404, 'That reconciliation session was not found.');
  if (statusRow.status === 'LOCKED') {
    throw new ApiError(409, 'This reconciliation is locked. Reopen it before changing matches.');
  }
  if (typeof req.body?.matched !== 'boolean') {
    throw new ApiError(400, 'Send matched: true or matched: false.');
  }
  const note = optionalText(req.body?.note, 500);

  const updated = await pgPool.query(PARTY_RECONCILIATION_LINE_UPDATE_SQL, [
    lineId,
    id,
    req.body.matched,
    note,
  ]);
  if (updated.rowCount === 0) throw new ApiError(404, 'That reconciliation line was not found.');
  return res.json(await detail(id, scope.branchId));
}

/** POST /api/accounting/party-reconciliation/:id/lock */
export async function post_partyReconciliationLock(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) throw new ApiError(404, 'That reconciliation session was not found.');

  const id = req.params.id;
  const actor = String(req.user?.email || req.user?.name || 'system').slice(0, 150);
  const locked = await pgPool.query(PARTY_RECONCILIATION_LOCK_SQL, [id, actor]);
  if (locked.rowCount === 0) {
    const statusRow = (await pgPool.query(PARTY_RECONCILIATION_STATUS_SQL, [id, scope.branchId || null])).rows[0];
    if (!statusRow) throw new ApiError(404, 'That reconciliation session was not found.');
    throw new ApiError(409, 'This reconciliation is already locked.');
  }
  return res.json(await detail(id, scope.branchId));
}
