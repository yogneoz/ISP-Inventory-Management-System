/**
 * Subledger master — the book that sits behind one control ledger.
 *
 * A control account (AR, AP, salary payable, due to/from head office) doesn't
 * hold party detail itself: `gl_subledger_entries` does. This master names that
 * book, binds it to exactly one control account and records whether it is still
 * in use. The binding is what the chart screen shows as "Control account →
 * subledger", and what the setup-health panel counts when a control account is
 * still unassigned.
 *
 * Rules:
 *   - the main ledger must exist, be active and be a control account;
 *   - the book's type is the account's subledger type (the account is the
 *     authority — a CUSTOMER control cannot own a SUPPLIER book);
 *   - one book per control account (unique `main_account_id`);
 *   - moving a book to another control account is refused once it has posted
 *     rows, and deleting one with rows is refused outright — retire it instead.
 *
 * `GET /api/accounting/chart-health` and `POST /api/accounting/chart-defaults`
 * live here too: the health panel belongs to the same setup story, and the
 * repair is the idempotent seed the boot path already runs.
 */
import type { Response } from 'express';
import { pgPool } from '../app';
import { ApiError } from '../errors/ApiError';
import { logAuditEvent } from '../services/audit.service';
import { ensureDefaultChart, ensureDefaultSubledgers } from '../services/accountingSeed.service';
import { resolveBranchScope } from './accounting.controller';
import {
  normalizeStatementQuery,
  resolveOptionalStatementWindow,
  statementWindowJson,
} from '../services/accountingStatements.service';
import {
  ACCOUNT_BY_ID_SQL,
  ACCOUNT_LIST_SQL,
  CHART_HEALTH_UNLINKED_SUBLEDGER_SAMPLE_SQL,
  CHART_HEALTH_UNLINKED_SUBLEDGER_SQL,
  POSTING_ROLES,
  CUSTOMER_PARTY_BY_ID_SQL,
  EMPLOYEE_PARTY_BY_ID_SQL,
  buildSubledgerBookEntriesQuery,
  SUBLEDGER_BOOK_PARTY_BALANCES_SQL,
  SUBLEDGER_BOOK_UNLINKED_COUNT_SQL,
  SUBLEDGER_BOOK_USAGE_COUNT_SQL,
  SUBLEDGER_BY_ACCOUNT_PARTY_SQL,
  SUBLEDGER_BY_CODE_SQL,
  SUBLEDGER_BY_ID_SQL,
  SUBLEDGER_CUSTOMER_CANDIDATES_SQL,
  SUBLEDGER_DELETE_SQL,
  SUBLEDGER_EMPLOYEE_CANDIDATES_SQL,
  SUBLEDGER_GENERAL_BY_ACCOUNT_SQL,
  SUBLEDGER_LIST_SQL,
  SUBLEDGER_MASTER_INSERT_SQL,
  SUBLEDGER_SUPPLIER_CANDIDATES_SQL,
  SUBLEDGER_UPDATE_SQL,
  PARTY_BALANCES_BY_IDS_SQL,
  PARTY_CONTROL_ACCOUNT_BY_ROLE_SQL,
  SUPPLIER_PARTY_BY_ID_SQL,
  type SubledgerType,
} from '../models/accounting.repo';
import { decodeKeysetCursor, encodeKeysetCursor, keysetEnvelope, keysetLimit, requireLargeTableScope } from '../utils/keysetCursor';
import {
  SUBLEDGER_LENDER_CANDIDATES_SQL,
  LENDER_PARTY_BY_ID_SQL,
} from '../models/lender.repo';

