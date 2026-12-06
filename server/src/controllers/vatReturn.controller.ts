/**
 * HTTP layer for the monthly VAT return.
 *
 * Reads are `gl-view` and filing is `gl-close`, matching the period gate the
 * filing rule depends on. Branch accounts may read their own slice as a working
 * view; filing is company-wide, so a branch-scoped account is refused rather
 * than allowed to file part of a return.
 */
import type { Response } from 'express';
import { pgPool } from '../../db';
import { ApiError } from '../errors/ApiError';
import { logAuditEvent } from '../services/audit.service';
import {
  buildVatReturn,
  describeVatReturn,
  fileVatReturn,
  unfileVatReturn,
} from '../services/vatReturn.service';
import { withTransaction } from '../db/transactions';
import { getUserFromReq } from '../middleware/auth';
import { resolveBranchScope } from './accounting.controller';
import type { AccountingClient } from '../services/accounting.service';

function actorOf(req: any): string | null {
  const user = getUserFromReq(req);
  return user.email || user.name || null;
}

function periodKeyFrom(req: any): string {
  const raw = req.params?.periodKey ?? req.query?.periodKey;
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) throw new ApiError(400, 'A period is required, in YYYY-MM form.');
  return key;
}

/** GET /api/accounting/vat-return?periodKey=YYYY-MM */
export async function get_vatReturn(req: any, res: Response): Promise<any> {
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) {
    return res.status(403).json({ message: 'Forbidden: this account has no branch scope.' });
  }
  const payload = await buildVatReturn(pgPool as unknown as AccountingClient, {
    periodKey: periodKeyFrom(req),
    // A branch account is pinned to its own branch; a global account may filter
    // by any branch, and no filter at all means the company return.
    branchId: scope.branchId || null,
  });
  return res.json(payload);
}

/** POST /api/accounting/vat-return/:periodKey/file */
export async function post_fileVatReturn(req: any, res: Response): Promise<any> {
  const scope = resolveBranchScope(req, res, '');
  if (!scope) return;
  if (scope.allowed) {
    return res.status(403).json({
      message: 'Forbidden: a VAT return is filed company-wide; branch accounts cannot file it.',
    });
  }
  const periodKey = periodKeyFrom(req);
  const filed = await withTransaction(async (client) => {
    const result = await fileVatReturn(client as AccountingClient, {
      periodKey,
      actor: actorOf(req),
      acknowledgementNo: req.body?.acknowledgementNo,
      note: req.body?.note,
    });
    await logAuditEvent(
      req,
      'FILE_VAT_RETURN',
      'ACCOUNTING',
      `Filed VAT return ${result.returnNumber}: ${describeVatReturn(result.payload)}`,
      result.payload.branchId || undefined,
      client
    );
    return result;
  });
  return res.status(201).json(filed.payload);
}

/** POST /api/accounting/vat-return/:periodKey/unfile */
export async function post_unfileVatReturn(req: any, res: Response): Promise<any> {
  const scope = resolveBranchScope(req, res, '');
  if (!scope) return;
  if (scope.allowed) {
    return res.status(403).json({
      message: 'Forbidden: a VAT return is filed company-wide; branch accounts cannot unfile it.',
    });
  }
  const periodKey = periodKeyFrom(req);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  const result = await withTransaction(async (client) => {
    const unfiled = await unfileVatReturn(client as AccountingClient, {
      periodKey,
      reason,
    });
    await logAuditEvent(
      req,
      'UNFILE_VAT_RETURN',
      'ACCOUNTING',
      `Unfiled VAT return ${unfiled.returnNumber}: ${reason.slice(0, 400)}`,
      undefined,
      client
    );
    return unfiled;
  });
  return res.json({ ...result, ok: true });
}
