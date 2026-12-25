/**
 * Accounting ledger service — validation and orchestration shared by the HTTP
 * routes and by future document postings.
 *
 * `postJournal` is deliberately transaction-agnostic: it only uses the client
 * it is handed, so an invoice/stock/payroll write can call it inside its own
 * BEGIN…COMMIT and have the document and its ledger entry commit together. The
 * HTTP controller wraps the manual-journal call in `withTransaction`.
 *
 * Rules enforced here, not in SQL alone:
 *   - every journal is balanced (Σ debit = Σ credit) and non-empty;
 *   - every line is exactly one-sided and uses an active account;
 *   - a control account line always names its subledger party, and an ordinary
 *     account can never carry one (otherwise reconciliation would be a sham);
 *   - a journal date resolves to a fiscal year and an OPEN monthly period;
 *   - account groups map to the statement group their type belongs to.
 */
import crypto from 'crypto';
import { ApiError } from '../errors/ApiError';
import { bsDateOrThrow } from '../utils/bsDate';
import { issueNextDocNumber } from '../utils/docNumber';
import { roundMoney } from '../utils/money';
import { closedFiscalYearOverrideReason } from '../state/fiscalWriteOverride';
import {
  ACCOUNT_KINDS,
  ACCOUNT_TYPES,
  ACCOUNT_BY_CODE_SQL,
  ACCOUNT_BY_ID_SQL,
  ACCOUNT_BY_POSTING_ROLE_SQL,
  ACCOUNT_DELETE_SQL,
  ACCOUNT_GROUP_ACCOUNT_COUNT_SQL,
  ACCOUNT_GROUP_BY_CODE_SQL,
  ACCOUNT_GROUP_BY_ID_SQL,
  ACCOUNT_GROUP_CHILD_COUNT_SQL,
  ACCOUNT_GROUP_DELETE_SQL,
  ACCOUNT_GROUP_INSERT_SQL,
  ACCOUNT_GROUP_SET_PARENT_SQL,
  ACCOUNT_GROUP_UPDATE_SQL,
  ACCOUNT_INSERT_SQL,
  ACCOUNT_JOURNAL_LINE_COUNT_SQL,
  ACCOUNT_UPDATE_SQL,
  ACCOUNTS_BY_IDS_SQL,
  BRANCH_EXISTS_SQL,
  ENSURE_JOURNAL_PARTITION_SQL,
  FISCAL_YEAR_BOUNDS_SQL,
  GL_CONTROL_BALANCE_SQL,
  JOURNAL_BY_ID_SQL,
  JOURNAL_INSERT_SQL,
  JOURNAL_LINES_SQL,
  JOURNAL_SOURCE_EXISTS_SQL,
  JOURNAL_LINE_INSERT_SQL,
  JOURNAL_LOCK_BY_ID_SQL,
  JOURNAL_REVERSAL_EXISTS_SQL,
  JOURNAL_SUBLEDGER_SQL,
  NEXT_JOURNAL_SEQUENCE_SQL,
  NORMAL_BALANCE_BY_POSTING_ROLE,
  PERIOD_BY_ID_SQL,
  PERIOD_BY_KEY_SQL,
  PERIOD_FOR_SHARE_SQL,
  PERIOD_INSERT_IF_MISSING_SQL,
  PERIOD_INSERT_SQL,
  PERIOD_SET_STATUS_SQL,
  POSTING_ROLES,
  STATEMENT_GROUPS,
  SUBLEDGER_BALANCE_SQL,
  SUBLEDGER_BOOKS_BY_ACCOUNT_SQL,
  SUBLEDGER_INSERT_SQL,
  SUBLEDGER_PARTY_BALANCE_SQL,
  SUBLEDGER_TYPES,
  accountGroupInsertParams,
  accountInsertParams,
  journalInsertParams,
  journalLineInsertParams,
  normalBalanceForAccountType,
  subledgerInsertParams,
  type AccountKind,
  type AccountType,
  type NormalBalance,
  type NormalBalanceCode,
  type PostingRole,
  type StatementGroup,
  type SubledgerType,
} from '../models/accounting.repo';
import { COST_CENTERS_BY_IDS_SQL } from '../models/accountingMasters.repo';
import { inventoryPostingDefinition } from './inventoryPostingRegistry';

/** The pg pool or a checked-out transaction client. */
export interface AccountingClient {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

const STATEMENT_GROUPS_BY_TYPE: Record<AccountType, readonly StatementGroup[]> = {
  ASSET: ['CURRENT_ASSET', 'NON_CURRENT_ASSET'],
  LIABILITY: ['CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY'],
  EQUITY: ['EQUITY', 'OTHER_COMPREHENSIVE_INCOME'],
  INCOME: ['REVENUE', 'OTHER_INCOME'],
  EXPENSE: [
    'COST_OF_SALES',
    'OPERATING_EXPENSE',
    'OTHER_EXPENSE',
    'BONUS',
    'DEPRECIATION_AMORTISATION',
    'IMPAIRMENT',
    'FINANCE_COST',
    'INCOME_TAX',
  ],
};

/**
 * The most lines one journal may carry.
 *
 * Payroll is the widest document: one salary-cost line plus up to seven credits
 * per employee (TDS, employee SSF, employer SSF, advance, loan, fixed deduction,
 * net). A payroll run splits into batches of up to 190 employees, so one batch
 * journal needs at most 1 + 7×190 = 1331 lines; the cap must stay above that.
 * Employer SSF and fixed deductions are posted lines now, and the previous 1000
 * would refuse a full batch.
 */
export const MAX_JOURNAL_LINES = 1500;

const SUBLEDGER_TYPES_SET = new Set<string>(SUBLEDGER_TYPES);
const POSTING_ROLES_SET = new Set<string>(POSTING_ROLES);
const ACCOUNT_KINDS_SET = new Set<string>(ACCOUNT_KINDS);

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function accountCode(value: unknown): string {
  const code = text(value, 30).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._-]{0,29}$/.test(code)) {
    throw new ApiError(400, 'Account code must be 1–30 letters, digits, dots, dashes or underscores.');
  }
  return code;
}

/**
 * A ledger's cash/bank classification is separate from its posting role. The
 * default CASH/BANK ledgers carry both, while extra tills and bank accounts
 * carry only the kind. The two fields must still agree: a CASH ledger cannot
 * hold a BANK default, and a non-cash ledger cannot hold either default.
 */
function accountKind(
  value: unknown,
  postingRole: PostingRole | null,
  fallback: AccountKind = 'OTHER'
): AccountKind {
  const raw = text(value, 10).toUpperCase();
  const inferred = raw || fallback;
  if (!ACCOUNT_KINDS_SET.has(inferred)) {
    throw new ApiError(400, `Account kind must be one of: ${ACCOUNT_KINDS.join(', ')}.`);
  }
  const kind = inferred as AccountKind;
  if (postingRole === 'CASH' && kind !== 'CASH') {
    throw new ApiError(400, 'A ledger holding the CASH posting role must have account kind CASH.');
  }
  if (postingRole === 'BANK' && kind !== 'BANK') {
    throw new ApiError(400, 'A ledger holding the BANK posting role must have account kind BANK.');
  }
  if ((kind === 'CASH' || kind === 'BANK') && postingRole && postingRole !== kind) {
    throw new ApiError(
      400,
      `A ${kind} ledger can only hold the ${kind} posting role; ${postingRole} belongs to a different ledger.`
    );
  }
  if (kind === 'WALLET' && postingRole) {
    throw new ApiError(400, 'A wallet clearing ledger cannot hold a posting role; settle through its bank account.');
  }
  return kind;
}

const PROVIDER_CODES = new Set(['ESEWA', 'KHALTI', 'NEPAL_PAY']);

/**
 * Custody ownership and PSP metadata. A ledger can name one branch owner; NULL
 * is a shared/company ledger. Wallet clearing ledgers must name the provider
 * they represent, and may name the bank account that receives settlements.
 */