const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{0,29}$/;
/** Only these subledger types have a party master and can own party books. */
const PARTY_TYPES = new Set<SubledgerType>(['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'LENDER']);

function text(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

function money(value: unknown): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function subledgerCode(value: unknown): string {
  const code = text(value, 30).toUpperCase();
  if (!CODE_RE.test(code)) {
    throw new ApiError(400, 'Subledger code is required: 1–30 letters, digits, hyphens or underscores.');
  }
  return code;
}

function newId(): string {
  return `gls-${crypto.randomUUID()}`;
}

function optionalPartyId(value: unknown): string | null {
  return text(value, 100) || null;
}

/** A book code derived from the party's own master code, unique within 30 chars. */
function partyBookCode(type: SubledgerType, source: string, attempt = 1): string {
  const prefix =
    type === 'CUSTOMER' ? 'CUS' : type === 'SUPPLIER' ? 'SUP' : type === 'LENDER' ? 'LEN' : 'EMP';
  const stem = String(source || 'PARTY')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26);
  const base = `${prefix}-${stem || 'PARTY'}`.slice(0, 27);
  return attempt === 1 ? base : `${base}-${attempt}`.slice(0, 30);
}

/** The shared master row behind one party book, or null when it does not exist. */
async function readPartyMaster(type: SubledgerType, id: string): Promise<{ id: string; name: string } | null> {
  const sql =
    type === 'CUSTOMER'
      ? CUSTOMER_PARTY_BY_ID_SQL
      : type === 'SUPPLIER'
        ? SUPPLIER_PARTY_BY_ID_SQL
        : type === 'EMPLOYEE'
          ? EMPLOYEE_PARTY_BY_ID_SQL
          : type === 'LENDER'
            ? LENDER_PARTY_BY_ID_SQL
            : null;
  if (!sql) return null;
  return ((await pgPool.query(sql, [id])).rows[0] as { id: string; name: string }) || null;
}

async function partyCandidates(
  type: SubledgerType,
  branchId: string | null
): Promise<Array<{ id: string; name: string; code: string }>> {
  if (type === 'SUPPLIER') {
    return (await pgPool.query(SUBLEDGER_SUPPLIER_CANDIDATES_SQL)).rows;
  }
  if (type === 'LENDER') {
    return (await pgPool.query(SUBLEDGER_LENDER_CANDIDATES_SQL)).rows;
  }
  const sql = type === 'CUSTOMER' ? SUBLEDGER_CUSTOMER_CANDIDATES_SQL : SUBLEDGER_EMPLOYEE_CANDIDATES_SQL;
  return (await pgPool.query(sql, [branchId])).rows;
}

function activeFlag(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  return String(value).toLowerCase() !== 'false' && String(value) !== '0';
}

function isoDateOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new ApiError(400, 'Dates must use YYYY-MM-DD.');
  return raw;
}

type SubledgerAccount = {
  id: string;
  code: string;
  name: string;
  isControl: boolean;
  subledgerType: SubledgerType;
  isActive: boolean;
};

/** The control account a book may be bound to. */
async function readControlAccount(accountId: string): Promise<SubledgerAccount> {
  if (!accountId) throw new ApiError(400, 'Choose the control ledger this subledger belongs to.');
  const account = (await pgPool.query(ACCOUNT_BY_ID_SQL, [accountId])).rows[0] as
    | SubledgerAccount
    | undefined;
  if (!account) throw new ApiError(400, 'The selected control ledger was not found.');
  if (!account.isControl) {
    throw new ApiError(
      400,
      `Ledger ${account.code} ${account.name} is not a control account. Mark it as a control account with a subledger type first.`
    );
  }
  if (!account.isActive) {
    throw new ApiError(400, `Ledger ${account.code} ${account.name} is inactive and cannot own a subledger.`);
  }
  return account;
}

async function subledgerById(id: string) {
  const row = (await pgPool.query(SUBLEDGER_BY_ID_SQL, [id])).rows[0];
  if (!row) throw new ApiError(404, 'Subledger not found.');
  return row;
}

async function bookUsageCount(bookId: string): Promise<number> {
  return Number((await pgPool.query(SUBLEDGER_BOOK_USAGE_COUNT_SQL, [bookId])).rows[0]?.count) || 0;
}

/**
 * GET /api/accounting/subledgers?includeInactive=1&branchId=…
 * Books are master data; their rows, balances and unlinked counts follow the
 * same branch scope as every other ledger read.
 */
export async function get_subledgers(req: any, res: Response): Promise<any> {
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json([]);
  const includeInactive = String(req.query?.includeInactive ?? '1') !== '0';
  const rows = (await pgPool.query(SUBLEDGER_LIST_SQL, [scope.branchId || null])).rows as any[];
  return res.json(includeInactive ? rows : rows.filter((row) => row.isActive));
}

/**
 * GET /api/accounting/party-balances?type=CUSTOMER|SUPPLIER&partyIds=a,b
 *
 * A page-sized, debit-positive balance map for the customer/supplier
 * directories. It reads the same posted subledger rows as the party statement,
 * so a row's Dr/Cr badge and the ledger it opens cannot disagree. Returning the
 * control account with the balances also lets the add form show where the new
 * party will post without inventing a per-party GL account.
 */
export async function get_partyBalances(req: any, res: Response): Promise<any> {
  const type = text(req.query?.type, 20).toUpperCase();
  if (type !== 'CUSTOMER' && type !== 'SUPPLIER') {
    throw new ApiError(400, "Choose type=CUSTOMER or type=SUPPLIER for party balances.");
  }
  const ids = String(req.query?.partyIds || '')
    .split(',')
    .map((id) => id.trim().slice(0, 100))
    .filter(Boolean);
  if (ids.length > 500) {
    throw new ApiError(400, 'Request at most 500 party balances at a time.');
  }

  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) return res.json({ type, controlAccount: null, balances: [] });

  const role = type === 'CUSTOMER' ? 'AR_CONTROL' : 'AP_CONTROL';
  const control = (await pgPool.query(PARTY_CONTROL_ACCOUNT_BY_ROLE_SQL, [role])).rows[0] as any;
  if (!control) {
    return res.json({
      type,
      controlAccount: null,
      balances: [],
      message: `No active ${role} control account is configured in Finance → Chart of Accounts.`,
    });
  }

  // A branch account sees every branch it is allowed to read (the directory
  // shows all of them); a named branch narrows to that one. A global account
  // with ALL gets every branch, matching the party statement's default.
  const requestedBranch =
    typeof req.query?.branchId === 'string' && req.query.branchId.trim() && req.query.branchId !== 'ALL'
      ? req.query.branchId.trim()
      : '';
  const branchIds = requestedBranch
    ? scope.branchId
      ? [scope.branchId]
      : null
    : scope.allowed && scope.allowed.size
      ? [...scope.allowed]
      : scope.branchId
        ? [scope.branchId]
        : null;

  const uniqueIds = [...new Set(ids)];
  const rows = uniqueIds.length
    ? (
        await pgPool.query(PARTY_BALANCES_BY_IDS_SQL, [
          control.id,
          uniqueIds,
          branchIds,
        ])
      ).rows
    : [];
  const byParty = new Map<string, any>(rows.map((row: any) => [String(row.partyId), row]));

  return res.json({
    type,
    controlAccount: {
      id: control.id,
      code: control.code,
      name: control.name,
      postingRole: control.postingRole,
      subledgerType: control.subledgerType,
      groupCode: control.groupCode,
      groupName: control.groupName,
      parentGroupCode: control.parentGroupCode,
      parentGroupName: control.parentGroupName,
    },
    // A party with no posted movement still has a real zero balance; returning
    // the explicit row lets the directory show "0.00" instead of "—".
    balances: uniqueIds.map((partyId) => {
      const row = byParty.get(partyId);
      return {
        partyId,
        debit: money(row?.debit),
        credit: money(row?.credit),
        balance: money(row?.balance),
      };
    }),
  });
}