async function custodyMetadata(
  client: AccountingClient,
  input: Record<string, unknown>,
  kind: AccountKind,
  existing?: Record<string, any>
) {
  const has = (field: string) => Object.prototype.hasOwnProperty.call(input, field);
  let branchId = has('branchId') ? text(input.branchId, 50) || null : existing?.branchId || null;
  if (branchId) {
    if (!(await client.query(BRANCH_EXISTS_SQL, [branchId])).rows[0]) {
      throw new ApiError(400, `Branch ${branchId} does not exist.`);
    }
  }
  if (kind === 'OTHER') branchId = branchId || null;

  let providerCode = has('providerCode')
    ? text(input.providerCode, 30).toUpperCase() || null
    : existing?.providerCode || null;
  let merchantId = has('merchantId')
    ? text(input.merchantId, 100) || null
    : existing?.merchantId || null;
  let settlementAccountId = has('settlementAccountId')
    ? text(input.settlementAccountId, 50) || null
    : existing?.settlementAccountId || null;

  if (kind !== 'WALLET') {
    if (providerCode || merchantId || settlementAccountId) {
      throw new ApiError(400, 'Provider and settlement details are only allowed on a WALLET ledger.');
    }
    return { branchId, providerCode: null, merchantId: null, settlementAccountId: null };
  }

  if (!providerCode) {
    throw new ApiError(400, 'A WALLET ledger must name its provider (ESEWA, KHALTI or NEPAL_PAY).');
  }
  if (!PROVIDER_CODES.has(providerCode)) {
    throw new ApiError(400, 'Provider must be one of: ESEWA, KHALTI, NEPAL_PAY.');
  }
  if (settlementAccountId) {
    const settlement = (await client.query(ACCOUNT_BY_ID_SQL, [settlementAccountId])).rows[0];
    if (!settlement) throw new ApiError(400, 'The settlement account does not exist.');
    if (settlement.accountKind !== 'BANK') {
      throw new ApiError(400, 'A wallet settlement account must be a BANK ledger.');
    }
    if (!settlement.isActive) throw new ApiError(400, 'The wallet settlement account is inactive.');
  }
  return { branchId, providerCode, merchantId, settlementAccountId };
}

function bankMetadata(
  input: Record<string, unknown>,
  kind: AccountKind,
  existing?: Record<string, any>
) {
  const fields = ['bankName', 'bankBranch', 'accountNumber', 'accountHolder', 'swiftCode'] as const;
  const allowed = kind === 'BANK';
  const provided = fields.some((field) =>
    Object.prototype.hasOwnProperty.call(input, field) && Boolean(text(input[field], 150))
  );
  if (!allowed && provided) {
    throw new ApiError(400, 'Bank details are only allowed on a ledger with account kind BANK.');
  }
  return {
    bankName: allowed
      ? Object.prototype.hasOwnProperty.call(input, 'bankName')
        ? text(input.bankName, 150) || null
        : existing?.bankName || null
      : null,
    bankBranch: allowed
      ? Object.prototype.hasOwnProperty.call(input, 'bankBranch')
        ? text(input.bankBranch, 150) || null
        : existing?.bankBranch || null
      : null,
    accountNumber: allowed
      ? Object.prototype.hasOwnProperty.call(input, 'accountNumber')
        ? text(input.accountNumber, 100) || null
        : existing?.accountNumber || null
      : null,
    accountHolder: allowed
      ? Object.prototype.hasOwnProperty.call(input, 'accountHolder')
        ? text(input.accountHolder, 150) || null
        : existing?.accountHolder || null
      : null,
    swiftCode: allowed
      ? Object.prototype.hasOwnProperty.call(input, 'swiftCode')
        ? text(input.swiftCode, 50) || null
        : existing?.swiftCode || null
      : null,
  };
}

/** A real AD calendar date in YYYY-MM-DD form. */
export function isAccountingDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function requireDate(value: unknown): string {
  const date = text(value, 10);
  if (!isAccountingDate(date)) throw new ApiError(400, 'A real journal date (YYYY-MM-DD) is required.');
  return date;
}

function optionalDate(value: unknown, field: string): string | null {
  const date = text(value, 10);
  if (!date) return null;
  if (!isAccountingDate(date)) {
    throw new ApiError(400, `${field} must be a real date (YYYY-MM-DD).`);
  }
  return date;
}

/** ISO period key (YYYY-MM) → its inclusive calendar-month bounds. */
export function periodBounds(periodKey: unknown): { periodKey: string; startDateAD: string; endDateAD: string } {
  const key = text(periodKey, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) {
    throw new ApiError(400, 'Period must be a calendar month in YYYY-MM form.');
  }
  const [year, month] = key.split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 0));
  return {
    periodKey: key,
    startDateAD: start.toISOString().slice(0, 10),
    endDateAD: end.toISOString().slice(0, 10),
  };
}

export function periodKeyForDate(date: string): string {
  return date.slice(0, 7);
}

async function fiscalYearForDate(client: AccountingClient, date: string): Promise<any> {
  const found = await client.query(FISCAL_YEAR_BOUNDS_SQL, [date]);
  const fiscalYear = found.rows[0];
  if (!fiscalYear) throw new ApiError(400, `No fiscal year contains ${date}. Create the fiscal year first.`);
  return fiscalYear;
}

/**
 * The monthly period for a date, created OPEN on first use. A period that was
 * explicitly closed stays closed: posting must fail, not reopen it by accident.
 *
 * The row is read with `FOR SHARE OF p`, so the answer cannot change under the
 * posting: a close either waits for this transaction or has already committed
 * when the read returns. The foreign key from `gl_journals` is not enough — it
 * takes FOR KEY SHARE, which does not conflict with the close's UPDATE.
 */
async function ensureOpenPeriod(client: AccountingClient, date: string): Promise<any> {
  const fiscalYear = await fiscalYearForDate(client, date);
  // The year's row was shared-locked by the read above, so this is the
  // committed flag, not a cache: a close either waits for this posting or has
  // already flipped the flag before the posting started. A closed year refuses
  // every posting that is not individually authorized, and the fiscal-year HTTP
  // gate is not the only entry point (an outbox flush posts straight into this
  // function), so the refusal cannot live in the route alone.
  if (fiscalYear.isClosed === true && !closedFiscalYearOverrideReason()) {
    throw new ApiError(
      409,
      `Fiscal year ${fiscalYear.code} is closed; nothing can be posted into it. A Super Admin may post an audited adjustment with a written reason.`
    );
  }
  const { periodKey, startDateAD, endDateAD } = periodBounds(periodKeyForDate(date));
  let period = (await client.query(PERIOD_FOR_SHARE_SQL, [fiscalYear.id, periodKey])).rows[0];
  if (!period) {
    // Two concurrent first-postings of the same month must both end up on the
    // one period row; the loser's ON CONFLICT no-op is followed by a re-read.
    // Both bounds carry the BS half before the row exists, so a period can
    // never be created AD-only by a posting path.
    const startDateBS = await bsDateOrThrow(startDateAD, client);
    const endDateBS = await bsDateOrThrow(endDateAD, client);
    const id = `glp-${crypto.randomUUID()}`;
    await client.query(PERIOD_INSERT_IF_MISSING_SQL, [
      id,
      fiscalYear.id,
      periodKey,
      startDateAD,
      startDateBS,
      endDateAD,
      endDateBS,
    ]);
    period = (await client.query(PERIOD_FOR_SHARE_SQL, [fiscalYear.id, periodKey])).rows[0];
  }
  if (period.status !== 'OPEN') {
    throw new ApiError(409, `Accounting period ${periodKey} is closed. Reopen it before posting.`);
  }
  return period;
}

/** Explicit period creation for the setup screen. */
export async function createPeriod(client: AccountingClient, input: { periodKey?: unknown; isDemo?: boolean }) {
  const { periodKey, startDateAD, endDateAD } = periodBounds(input.periodKey);
  // A Nepali fiscal year begins mid-month (Shrawan 1), so the first calendar
  // period starts before the fiscal-year start. Resolve the year from the
  // period start when it falls inside one, otherwise from its end (the first
  // month), never by assuming the month start is inside the year.
  const fiscalYear =
    (await client.query(FISCAL_YEAR_BOUNDS_SQL, [startDateAD])).rows[0] ||
    (await client.query(FISCAL_YEAR_BOUNDS_SQL, [endDateAD])).rows[0];
  if (!fiscalYear) {
    throw new ApiError(400, `No fiscal year contains the period ${periodKey}. Create the fiscal year first.`);
  }
  const existing = (await client.query(PERIOD_BY_KEY_SQL, [fiscalYear.id, periodKey])).rows[0];
  if (existing) throw new ApiError(409, `Accounting period ${periodKey} already exists.`);
  const startDateBS = await bsDateOrThrow(startDateAD, client);
  const endDateBS = await bsDateOrThrow(endDateAD, client);
  const id = `glp-${crypto.randomUUID()}`;
  await client.query(PERIOD_INSERT_SQL, [
    id,
    fiscalYear.id,
    periodKey,
    startDateAD,
    startDateBS,
    endDateAD,
    endDateBS,
  ]);
  return (await client.query(PERIOD_BY_ID_SQL, [id])).rows[0];
}

/** Close or reopen a period. Repeating the current state is a no-op. */
export async function setPeriodStatus(
  client: AccountingClient,
  periodId: string,
  status: 'OPEN' | 'CLOSED',
  actor: string | null
) {
  const period = (await client.query(PERIOD_BY_ID_SQL, [periodId])).rows[0];
  if (!period) throw new ApiError(404, 'Accounting period not found.');
  if (period.status === status) return period;
  await client.query(PERIOD_SET_STATUS_SQL, [periodId, status, actor]);
  return (await client.query(PERIOD_BY_ID_SQL, [periodId])).rows[0];
}

export async function createAccountGroup(
  client: AccountingClient,
  input: {
    parentId?: unknown;
    code?: unknown;
    name?: unknown;
    accountType?: unknown;
    statementGroup?: unknown;
    normalBalance?: unknown;
    sortOrder?: unknown;
    isDemo?: boolean;
  }
) {
  const code = accountCode(input.code);
  const name = text(input.name, 150);
  if (!name) throw new ApiError(400, 'Account group name is required.');

  const parentId = text(input.parentId, 50) || null;
  let parent: any = null;
  if (parentId) {
    parent = (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [parentId])).rows[0];
    if (!parent) throw new ApiError(400, 'Parent account group not found.');
  }

  // A sub-group inherits its parent's accounting nature; letting a caller send
  // a conflicting type would make the same branch of the chart report in two
  // different statement sections.
  let accountType: AccountType;
  let statementGroup: StatementGroup;
  let normalBalance: NormalBalance;
  if (parent) {
    accountType = parent.accountType as AccountType;
    statementGroup = parent.statementGroup as StatementGroup;
    normalBalance = parent.normalBalance as NormalBalance;
  } else {
    accountType = text(input.accountType, 20).toUpperCase() as AccountType;
    if (!ACCOUNT_TYPES.includes(accountType)) {
      throw new ApiError(400, `Account type must be one of: ${ACCOUNT_TYPES.join(', ')}.`);
    }
    statementGroup = text(input.statementGroup, 30).toUpperCase() as StatementGroup;
    if (!STATEMENT_GROUPS.includes(statementGroup)) {
      throw new ApiError(400, `Statement group must be one of: ${STATEMENT_GROUPS.join(', ')}.`);
    }
    if (!STATEMENT_GROUPS_BY_TYPE[accountType].includes(statementGroup)) {
      throw new ApiError(
        400,
        `Statement group ${statementGroup} cannot belong to an ${accountType} group. Expected: ${STATEMENT_GROUPS_BY_TYPE[accountType].join(' or ')}.`
      );
    }
    const requestedBalance = text(input.normalBalance, 6).toUpperCase();
    normalBalance =
      requestedBalance === 'DEBIT' || requestedBalance === 'CREDIT'
        ? requestedBalance
        : accountType === 'ASSET' || accountType === 'EXPENSE'
          ? 'DEBIT'
          : 'CREDIT';
  }

  if ((await client.query(ACCOUNT_GROUP_BY_CODE_SQL, [code])).rows[0]) {
    throw new ApiError(409, `Account group code ${code} already exists.`);
  }
  // Seeded groups use `glg-<code>`; keep runtime-created groups on the same
  // convention so every row can be traced back to its human-readable code.
  const id = `glg-${code}`;
  const sortOrder = Math.trunc(Number(input.sortOrder));
  await client.query(
    ACCOUNT_GROUP_INSERT_SQL,
    accountGroupInsertParams({
      id,
      parentId,
      code,
      name,
      accountType,
      statementGroup,
      normalBalance,
      sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
      isDemo: input.isDemo,
    })
  );
  return (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [id])).rows[0];
}

/**
 * A group may move under any other group, but never under itself or one of its
 * descendants. The move rule already refuses a non-empty group, so this is a
 * second line of defence for a malformed or concurrently edited tree.
 */
async function assertGroupMoveDoesNotCycle(
  client: AccountingClient,
  groupId: string,
  parentId: string
) {
  let currentId: string | null = parentId;
  const seen = new Set<string>();
  while (currentId) {
    if (currentId === groupId) {
      throw new ApiError(400, 'A group cannot be moved under itself or one of its descendants.');
    }
    if (seen.has(currentId)) {
      throw new ApiError(400, 'The account group hierarchy contains a cycle.');
    }
    seen.add(currentId);
    const row: { parentId?: string | null } | undefined = (
      await client.query(ACCOUNT_GROUP_BY_ID_SQL, [currentId])
    ).rows[0];
    currentId = row?.parentId ? String(row.parentId) : null;
  }
}

/**
 * Correct a group's label, parent or display order. `code`, type and statement
 * mapping are deliberately not editable: they are the report structure every
 * posted account was classified under, so changing them would rewrite history.
 */
export async function updateAccountGroup(
  client: AccountingClient,
  groupId: string,
  input: { parentId?: unknown; name?: unknown; sortOrder?: unknown }
) {
  const existing = (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [groupId])).rows[0];
  if (!existing) throw new ApiError(404, 'Account group not found.');
  if (['code', 'accountType', 'statementGroup', 'normalBalance'].some((key) => Object.prototype.hasOwnProperty.call(input, key))) {
    throw new ApiError(
      400,
      'A group code, type, normal balance and statement mapping cannot be changed once the group exists.'
    );
  }

  let newParent: any = null;
  if (Object.prototype.hasOwnProperty.call(input, 'parentId')) {
    const parentId = text(input.parentId, 50) || null;
    if (parentId !== (existing.parentId || null)) {
      if (parentId === groupId) throw new ApiError(400, 'A group cannot be its own parent.');
      if (parentId) {
        newParent = (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [parentId])).rows[0];
        if (!newParent) throw new ApiError(400, 'Parent account group not found.');
        await assertGroupMoveDoesNotCycle(client, groupId, newParent.id);
      }
      // Moving a group reclassifies every account under it in every past
      // statement, so only an empty branch of the chart may move.
      const used = Number((await client.query(ACCOUNT_GROUP_ACCOUNT_COUNT_SQL, [groupId])).rows[0]?.count) || 0;
      const children = Number((await client.query(ACCOUNT_GROUP_CHILD_COUNT_SQL, [groupId])).rows[0]?.count) || 0;
      if (used > 0 || children > 0) {
        throw new ApiError(
          409,
          `Account group ${existing.code} still has ${used} account${used === 1 ? '' : 's'} and ${children} sub-group${children === 1 ? '' : 's'}. Move an empty group only.`
        );
      }
      await client.query(ACCOUNT_GROUP_SET_PARENT_SQL, [
        groupId,
        parentId,
        newParent ? newParent.accountType : existing.accountType,
        newParent ? newParent.statementGroup : existing.statementGroup,
        newParent ? newParent.normalBalance : existing.normalBalance,
      ]);
    }
  }

  let name: string | null = null;
  if (Object.prototype.hasOwnProperty.call(input, 'name')) {
    name = text(input.name, 150);
    if (!name) throw new ApiError(400, 'Account group name cannot be empty.');
  }
  let sortOrder: number | null = null;
  if (Object.prototype.hasOwnProperty.call(input, 'sortOrder')) {
    const parsed = Math.trunc(Number(input.sortOrder));
    if (!Number.isFinite(parsed)) throw new ApiError(400, 'Sort order must be a whole number.');
    sortOrder = parsed;
  }

  await client.query(ACCOUNT_GROUP_UPDATE_SQL, [groupId, name, sortOrder]);
  return (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [groupId])).rows[0];
}