/** POST /api/accounting/subledgers — bind a new book to a control account. */
export async function post_subledger(req: any, res: Response): Promise<any> {
  const body = req.body || {};
  const code = subledgerCode(body.code);
  const name = text(body.name, 150);
  if (!name) throw new ApiError(400, 'A subledger name is required.');

  const account = await readControlAccount(text(body.mainAccountId, 50));
  const declared = text(body.subledgerType, 30).toUpperCase();
  if (declared && declared !== account.subledgerType) {
    throw new ApiError(
      400,
      `Ledger ${account.code} carries the ${account.subledgerType} subledger; a ${declared} subledger cannot be assigned to it.`
    );
  }
  if ((await pgPool.query(SUBLEDGER_BY_CODE_SQL, [code])).rows[0]) {
    throw new ApiError(409, `Subledger code ${code} is already in use.`);
  }

  // A control account owns at most one general book, but any number of party
  // books: every employee under Salary Payable can have its own book, and the
  // party id is the same id the employee/customer/supplier master already uses.
  const party = optionalPartyId(body.partyId);
  if (party) {
    if (!PARTY_TYPES.has(account.subledgerType)) {
      throw new ApiError(
        400,
        `Ledger ${account.code} carries ${account.subledgerType} detail; only customer, supplier and employee books can be bound to one party.`
      );
    }
    const master = await readPartyMaster(account.subledgerType, party);
    if (!master) {
      throw new ApiError(
        400,
        `No active ${account.subledgerType} master record matches '${party}'. Use the id from the shared party master.`
      );
    }
    if ((await pgPool.query(SUBLEDGER_BY_ACCOUNT_PARTY_SQL, [account.id, party])).rows[0]) {
      throw new ApiError(
        409,
        `Ledger ${account.code} already has a subledger for ${master.name}. One book exists per party; use the existing book or rename it.`
      );
    }
  } else if ((await pgPool.query(SUBLEDGER_GENERAL_BY_ACCOUNT_SQL, [account.id])).rows[0]) {
    throw new ApiError(
      409,
      `Ledger ${account.code} ${account.name} already has a general subledger. Create a party book for one customer, supplier or employee, or use the existing general book.`
    );
  }

  const id = newId();
  await pgPool.query(SUBLEDGER_MASTER_INSERT_SQL, [
    id,
    code,
    name,
    account.subledgerType,
    account.id,
    party,
    text(body.description, 500) || null,
    activeFlag(body.isActive, true),
    false,
  ]);
  const saved = await subledgerById(id);
  await logAuditEvent(
    req,
    'CREATE_GL_SUBLEDGER',
    'ACCOUNTING',
    `Created ${account.subledgerType} subledger ${code} ${name} for ledger ${account.code} ${account.name}`
  );
  return res.status(201).json(saved);
}