/** Delete an empty group; any account — active or not — blocks it. */
export async function deleteAccountGroup(client: AccountingClient, groupId: string) {
  const existing = (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [groupId])).rows[0];
  if (!existing) throw new ApiError(404, 'Account group not found.');
  const used = Number((await client.query(ACCOUNT_GROUP_ACCOUNT_COUNT_SQL, [groupId])).rows[0]?.count) || 0;
  const children = Number((await client.query(ACCOUNT_GROUP_CHILD_COUNT_SQL, [groupId])).rows[0]?.count) || 0;
  if (used > 0 || children > 0) {
    const parts = [
      used > 0 ? `${used} account${used === 1 ? '' : 's'}` : '',
      children > 0 ? `${children} sub-group${children === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    throw new ApiError(
      409,
      `Account group ${existing.code} still has ${parts.join(' and ')}. Move or delete them first.`
    );
  }
  await client.query(ACCOUNT_GROUP_DELETE_SQL, [groupId]);
  return existing;
}

/**
 * The extra GL-master fields are display/default metadata, not posting inputs.
 * Keep them to primitive values and a bounded size so the jsonb profile cannot
 * become a second, unvalidated account record.
 */
function readMasterProfile(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'The GL master profile must be an object.');
  }
  const profile: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,39}$/.test(key)) continue;
    if (typeof raw === 'string') profile[key] = raw.slice(0, 500);
    else if (typeof raw === 'number' && Number.isFinite(raw)) profile[key] = raw;
    else if (typeof raw === 'boolean') profile[key] = raw;
  }
  if (JSON.stringify(profile).length > 8000) {
    throw new ApiError(400, 'The GL master profile is too large.');
  }
  return profile;
}

export async function createAccount(
  client: AccountingClient,
  input: {
    code?: unknown;
    name?: unknown;
    groupId?: unknown;
    description?: unknown;
    isControl?: unknown;
    subledgerType?: unknown;
    postingRole?: unknown;
    accountKind?: unknown;
    branchId?: unknown;
    providerCode?: unknown;
    merchantId?: unknown;
    settlementAccountId?: unknown;
    bankName?: unknown;
    bankBranch?: unknown;
    accountNumber?: unknown;
    accountHolder?: unknown;
    swiftCode?: unknown;
    masterProfile?: unknown;
    isDemo?: boolean;
  }
) {
  const code = accountCode(input.code);
  const name = text(input.name, 150);
  if (!name) throw new ApiError(400, 'Account name is required.');
  const groupId = text(input.groupId, 50);
  const group = (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [groupId])).rows[0];
  if (!group) throw new ApiError(400, 'Account group not found.');

  const subledgerType = (text(input.subledgerType, 30).toUpperCase() || 'NONE') as SubledgerType;
  if (!SUBLEDGER_TYPES_SET.has(subledgerType)) {
    throw new ApiError(400, `Subledger type must be one of: ${SUBLEDGER_TYPES.join(', ')}.`);
  }
  // `isControl` is accepted for convenience, but the subledger type is the
  // authority: naming one means the account is a control account.
  const isControl = input.isControl === undefined ? subledgerType !== 'NONE' : Boolean(input.isControl);
  if (isControl !== (subledgerType !== 'NONE')) {
    throw new ApiError(400, 'A control account must name a subledger type, and an ordinary account must use NONE.');
  }

  const postingRoleRaw = text(input.postingRole, 40).toUpperCase();
  const postingRole = (postingRoleRaw || null) as PostingRole | null;
  if (postingRole && !POSTING_ROLES_SET.has(postingRole)) {
    throw new ApiError(400, `Posting role must be one of: ${POSTING_ROLES.join(', ')}.`);
  }
  const kind = accountKind(
    input.accountKind,
    postingRole,
    postingRole === 'CASH' ? 'CASH' : postingRole === 'BANK' ? 'BANK' : 'OTHER'
  );
  const bank = bankMetadata(input as Record<string, unknown>, kind);
  const custody = await custodyMetadata(client, input as Record<string, unknown>, kind);
  if ((await client.query(ACCOUNT_BY_CODE_SQL, [code])).rows[0]) {
    throw new ApiError(409, `Account code ${code} already exists.`);
  }
  if (postingRole && (await client.query(ACCOUNT_BY_POSTING_ROLE_SQL, [postingRole])).rows[0]) {
    throw new ApiError(409, `Posting role ${postingRole} is already assigned to another account.`);
  }

  // Accounts follow the chart's `gla-<code>` convention, matching the seed.
  const id = `gla-${code}`;
  await client.query(
    ACCOUNT_INSERT_SQL,
    accountInsertParams({
      id,
      code,
      name,
      groupId,
      description: text(input.description, 500) || null,
      isControl,
      subledgerType,
      postingRole,
      accountKind: kind,
      ...custody,
      ...bank,
      masterProfile: readMasterProfile(input.masterProfile) || {},
      // Permanent side, fixed at creation. A posting role always implies one;
      // an unmapped account follows the nature of its group.
      normalBalance: postingRole
        ? NORMAL_BALANCE_BY_POSTING_ROLE[postingRole]
        : normalBalanceForAccountType(group.accountType as AccountType),
      isDemo: input.isDemo,
    })
  );
  return (await client.query(ACCOUNT_BY_ID_SQL, [id])).rows[0];
}

/**
 * Edit an account's name, description, group, posting default or active flag.
 * A posted account may still move between groups that preserve its account
 * type, statement group and normal balance; changing that accounting nature
 * would silently reclassify historical statements, so it remains blocked.
 */
export async function updateAccount(
  client: AccountingClient,
  accountId: string,
  input: {
    name?: unknown;
    description?: unknown;
    groupId?: unknown;
    postingRole?: unknown;
    isActive?: unknown;
    accountKind?: unknown;
    branchId?: unknown;
    providerCode?: unknown;
    merchantId?: unknown;
    settlementAccountId?: unknown;
    bankName?: unknown;
    bankBranch?: unknown;
    accountNumber?: unknown;
    accountHolder?: unknown;
    swiftCode?: unknown;
    masterProfile?: unknown;
  }
) {
  const existing = (await client.query(ACCOUNT_BY_ID_SQL, [accountId])).rows[0];
  if (!existing) throw new ApiError(404, 'Account not found.');
  if (['code', 'subledgerType', 'isControl'].some((key) => Object.prototype.hasOwnProperty.call(input, key))) {
    throw new ApiError(
      400,
      'An account code and its control/subledger nature cannot be changed. Create a new account instead.'
    );
  }

  let postingRole: PostingRole | null = existing.postingRole || null;
  if (Object.prototype.hasOwnProperty.call(input, 'postingRole')) {
    const raw = text(input.postingRole, 40).toUpperCase();
    if (raw && !POSTING_ROLES_SET.has(raw)) {
      throw new ApiError(400, `Posting role must be one of: ${POSTING_ROLES.join(', ')}.`);
    }
    postingRole = (raw || null) as PostingRole | null;
    if (postingRole) {
      const assigned = (await client.query(ACCOUNT_BY_POSTING_ROLE_SQL, [postingRole])).rows[0];
      if (assigned && assigned.id !== accountId) {
        throw new ApiError(409, `Posting role ${postingRole} is already assigned to another account.`);
      }
    }
  }
  if (input.isActive === false) postingRole = null;

  const existingKind: AccountKind =
    existing.accountKind === 'CASH' || existing.accountKind === 'BANK' || existing.accountKind === 'WALLET'
      ? existing.accountKind
      : existing.postingRole === 'CASH'
        ? 'CASH'
        : existing.postingRole === 'BANK'
          ? 'BANK'
          : 'OTHER';
  const kind = accountKind(input.accountKind, postingRole, existingKind);
  const bank = bankMetadata(input as Record<string, unknown>, kind, existing);
  const custody = await custodyMetadata(client, input as Record<string, unknown>, kind, existing);

  const name = Object.prototype.hasOwnProperty.call(input, 'name') ? text(input.name, 150) : undefined;
  if (name !== undefined && !name) throw new ApiError(400, 'Account name cannot be empty.');
  const description = Object.prototype.hasOwnProperty.call(input, 'description')
    ? text(input.description, 500) || null
    : undefined;
  const isActive =
    typeof input.isActive === 'boolean' ? input.isActive : undefined;
  const masterProfile = readMasterProfile(input.masterProfile);

  let groupId: string | null = null;
  if (Object.prototype.hasOwnProperty.call(input, 'groupId')) {
    groupId = text(input.groupId, 50);
    const group = (await client.query(ACCOUNT_GROUP_BY_ID_SQL, [groupId])).rows[0];
    if (!group) throw new ApiError(400, 'Account group not found.');
    if (groupId !== existing.groupId) {
      const used = Number((await client.query(ACCOUNT_JOURNAL_LINE_COUNT_SQL, [accountId])).rows[0]?.count) || 0;
      const preservesNature =
        group.accountType === existing.accountType &&
        group.statementGroup === existing.statementGroup &&
        group.normalBalance === existing.normalBalance;
      if (used > 0 && !preservesNature) {
        throw new ApiError(
          409,
          `Account ${existing.code} has posted entries and can only move to a group with the same account type, statement group and normal balance. ${group.code} is ${group.accountType}/${group.statementGroup}/${group.normalBalance}; the account is ${existing.accountType}/${existing.statementGroup}/${existing.normalBalance}.`
        );
      }
    }
  }

  await client.query(ACCOUNT_UPDATE_SQL, [
    accountId,
    name === undefined ? null : name,
    description === undefined ? null : description,
    postingRole,
    isActive === undefined ? null : isActive,
    groupId,
    kind,
    custody.branchId,
    custody.providerCode,
    custody.merchantId,
    custody.settlementAccountId,
    bank.bankName,
    bank.bankBranch,
    bank.accountNumber,
    bank.accountHolder,
    bank.swiftCode,
    masterProfile === undefined ? null : masterProfile,
  ]);
  return (await client.query(ACCOUNT_BY_ID_SQL, [accountId])).rows[0];
}

/**
 * Delete an unused account. An account holding a posting role must have the
 * role cleared first (deactivating does that), and one with posted lines is
 * history, not configuration, so it can only be deactivated.
 */
export async function deleteAccount(client: AccountingClient, accountId: string) {
  const existing = (await client.query(ACCOUNT_BY_ID_SQL, [accountId])).rows[0];
  if (!existing) throw new ApiError(404, 'Account not found.');
  if (existing.postingRole) {
    throw new ApiError(
      409,
      `Account ${existing.code} holds the ${existing.postingRole} posting role. Clear or reassign the role before deleting it.`
    );
  }
  const used = Number((await client.query(ACCOUNT_JOURNAL_LINE_COUNT_SQL, [accountId])).rows[0]?.count) || 0;
  if (used > 0) {
    throw new ApiError(
      409,
      `Account ${existing.code} has ${used} posted line${used === 1 ? '' : 's'} and cannot be deleted. Deactivate it instead.`
    );
  }
  await client.query(ACCOUNT_DELETE_SQL, [accountId]);
  return existing;
}

export interface JournalLineInput {
  accountId?: unknown;
  costCenterId?: unknown;
  debit?: unknown;
  credit?: unknown;
  memo?: unknown;
  subledgerType?: unknown;
  partyId?: unknown;
  partyName?: unknown;
}

export interface PostJournalInput {
  journalDateAD?: unknown;
  branchId?: unknown;
  memo?: unknown;
  sourceType?: unknown;
  sourceId?: unknown;
  voucherType?: unknown;
  voucherClass?: unknown;
  /** Register class for a manual cash/bank voucher (CR/BR/CP/BP/CT/JV). */
  documentType?: unknown;
  referenceNo?: unknown;
  referenceDateAD?: unknown;
  chequeNo?: unknown;
  chequeDateAD?: unknown;
  currency?: unknown;
  exchangeRate?: unknown;
  reversalOfId?: unknown;
  isDemo?: boolean;
  lines?: JournalLineInput[];
  actor?: string | null;
}

function amount(value: unknown, field: string): number {
  const parsed = roundMoney(Number(value));
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ApiError(400, `${field} must be a non-negative amount.`);
  }
  if (parsed > 99_999_999_999.99) throw new ApiError(400, `${field} exceeds the ledger limit.`);
  return parsed;
}

/**
 * Post one balanced journal. Safe to call inside an existing transaction; it
 * never opens/commits one itself.
 */
export async function postJournal(
  client: AccountingClient,
  input: PostJournalInput
): Promise<{ id: string; journalNo: string; periodId: string; fiscalYearId: string }> {
  const journalDateAD = requireDate(input.journalDateAD);
  const branchId = text(input.branchId, 50);
  if (!branchId) throw new ApiError(400, 'A branch is required for every journal.');
  if (!(await client.query(BRANCH_EXISTS_SQL, [branchId])).rows[0]) {
    throw new ApiError(400, `Branch ${branchId} does not exist.`);
  }
  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (rawLines.length < 2) throw new ApiError(400, 'A journal needs at least two lines.');
  // Payroll is the widest document: one salary-cost line plus up to seven credits
  // per employee (TDS, employee SSF, employer SSF, advance, loan, fixed deduction,
  // net), with batches of up to 190 employees: 1 + 7×190 = 1331. The cap was
  // 1000 when payroll issued five credits per employee and the employer SSF share
  // was not posted, which a full run already nearly reached.
  if (rawLines.length > MAX_JOURNAL_LINES) {
    throw new ApiError(400, `A journal can hold at most ${MAX_JOURNAL_LINES} lines.`);
  }

  const accountIds = [...new Set(rawLines.map((line) => text(line?.accountId, 50)).filter(Boolean))];
  if (accountIds.length === 0) throw new ApiError(400, 'Every journal line needs an account.');
  const accounts = (await client.query(ACCOUNTS_BY_IDS_SQL, [accountIds])).rows;
  const accountsById = new Map<string, any>(accounts.map((account) => [account.id, account]));
  const rawCostCenterIds = [
    ...new Set(rawLines.map((line) => text(line?.costCenterId, 50)).filter(Boolean)),
  ];
  const costCenters = rawCostCenterIds.length
    ? (await client.query(COST_CENTERS_BY_IDS_SQL, [rawCostCenterIds])).rows
    : [];
  const costCentersById = new Map<string, any>(
    costCenters.map((center) => [center.id, center])
  );

  const lines = rawLines.map((raw, index) => {
    const lineNo = index + 1;
    const accountId = text(raw?.accountId, 50);
    const account = accountsById.get(accountId);
    if (!account) throw new ApiError(400, `Line ${lineNo}: account not found.`);
    if (!account.isActive) throw new ApiError(400, `Line ${lineNo}: account ${account.code} is inactive.`);
    if (account.branchId && account.branchId !== branchId) {
      throw new ApiError(
        400,
        `Line ${lineNo}: ledger ${account.code} belongs to branch ${account.branchId}, not ${branchId}.`
      );
    }
    const debit = amount(raw?.debit, `Line ${lineNo} debit`);
    const credit = amount(raw?.credit, `Line ${lineNo} credit`);
    if ((debit > 0) === (credit > 0)) {
      throw new ApiError(400, `Line ${lineNo} must have exactly one of debit or credit.`);
    }

    const costCenterId = text(raw?.costCenterId, 50) || null;
    if (costCenterId) {
      const center = costCentersById.get(costCenterId);
      if (!center) throw new ApiError(400, `Line ${lineNo}: cost centre not found.`);
      if (!center.active) throw new ApiError(400, `Line ${lineNo}: cost centre ${center.code} is inactive.`);
      if (center.branchId && center.branchId !== branchId) {
        throw new ApiError(
          400,
          `Line ${lineNo}: cost centre ${center.code} belongs to another branch.`
        );
      }
    }

    const rawSubledger = text(raw?.subledgerType, 30).toUpperCase();
    const partyId = text(raw?.partyId, 100) || null;
    const partyName = text(raw?.partyName, 200) || null;
    if (account.isControl) {
      const subledgerType = rawSubledger as SubledgerType;
      if (subledgerType !== account.subledgerType) {
        throw new ApiError(
          400,
          `Line ${lineNo}: control account ${account.code} requires a ${account.subledgerType} subledger entry.`
        );
      }
      if (!partyId && !partyName) {
        throw new ApiError(400, `Line ${lineNo}: a control-account line must name the subledger party.`);
      }
      return { lineNo, account, costCenterId, debit, credit, memo: text(raw?.memo, 300) || null, subledgerType, partyId, partyName };
    }
    if (rawSubledger && rawSubledger !== 'NONE') {
      throw new ApiError(400, `Line ${lineNo}: account ${account.code} is not a control account.`);
    }
    return { lineNo, account, costCenterId, debit, credit, memo: text(raw?.memo, 300) || null, subledgerType: 'NONE' as const, partyId: null, partyName: null };
  });

  const totalDebit = roundMoney(lines.reduce((sum, line) => sum + line.debit, 0));
  const totalCredit = roundMoney(lines.reduce((sum, line) => sum + line.credit, 0));
  if (totalDebit <= 0) throw new ApiError(400, 'A journal must carry a positive amount.');
  if (Math.abs(totalDebit - totalCredit) >= 0.005) {
    throw new ApiError(
      400,
      `Journal is not balanced: debits ${totalDebit.toFixed(2)} ≠ credits ${totalCredit.toFixed(2)}.`
    );
  }

  // Every control account must have an active book before it can post. The
  // book may be the account-wide one or a party's own book (an employee under
  // Salary Payable, a customer under AR); a missing book is a configuration
  // error, not a NULL that silently disconnects the GL from its subledger.
  const booksByAccount = new Map<string, Array<{ id: string; partyId: string | null }>>();
  for (const line of lines) {
    if (!line.account.isControl || booksByAccount.has(line.account.id)) continue;
    const books = (await client.query(SUBLEDGER_BOOKS_BY_ACCOUNT_SQL, [line.account.id]))
      .rows as Array<{ id: string; partyId: string | null }>;
    if (books.length === 0) {
      throw new ApiError(
        400,
        `Control account ${line.account.code} ${line.account.name} has no active subledger book. Create one in Accounting → Subledgers before posting.`
      );
    }
    booksByAccount.set(line.account.id, books);
  }

  const period = await ensureOpenPeriod(client, journalDateAD);
  await client.query(ENSURE_JOURNAL_PARTITION_SQL, [journalDateAD]);
  const sourceType = text(input.sourceType, 30).toUpperCase() || 'MANUAL';
  const sourceId = text(input.sourceId, 100) || null;
  // A manual cash/bank voucher is not an AR/AP settlement document. Allowing
  // it to post a control line creates a receipt with no invoice/bill behind it,
  // so the party ledger and the control account disagree by construction.
  if (['CASH_RECEIPT', 'CASH_PAYMENT', 'CASH_BANK'].includes(sourceType)) {
    const controlLine = lines.find((line) =>
      ['AR_CONTROL', 'AP_CONTROL'].includes(String(line.account.postingRole || ''))
    );
    if (controlLine) {
      throw new ApiError(
        400,
        `Cash & Bank Entry cannot post ${controlLine.account.code} ${controlLine.account.name} directly. Use Record Customer Payment or Vendor Payment so the invoice/bill is allocated.`
      );
    }
  }
  if (sourceType === 'CASH_BANK') {
    const outsideCustody = lines.find(
      (line) => !['CASH', 'BANK', 'WALLET'].includes(String(line.account.accountKind || 'OTHER'))
    );
    if (outsideCustody) {
      throw new ApiError(
        400,
        `Contra / Transfer line ${outsideCustody.lineNo} must use a cash, bank or wallet ledger; ${outsideCustody.account.code} is ${outsideCustody.account.accountKind}.`
      );
    }
    if (new Set(lines.map((line) => line.account.id)).size < 2) {
      throw new ApiError(400, 'A Contra / Transfer must move money between two different custody ledgers.');
    }
  }
  const explicitDocumentType = text(input.documentType, 8).toUpperCase();
  // Manual sources have a class even when an older caller omits it. Source
  // documents (invoices, stock, payroll) keep their own numbering until their
  // own slice moves them onto the register.
  const documentType =
    explicitDocumentType ||
    (sourceType === 'MANUAL'
      ? 'JV'
      : sourceType === 'CASH_RECEIPT'
        ? 'CR'
        : sourceType === 'CASH_PAYMENT'
          ? 'CP'
          : sourceType === 'CASH_BANK'
            ? 'CT'
            : '');
  if (documentType && !['JV', 'CR', 'BR', 'CP', 'BP', 'CT'].includes(documentType)) {
    throw new ApiError(400, `Unsupported manual document class ${documentType}.`);
  }
  // An inventory document is one financial event. Refuse a replay before
  // allocating a journal number, so a double-click or retried request cannot
  // post the same stock movement twice. Other source families keep their
  // existing lifecycle guards.
  if (sourceId && inventoryPostingDefinition(sourceType)?.idempotent) {
    const existing = await client.query(JOURNAL_SOURCE_EXISTS_SQL, [sourceType, sourceId]);
    if (existing.rows[0]) {
      throw new ApiError(
        409,
        `Source ${sourceType}/${sourceId} already has posted journal ${existing.rows[0].id}. The stock document is idempotent and cannot post twice.`
      );
    }
  }
  // A caller that names a register class (the Cash & Bank screen) gets the
  // same branch/date/counter number as every operational document. The old
  // fiscal-year sequence remains only for API callers that do not name one,
  // and for source documents that already carry their own number.
  let journalNo: string;
  if (documentType) {
    journalNo = await issueNextDocNumber(branchId, documentType, journalDateAD, client);
  } else {
    const sequence = Number((await client.query(NEXT_JOURNAL_SEQUENCE_SQL)).rows[0]?.seq);
    if (!Number.isFinite(sequence) || sequence <= 0) {
      throw new ApiError(500, 'Could not allocate a journal number.');
    }
    // Only source documents that carry their own number (invoice, stock,
    // payroll) reach this branch; every manual source now has a register class.
    journalNo = `MJ-${period.fiscalYearCode}-${String(sequence).padStart(5, '0')}`;
  }
  const journalId = `glj-${crypto.randomUUID()}`;
  const currency = text(input.currency, 10).toUpperCase() || 'NPR';
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ApiError(400, 'Currency must be a three-letter ISO code.');
  }
  const exchangeRate = Number(input.exchangeRate ?? 1);
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0 || exchangeRate > 99_999_999) {
    throw new ApiError(400, 'Exchange rate must be a positive number.');
  }
  const voucherType = text(input.voucherType, 30).toUpperCase() || 'JOURNAL';
  const referenceDateAD = optionalDate(input.referenceDateAD, 'Reference date');
  const chequeDateAD = optionalDate(input.chequeDateAD, 'Cheque date');
  // Dual date is mandatory: every persisted AD date gets its BS half from the
  // seeded calendar, inside the same transaction. Client-supplied BS values
  // are ignored entirely, so they can neither override nor desynchronise it.
  const journalDateBS = await bsDateOrThrow(journalDateAD, client);
  const referenceDateBS = referenceDateAD
    ? await bsDateOrThrow(referenceDateAD, client)
    : null;
  const chequeDateBS = chequeDateAD ? await bsDateOrThrow(chequeDateAD, client) : null;
  await client.query(
    JOURNAL_INSERT_SQL,
    journalInsertParams({
      id: journalId,
      journalNo,
      journalDateAD,
      journalDateBS,
      fiscalYearId: period.fiscalYearId,
      periodId: period.id,
      branchId,
      sourceType,
      sourceId,
      voucherType,
      voucherClass: text(input.voucherClass, 50) || null,
      referenceNo: text(input.referenceNo, 100) || null,
      referenceDateAD,
      referenceDateBS,
      chequeNo: text(input.chequeNo, 100) || null,
      chequeDateAD,
      chequeDateBS,
      currency,
      exchangeRate: Math.round(exchangeRate * 1_000_000) / 1_000_000,
      memo: text(input.memo, 1000) || null,
      reversalOfId: text(input.reversalOfId, 50) || null,
      postedBy: input.actor || null,
      isDemo: input.isDemo,
    })
  );

  for (const line of lines) {
    const lineId = `gll-${crypto.randomUUID()}`;
    await client.query(
      JOURNAL_LINE_INSERT_SQL,
      journalLineInsertParams({
        id: lineId,
        journalId,
        journalDateAD,
        journalDateBS,
        lineNo: line.lineNo,
        accountId: line.account.id,
        costCenterId: line.costCenterId,
        branchId,
        debit: line.debit,
        credit: line.credit,
        memo: line.memo,
      })
    );
    if (line.account.isControl) {
      const books = booksByAccount.get(line.account.id) || [];
      // Party-specific book first, then the account-wide book, then the only
      // book on the account. Two or more party books without a general book
      // cannot serve an unrelated party, so that line is refused.
      const book =
        (line.partyId ? books.find((entry) => entry.partyId === line.partyId) : undefined) ??
        books.find((entry) => !entry.partyId) ??
        (books.length === 1 ? books[0] : null);
      if (!book) {
        throw new ApiError(
          400,
          `Control account ${line.account.code} ${line.account.name} has no subledger book for ${line.partyName || line.partyId}. Create that party's subledger or the account's general book before posting.`
        );
      }
      await client.query(
        SUBLEDGER_INSERT_SQL,
        subledgerInsertParams({
          id: `gls-${crypto.randomUUID()}`,
          journalId,
          journalLineId: lineId,
          accountId: line.account.id,
          subledgerId: book.id,
          subledgerType: line.subledgerType as Exclude<SubledgerType, 'NONE'>,
          partyId: line.partyId,
          partyName: line.partyName,
          branchId,
          entryDateAD: journalDateAD,
          entryDateBS: journalDateBS,
          debit: line.debit,
          credit: line.credit,
        })
      );
    }
  }

  return { id: journalId, journalNo, periodId: period.id, fiscalYearId: period.fiscalYearId };
}

/**
 * One leg of an automated posting.
 *
 * A leg states WHAT happens to an account, not which column to write:
 * `increase: true` puts money on the account's normal side, `increase: false`
 * takes it off. The engine reads `gl_accounts.normal_balance` to turn that into
 * a debit or a credit, so no document, posting role, account type or context
 * ever decides a side. Two legs that move the same amount in opposite
 * directions on the same account are simply both written; a document that ends
 * up unbalanced is refused.
 *
 * The manual journal screen/API is deliberately NOT built on this: a voucher an
 * accountant types is an explicit Dr/Cr instruction and stays that way.
 */
export interface JournalLeg {
  accountId: string;
  /** true = the account's normal side increases; false = it decreases. */
  increase: boolean;
  amount: number | string;
  memo?: string | null;
  costCenterId?: string | null;
  /** Control-account legs only; an ordinary account must leave these unset. */
  subledgerType?: string | null;
  partyId?: string | null;
  partyName?: string | null;
}

/**
 * Cent-exact totals of a built journal. Comparing integer cents (rather than
 * floats with a tolerance) is what makes a one-cent imbalance a refusal instead
 * of a rounding accident.
 */
export function journalLineTotals(lines: readonly JournalLineInput[]): {
  debitCents: number;
  creditCents: number;
  balanced: boolean;
} {
  const debitCents = lines.reduce((sum, line) => sum + Math.round(Number(line.debit) * 100), 0);
  const creditCents = lines.reduce((sum, line) => sum + Math.round(Number(line.credit) * 100), 0);
  return { debitCents, creditCents, balanced: debitCents === creditCents };
}

/** The account facts the engine needs; a superset of `ACCOUNT_COLUMNS`. */
export interface JournalLegAccount {
  id?: string;
  code?: string | null;
  accountNormalBalance?: string | null;
}

/**
 * Pure leg → line translation. No I/O, so the four `normal_balance × increase`
 * combinations are directly testable and every posting service shares exactly
 * one direction rule.
 *
 * Amounts are handled in cents: a leg is rounded once and compared exactly, so
 * 0.1 + 0.2 never looks balanced while being a cent apart.
 */
export function buildJournalLines(
  legs: readonly JournalLeg[],
  accounts: ReadonlyMap<string, JournalLegAccount>
): JournalLineInput[] {
  if (!Array.isArray(legs) || legs.length < 2) {
    throw new ApiError(400, 'A journal needs at least two legs.');
  }
  return legs.map((leg, index) => {
    const legNo = index + 1;
    const accountId = String(leg?.accountId ?? '').trim();
    if (!accountId) throw new ApiError(400, `Leg ${legNo} needs an account.`);
    const account = accounts.get(accountId);
    if (!account) throw new ApiError(400, `Leg ${legNo}: account not found.`);
    const side = String(account.accountNormalBalance ?? '').trim().toUpperCase();
    if (side !== 'D' && side !== 'C') {
      throw new ApiError(
        400,
        `Leg ${legNo}: account ${account.code || accountId} has no normal balance (D or C). Set it in Accounting → Chart & Defaults before posting.`
      );
    }
    const cents = Math.round(Number(leg?.amount) * 100);
    if (!Number.isFinite(cents) || cents <= 0) {
      throw new ApiError(
        400,
        `Leg ${legNo}: amount must be a positive number, got ${String(leg?.amount)}.`
      );
    }
    if (cents > 9_999_999_999_999) {
      throw new ApiError(400, `Leg ${legNo}: amount exceeds the ledger limit.`);
    }
    const value = cents / 100;
    const debitNormal = side === 'D';
    const debit = debitNormal === Boolean(leg.increase) ? value : 0;
    const credit = debitNormal === Boolean(leg.increase) ? 0 : value;
    return {
      accountId,
      debit,
      credit,
      memo: text(leg?.memo, 300) || null,
      costCenterId: text(leg?.costCenterId, 50) || null,
      ...(leg?.subledgerType ? { subledgerType: text(leg.subledgerType, 30) } : {}),
      ...(leg?.partyId !== undefined ? { partyId: leg.partyId } : {}),
      ...(leg?.partyName !== undefined ? { partyName: leg.partyName } : {}),
    };
  });
}

/**
 * Post one automated journal expressed as legs.
 *
 * The accounts are read once so the engine knows each permanent side, then the
 * lines go through `postJournal` unchanged: period, branch, control/subledger,
 * idempotency and immutability rules stay in exactly one place.
 *
 * The balance check before `postJournal` is cent-exact and runs first, so an
 * unbalanced document is refused with a message naming the two totals instead
 * of a generic "journal is not balanced".
 */
export interface PostJournalLegsInput extends Omit<PostJournalInput, 'lines'> {
  legs?: readonly JournalLeg[];
}

export async function postJournalLegs(
  client: AccountingClient,
  input: PostJournalLegsInput
): Promise<{ id: string; journalNo: string; periodId: string; fiscalYearId: string }> {
  const legs = Array.isArray(input.legs) ? input.legs : [];
  if (legs.length < 2) throw new ApiError(400, 'A journal needs at least two legs.');
  if (legs.length > MAX_JOURNAL_LINES) {
    throw new ApiError(400, `A journal can hold at most ${MAX_JOURNAL_LINES} lines.`);
  }
  const accountIds = [
    ...new Set(legs.map((leg) => text(leg?.accountId, 50)).filter((id) => Boolean(id))),
  ];
  if (accountIds.length === 0) throw new ApiError(400, 'Every journal leg needs an account.');
  const rows = (await client.query(ACCOUNTS_BY_IDS_SQL, [accountIds])).rows as JournalLegAccount[];
  const accountsById = new Map<string, JournalLegAccount>(
    rows.map((row) => [String(row.id), row])
  );
  const lines = buildJournalLines(legs, accountsById);

  const { debitCents, creditCents, balanced } = journalLineTotals(lines);
  if (!balanced) {
    throw new ApiError(
      400,
      `Journal legs are not balanced: debits ${(debitCents / 100).toFixed(2)} ≠ credits ${(creditCents / 100).toFixed(2)}.`
    );
  }

  const { legs: _legs, ...header } = input;
  return postJournal(client, { ...header, lines });
}

/**
 * Source types the manual voucher screens own. Operational documents (invoices,
 * payments, payroll, depreciation, closing entries) reverse through their own
 * controllers because they must also restore the document's status.
 */
export const MANUAL_JOURNAL_SOURCES: ReadonlySet<string> = new Set([
  'MANUAL',
  'CASH_RECEIPT',
  'CASH_PAYMENT',
  'CASH_BANK',
]);

export interface ReverseJournalInput {
  journalDateAD?: unknown;
  reason?: unknown;
  actor?: string | null;
}

/**
 * Post a contra voucher for a posted manual/cash voucher. The original stays
 * POSTED and auditable; the contra carries the opposite lines (including each
 * control line's subledger party and cost centre), so the general ledger and
 * every subledger net to zero. Reversal is refused for operational documents,
 * for a contra itself, twice for the same original, and for a closed period.
 */
export async function reverseJournal(
  client: AccountingClient,
  journalId: string,
  input: ReverseJournalInput
): Promise<{ id: string; journalNo: string; periodId: string; fiscalYearId: string }> {
  const id = text(journalId, 50);
  if (!id) throw new ApiError(400, 'A journal id is required.');
  const original = (await client.query(JOURNAL_LOCK_BY_ID_SQL, [id])).rows[0];
  if (!original) throw new ApiError(404, 'Journal not found.');

  const sourceType = String(original.sourceType || '').toUpperCase();
  if (!MANUAL_JOURNAL_SOURCES.has(sourceType)) {
    throw new ApiError(
      409,
      `Journal ${original.journalNo} was posted by ${sourceType || 'another document'}. Reverse it from the document that created it.`
    );
  }
  if (original.reversalOfId) {
    throw new ApiError(409, `Journal ${original.journalNo} is itself a reversal and cannot be reversed.`);
  }
  if (String(original.status) !== 'POSTED') {
    throw new ApiError(409, `Journal ${original.journalNo} is ${original.status} and cannot be reversed.`);
  }
  const existing = (await client.query(JOURNAL_REVERSAL_EXISTS_SQL, [id])).rows[0];
  if (existing) {
    throw new ApiError(409, `Journal ${original.journalNo} was already reversed by ${existing.journalNo}.`);
  }

  const reason = text(input.reason, 500);
  if (!reason) throw new ApiError(400, 'A reversal reason is required.');
  const journalDateAD = requireDate(input.journalDateAD);

  const [lineRows, subledgerRows] = await Promise.all([
    client.query(JOURNAL_LINES_SQL, [id]),
    client.query(JOURNAL_SUBLEDGER_SQL, [id]),
  ]);
  if (lineRows.rows.length === 0) {
    throw new ApiError(409, `Journal ${original.journalNo} has no lines to reverse.`);
  }
  const subledgerByLine = new Map<string, any>(
    subledgerRows.rows.map((entry) => [entry.journalLineId, entry])
  );
  const lines = lineRows.rows.map((line) => {
    const subledger = subledgerByLine.get(line.id);
    return {
      accountId: line.accountId,
      costCenterId: line.costCenterId,
      // The contra is the mirror image: what was debited is now credited.
      debit: Number(line.credit),
      credit: Number(line.debit),
      memo: `Reversal of ${original.journalNo}`.slice(0, 300),
      ...(subledger
        ? {
            subledgerType: subledger.subledgerType,
            partyId: subledger.partyId,
            partyName: subledger.partyName,
          }
        : {}),
    };
  });

  // A unique reversal source id keeps the search hint and marks provenance;
  // `reversal_of_id` remains the authoritative link.
  const originalSourceId = text(original.sourceId, 90);
  return postJournal(client, {
    journalDateAD,
    branchId: original.branchId,
    sourceType: `${sourceType}_REVERSAL`,
    sourceId: originalSourceId ? `${originalSourceId}:REV` : null,
    voucherType: original.voucherType,
    voucherClass: original.voucherClass,
    referenceNo: original.referenceNo,
    referenceDateAD: original.referenceDateAD,
    chequeNo: original.chequeNo,
    chequeDateAD: original.chequeDateAD,
    currency: original.currency,
    exchangeRate: Number(original.exchangeRate),
    memo: `Reversal of ${original.journalNo}: ${reason}`.slice(0, 1000),
    reversalOfId: id,
    isDemo: Boolean(original.isDemo),
    lines,
    actor: input.actor,
  });
}

/** Header + lines + subledger rows for one posted journal. */
export async function readJournal(client: AccountingClient, journalId: string) {
  const header = (await client.query(JOURNAL_BY_ID_SQL, [journalId])).rows[0];
  if (!header) return null;
  const [lines, subledger] = await Promise.all([
    client.query(JOURNAL_LINES_SQL, [journalId]),
    client.query(JOURNAL_SUBLEDGER_SQL, [journalId]),
  ]);
  return {
    ...header,
    exchangeRate: Number(header.exchangeRate),
    totalDebit: Number(header.totalDebit),
    totalCredit: Number(header.totalCredit),
    lines: lines.rows.map((line) => ({ ...line, debit: Number(line.debit), credit: Number(line.credit) })),
    subledgerEntries: subledger.rows.map((entry) => ({
      ...entry,
      debit: Number(entry.debit),
      credit: Number(entry.credit),
    })),
  };
}

/**
 * Compare a control account's GL balance with its subledger and explain any
 * difference by party. A non-control account is refused: it has no subledger,
 * so "reconciled" there would be meaningless.
 */
export async function reconcileControlAccount(
  client: AccountingClient,
  accountId: string,
  branchId?: string
) {
  const account = (await client.query(ACCOUNT_BY_ID_SQL, [accountId])).rows[0];
  if (!account) throw new ApiError(404, 'Account not found.');
  if (!account.isControl) {
    throw new ApiError(400, `Account ${account.code} is not a control account and has no subledger.`);
  }
  const [gl, subledger, parties] = await Promise.all([
    client.query(GL_CONTROL_BALANCE_SQL, [accountId, branchId || null]),
    client.query(SUBLEDGER_BALANCE_SQL, [accountId, branchId || null]),
    client.query(SUBLEDGER_PARTY_BALANCE_SQL, [accountId, branchId || null]),
  ]);
  const glBalance = roundMoney(Number(gl.rows[0]?.balance) || 0);
  const subledgerBalance = roundMoney(Number(subledger.rows[0]?.balance) || 0);
  const difference = roundMoney(glBalance - subledgerBalance);
  return {
    accountId,
    accountCode: account.code,
    accountName: account.name,
    subledgerType: account.subledgerType,
    branchId: branchId || 'ALL',
    glBalance,
    subledgerBalance,
    difference,
    status: Math.abs(difference) < 0.005 ? 'RECONCILED' : 'DIFFERENCE',
    lineCount: Number(gl.rows[0]?.lineCount) || 0,
    entryCount: Number(subledger.rows[0]?.entryCount) || 0,
    parties: parties.rows.map((row) => ({ ...row, balance: Number(row.balance) })),
  };
}

/** `pg` unique violations are 23505; the routes translate them consistently. */
export function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23505');
}

/** A chart delete that loses a race to a posting or a new account. */
export function isForeignKeyViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23503');
}