/** PATCH /api/accounting/subledgers/:id — rename, retire or rebind an empty book. */
export async function patch_subledger(req: any, res: Response): Promise<any> {
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A subledger id is required.');
  const existing = await subledgerById(id);
  const body = req.body || {};

  if (Object.prototype.hasOwnProperty.call(body, 'code')) {
    const requested = subledgerCode(body.code);
    if (requested !== existing.code) {
      throw new ApiError(400, 'A subledger code cannot be changed. Create a new subledger instead.');
    }
  }

  let mainAccountId = existing.mainAccountId as string;
  const requestedParty = Object.prototype.hasOwnProperty.call(body, 'partyId')
    ? optionalPartyId(body.partyId)
    : existing.partyId || null;
  if (requestedParty !== (existing.partyId || null)) {
    throw new ApiError(400, 'A subledger party cannot be changed. Create a new book for the other party instead.');
  }

  if (
    Object.prototype.hasOwnProperty.call(body, 'mainAccountId') &&
    String(body.mainAccountId || '') !== mainAccountId
  ) {
    const used = await bookUsageCount(id);
    if (used > 0) {
      throw new ApiError(
        409,
        `This subledger already has ${used} posted subledger row(s). Its main ledger cannot change; create a new subledger for the other control account.`
      );
    }
    const account = await readControlAccount(text(body.mainAccountId, 50));
    if (account.subledgerType !== existing.subledgerType) {
      throw new ApiError(
        400,
        `Ledger ${account.code} carries the ${account.subledgerType} subledger, but ${existing.code} is a ${existing.subledgerType} book.`
      );
    }
    const taken = existing.partyId
      ? (await pgPool.query(SUBLEDGER_BY_ACCOUNT_PARTY_SQL, [account.id, existing.partyId])).rows[0]
      : (await pgPool.query(SUBLEDGER_GENERAL_BY_ACCOUNT_SQL, [account.id])).rows[0];
    if (taken) {
      throw new ApiError(409, `Ledger ${account.code} ${account.name} already has that subledger.`);
    }
    mainAccountId = account.id;
  }

  const name = Object.prototype.hasOwnProperty.call(body, 'name')
    ? text(body.name, 150)
    : existing.name;
  if (!name) throw new ApiError(400, 'A subledger name is required.');
  const description = Object.prototype.hasOwnProperty.call(body, 'description')
    ? text(body.description, 500) || null
    : existing.description;
  const isActive = activeFlag(body.isActive, Boolean(existing.isActive));

  await pgPool.query(SUBLEDGER_UPDATE_SQL, [id, name, description, isActive, mainAccountId]);
  const saved = await subledgerById(id);
  await logAuditEvent(
    req,
    'UPDATE_GL_SUBLEDGER',
    'ACCOUNTING',
    `Updated subledger ${existing.code} ${name} (${isActive ? 'active' : 'inactive'})`
  );
  return res.json(saved);
}

/** DELETE /api/accounting/subledgers/:id — an unused book only. */
export async function delete_subledger(req: any, res: Response): Promise<any> {
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A subledger id is required.');
  const existing = await subledgerById(id);
  const used = await bookUsageCount(id);
  if (used > 0) {
    throw new ApiError(
      409,
      `'${existing.name}' has ${used} posted subledger row(s). Retire it instead of deleting it.`
    );
  }
  await pgPool.query(SUBLEDGER_DELETE_SQL, [id]);
  await logAuditEvent(
    req,
    'DELETE_GL_SUBLEDGER',
    'ACCOUNTING',
    `Deleted subledger ${existing.code} ${existing.name}`
  );
  return res.json({ deleted: true, id });
}

/**
 * GET /api/accounting/subledgers/:id/entries — one book's posted movements,
 * read by `subledger_id` instead of by the main account. It carries the party
 * balances for the same window, the debit/credit totals and the number of rows
 * on the control account that still carry no book id (pre-linkage history).
 */
export async function get_subledgerEntries(req: any, res: Response): Promise<any> {
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) {
    return res.status(403).json({ message: 'Forbidden: this account has no branch scope.' });
  }
  const id = text(req.params?.id, 50);
  if (!id) throw new ApiError(400, 'A subledger id is required.');
  const book = await subledgerById(id);
  const branchId = scope.branchId || null;
  const period = await resolveOptionalStatementWindow(
    pgPool,
    normalizeStatementQuery(req.query),
    'TRIAL_BALANCE',
    { branchId, empty: false }
  );
  const from = period?.from ?? isoDateOrNull(req.query?.from);
  const to = period?.to ?? isoDateOrNull(req.query?.to);
  if (!period && from && to && from > to) {
    throw new ApiError(400, 'The from date must not be after the to date.');
  }
  const { cursor, limit } = req.query || {};
  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (wantsCursor && !requireLargeTableScope(res, {
    branchId: scope.branchId, dateFrom: from, dateTo: to, report: true,
  })) return;
  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'gl_subledger_entries', 2);
  if (cursor !== undefined && !parsedCursor) {
    return res.status(400).json({ code: 'INVALID_CURSOR', message: 'The subledger cursor is invalid. Reload the list and retry.' });
  }
  const params = [id, from, to, branchId];
  const size = wantsCursor ? keysetLimit(limit, 100, 500) : undefined;
  const entriesQuery = buildSubledgerBookEntriesQuery(
    parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
    size
  );
  const [entries, parties, unlinked] = await Promise.all([
    pgPool.query(entriesQuery.sql, [...params, ...entriesQuery.params]),
    pgPool.query(SUBLEDGER_BOOK_PARTY_BALANCES_SQL, params),
    pgPool.query(SUBLEDGER_BOOK_UNLINKED_COUNT_SQL, [book.mainAccountId, branchId]),
  ]);
  const fetched = entries.rows.map((entry: any) => ({
    ...entry,
    debit: Number(entry.debit),
    credit: Number(entry.credit),
  }));
  const hasMore = Boolean(size && fetched.length > size);
  const rows = size ? (hasMore ? fetched.slice(0, size) : fetched) : fetched;
  const partyRows = parties.rows.map((party: any) => ({ ...party, balance: Number(party.balance) }));
  const debit = rows.reduce((sum: number, row: any) => sum + row.debit, 0);
  const credit = rows.reduce((sum: number, row: any) => sum + row.credit, 0);
  const response: Record<string, unknown> = {
    book: {
      id: book.id,
      code: book.code,
      name: book.name,
      subledgerType: book.subledgerType,
      mainAccountId: book.mainAccountId,
      partyId: book.partyId || null,
      accountCode: book.accountCode,
      accountName: book.accountName,
    },
    from,
    to,
    ...(period ? { window: statementWindowJson(period) } : {}),
    branchId,
    entries: rows,
    parties: partyRows,
    totals: { debit, credit, balance: debit - credit },
    unlinkedCount: Number(unlinked.rows[0]?.count) || 0,
  };
  if (size) {
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last
      ? encodeKeysetCursor('gl_subledger_entries', [String(last.entryDateAD).slice(0, 10), String(last.id)])
      : null;
    return res.json({
      ...keysetEnvelope(rows, nextCursor, hasMore, response),
    });
  }
  return res.json(response);
}

/**
 * POST /api/accounting/subledgers/generate — create one book for every active
 * party in the shared master that does not have one under this control account.
 *
 * This is the "unlimited subledgers" path: Salary Payable gets one book per
 * employee, AR one per customer and AP one per supplier, all using the same
 * ids the operational documents already carry. The books are a read-time
 * attribution layer: existing posted rows are never updated or moved. A
 * party's historical rows appear in its book because the book queries attribute
 * them by `(main_account_id, party_id)`, which keeps the ledger append-only.
 */
export async function post_generateSubledgers(req: any, res: Response): Promise<any> {
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  if (scope.empty) {
    return res.status(403).json({ message: 'Forbidden: this account has no branch scope.' });
  }
  const account = await readControlAccount(text(req.body?.mainAccountId, 50));
  if (!PARTY_TYPES.has(account.subledgerType)) {
    throw new ApiError(
      400,
      `Ledger ${account.code} carries ${account.subledgerType} detail. Only customer, supplier, employee and lender control accounts can generate party books.`
    );
  }

  const branchId = scope.branchId || null;
  const candidates = await partyCandidates(account.subledgerType, branchId);
  let created = 0;
  let skipped = 0;

  for (const candidate of candidates) {
    if ((await pgPool.query(SUBLEDGER_BY_ACCOUNT_PARTY_SQL, [account.id, candidate.id])).rows[0]) {
      skipped += 1;
      continue;
    }
    let code = partyBookCode(account.subledgerType, candidate.code || candidate.id);
    let attempt = 2;
    while ((await pgPool.query(SUBLEDGER_BY_CODE_SQL, [code])).rows[0]) {
      if (attempt > 100) {
        throw new ApiError(409, `Could not allocate a unique subledger code for ${candidate.name}.`);
      }
      code = partyBookCode(account.subledgerType, candidate.code || candidate.id, attempt);
      attempt += 1;
    }

    const bookId = newId();
    await pgPool.query(SUBLEDGER_MASTER_INSERT_SQL, [
      bookId,
      code,
      text(candidate.name, 150) || code,
      account.subledgerType,
      account.id,
      candidate.id,
      `Party book generated from the ${account.subledgerType} master.`,
      true,
      false,
    ]);
    created += 1;
  }

  await logAuditEvent(
    req,
    'GENERATE_GL_SUBLEDGERS',
    'ACCOUNTING',
    `Generated ${created} ${account.subledgerType} subledger book(s) under ${account.code} ${account.name}; posted rows are attributed at read time`.slice(0, 500)
  );
  return res.json({
    created,
    skipped,
    linkedEntries: 0,
    total: candidates.length,
    accountCode: account.code,
    subledgerType: account.subledgerType,
  });
}

/**
 * GET /api/accounting/chart-health — what a chart still needs before it is a
 * complete posting environment. All three gaps refuse postings later, so the
 * chart screen shows them before an operator meets them as a document error.
 */
export async function get_chartHealth(_req: any, res: Response): Promise<any> {
  const accounts = (await pgPool.query(ACCOUNT_LIST_SQL)).rows as any[];
  const subledgers = (await pgPool.query(SUBLEDGER_LIST_SQL, [null])).rows as any[];
  const unlinked = (await pgPool.query(CHART_HEALTH_UNLINKED_SUBLEDGER_SQL)).rows[0] as {
    count: number;
    amount: string | number;
  };
  const unlinkedRows = ((await pgPool.query(CHART_HEALTH_UNLINKED_SUBLEDGER_SAMPLE_SQL)).rows as any[]).map(
    (row) => ({ ...row, debit: Number(row.debit), credit: Number(row.credit) })
  );
  // An inactive book cannot accept a posting, so it does not satisfy the
  // control account's setup requirement.
  const assigned = new Set(
    subledgers.filter((row) => row.isActive).map((row) => row.mainAccountId)
  );
  const activeRoles = new Set(
    accounts.filter((account) => account.isActive && account.postingRole).map((account) => account.postingRole)
  );
  const controlAccounts = accounts.filter((account) => account.isControl);
  return res.json({
    missingPostingRoles: POSTING_ROLES.filter((role) => !activeRoles.has(role)),
    controlAccountsWithoutSubledger: controlAccounts
      .filter((account) => !assigned.has(account.id))
      .map((account) => ({
        accountId: account.id,
        code: account.code,
        name: account.name,
        subledgerType: account.subledgerType,
        isActive: account.isActive,
      })),
    inactiveAccountsHoldingRole: accounts
      .filter((account) => !account.isActive && account.postingRole)
      .map((account) => ({ accountId: account.id, code: account.code, name: account.name, postingRole: account.postingRole })),
    unlinkedSubledgerRows: {
      count: Number(unlinked?.count || 0),
      amount: Number(unlinked?.amount || 0),
      rows: unlinkedRows,
    },
    totals: {
      accounts: accounts.length,
      controlAccounts: controlAccounts.length,
      subledgers: subledgers.length,
      activeSubledgers: subledgers.filter((row) => row.isActive).length,
      unlinkedSubledgerRows: Number(unlinked?.count || 0),
    },
  });
}

/**
 * POST /api/accounting/chart-defaults — idempotently seed any missing default
 * group, account or subledger book. Existing rows are never updated, so this is
 * a repair for a chart that lost its defaults, not a reset.
 */
export async function post_chartDefaults(req: any, res: Response): Promise<any> {
  const chart = await ensureDefaultChart(pgPool as any);
  const subledgers = await ensureDefaultSubledgers(pgPool as any);
  await logAuditEvent(
    req,
    'SEED_GL_CHART_DEFAULTS',
    'ACCOUNTING',
    `Seeded missing chart defaults (${chart.groups} group(s), ${chart.accounts} account(s), ${subledgers} subledger(s))`
  );
  return res.json({
    added: { groups: chart.groups, accounts: chart.accounts, subledgers },
    message:
      chart.groups + chart.accounts + subledgers === 0
        ? 'Every default chart row already exists — nothing to add.'
        : 'Missing default chart rows were added.',
  });
}
