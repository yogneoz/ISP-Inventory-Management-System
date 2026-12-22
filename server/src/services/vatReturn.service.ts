/**
 * The monthly VAT return.
 *
 * Governing rule: **the documents are the figures, the ledger is the check.**
 * A return has to report tax-invoice numbers and counter-party PANs, which only
 * the documents carry, so output/input VAT are summed from POSTED invoices and
 * credit notes dated inside the period. The same period's net movement on
 * `TAX_OUTPUT` (5210) and `TAX_INPUT` (2210) is read separately and returned as
 * a difference: zero means the ledger agrees, non-zero is reported rather than
 * netted away.
 *
 * A period is one `gl_periods` row (a calendar month keyed `YYYY-MM`), which is
 * what the posting path already buckets by. Filing needs that row CLOSED, so
 * the numbers cannot move after they are filed; unfiling deletes the snapshot
 * and leaves the period closed.
 *
 * Credit is carried, never refunded here: input above output becomes
 * `creditCarriedForward`, which the next month's return picks up as
 * `creditBroughtForward`.
 */
import { ApiError } from '../errors/ApiError';
import { businessDateAD } from '../../../shared/businessDate';
import { roundMoney } from '../utils/money';
import {
  VAT_CARRY_FORWARD_SQL,
  VAT_GL_MOVEMENT_SQL,
  VAT_PERIOD_ROW_SQL,
  VAT_PURCHASE_INVOICE_ROWS_SQL,
  VAT_PURCHASE_RETURN_ROWS_SQL,
  VAT_RETURN_DELETE_SQL,
  VAT_RETURN_INSERT_SQL,
  VAT_RETURN_ROW_SQL,
  VAT_SALES_INVOICE_ROWS_SQL,
  VAT_SALES_RETURN_ROWS_SQL,
} from '../models/vatReturn.repo';
import { periodBounds, type AccountingClient } from './accounting.service';

export type VatDocumentKind =
  | 'SALES_INVOICE'
  | 'SALES_RETURN'
  | 'PURCHASE_INVOICE'
  | 'PURCHASE_RETURN';

/**
 * How a document's lines were taxed.
 *
 * Two buckets, because two is what a document can prove: `computeBillTotals`
 * (`server/src/utils/money.ts:64`) treats every line with `taxRate = 0` as
 * non-taxable, so a zero-rated (0% but taxable) line is recorded in
 * `non_taxable_amount` exactly like an exempt one. A separate zero-rated
 * column therefore cannot be filled from the current data; it stays in the
 * table and on the return form at zero until the line gains a zero-rated flag.
 */
export type VatRateBucket = 'STANDARD' | 'NON_TAXABLE';

export interface VatReturnDocumentRow {
  kind: VatDocumentKind;
  docNumber: string;
  docDateAD: string;
  docDateBS: string | null;
  partyName: string;
  partyPan: string;
  rateBucket: VatRateBucket;
  taxable: number;
  vat: number;
  nonTaxable: number;
  total: number;
  branchId: string;
  /** +1 for the document, -1 for the credit note that reverses one. */
  sign: 1 | -1;
}

export interface VatReturnTotals {
  outputVat: number;
  inputVat: number;
  creditBroughtForward: number;
  netPayable: number;
  creditCarriedForward: number;
  taxableSales: number;
  zeroRatedSales: number;
  exemptSales: number;
  taxablePurchases: number;
  zeroRatedPurchases: number;
  exemptPurchases: number;
}

export interface VatReturnReconciliation {
  documentOutput: number;
  glOutput: number;
  outputDifference: number;
  documentInput: number;
  glInput: number;
  inputDifference: number;
  glAccounts: { output: string | null; input: string | null };
  tiedOut: boolean;
}

export interface VatReturnBranchRow {
  branchId: string;
  outputVat: number;
  inputVat: number;
  netPayable: number;
  taxableSales: number;
  taxablePurchases: number;
}

export interface VatReturnFiledSnapshot {
  returnNumber: string;
  status: string;
  filedAt: string | null;
  filedOnAD: string | null;
  filedBy: string | null;
  acknowledgementNo: string | null;
  note: string | null;
  outputVat: number;
  inputVat: number;
  netPayable: number;
  creditCarriedForward: number;
  glOutputVat: number;
  glInputVat: number;
}

export interface VatReturnPayload {
  /**
   * The filing unit inside the resolved window: the calendar month the return
   * can be filed for. `key` is null when the window spans more than one
   * accounting month, and then `filing.allowed` is false with the reason.
   */
  period: {
    key: string | null;
    startDateAD: string;
    endDateAD: string;
    periodId: string | null;
    fiscalYearId: string | null;
    status: 'OPEN' | 'CLOSED';
    /** True when the window IS one calendar month. */
    singleMonth: boolean;
  };
  /** COMPANY for the whole registration; BRANCH for a filtered working view. */
  scope: 'COMPANY' | 'BRANCH';
  branchId: string | null;
  totals: VatReturnTotals;
  reconciliation: VatReturnReconciliation;
  branches: VatReturnBranchRow[];
  annex: { rows: VatReturnDocumentRow[]; missingPan: number };
  filed: VatReturnFiledSnapshot | null;
  filing: { allowed: boolean; reason: string | null };
}

interface RawDocRow {
  kind: VatDocumentKind;
  docNumber: string;
  docDateAD: string;
  docDateBS: string | null;
  partyName: string;
  partyPan: string;
  taxable: number;
  vat: number;
  nonTaxable: number;
  total: number;
  branchId: string;
}

function money(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? roundMoney(n) : 0;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * A document's bucket comes from its own totals: VAT was charged, or it was
 * not. Everything without VAT is `non-taxable` — the amount sits in
 * `non_taxable_amount`, and a zero-rated line is indistinguishable from an
 * exempt one in this schema.
 */
function bucketOf(row: RawDocRow): VatRateBucket {
  return money(row.vat) > 0 ? 'STANDARD' : 'NON_TAXABLE';
}

function signOf(kind: VatDocumentKind): 1 | -1 {
  return kind === 'SALES_RETURN' || kind === 'PURCHASE_RETURN' ? -1 : 1;
}

function isSalesSide(kind: VatDocumentKind): boolean {
  return kind === 'SALES_INVOICE' || kind === 'SALES_RETURN';
}

/** `YYYY-MM` for the month before the given key. */
export function previousPeriodKey(periodKey: string): string {
  const [year, month] = periodKey.split('-').map(Number);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return periodKey;
  const index = year * 12 + (month - 1) - 1;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

async function loadDocuments(
  client: AccountingClient,
  startDateAD: string,
  endDateAD: string,
  branchId: string | null
): Promise<VatReturnDocumentRow[]> {
  const params = [startDateAD, endDateAD, branchId];
  const [sales, salesReturns, purchases, purchaseReturns] = await Promise.all([
    client.query(VAT_SALES_INVOICE_ROWS_SQL, params),
    client.query(VAT_SALES_RETURN_ROWS_SQL, params),
    client.query(VAT_PURCHASE_INVOICE_ROWS_SQL, params),
    client.query(VAT_PURCHASE_RETURN_ROWS_SQL, params),
  ]);
  const rows = [
    ...sales.rows,
    ...salesReturns.rows,
    ...purchases.rows,
    ...purchaseReturns.rows,
  ] as RawDocRow[];
  return rows
    .map((row) => ({
      kind: row.kind,
      docNumber: String(row.docNumber ?? ''),
      docDateAD: String(row.docDateAD ?? '').slice(0, 10),
      docDateBS: row.docDateBS ? String(row.docDateBS) : null,
      partyName: String(row.partyName ?? ''),
      partyPan: String(row.partyPan ?? ''),
      rateBucket: bucketOf(row),
      taxable: money(row.taxable),
      vat: money(row.vat),
      nonTaxable: money(row.nonTaxable),
      total: money(row.total),
      branchId: String(row.branchId ?? ''),
      sign: signOf(row.kind),
    }))
    .sort((a, b) => (a.docDateAD === b.docDateAD
      ? a.docNumber.localeCompare(b.docNumber)
      : a.docDateAD.localeCompare(b.docDateAD)));
}

/** Sum a document set onto the return's own convention, per side and bucket. */
function accumulate(rows: VatReturnDocumentRow[]) {
  const totals = {
    outputVat: 0,
    inputVat: 0,
    taxableSales: 0,
    zeroRatedSales: 0,
    exemptSales: 0,
    taxablePurchases: 0,
    zeroRatedPurchases: 0,
    exemptPurchases: 0,
  };
  for (const row of rows) {
    const signedTaxable = row.taxable * row.sign;
    const signedVat = row.vat * row.sign;
    const signedNonTaxable = row.nonTaxable * row.sign;
    if (isSalesSide(row.kind)) {
      totals.outputVat += signedVat;
      if (row.rateBucket === 'STANDARD') totals.taxableSales += signedTaxable;
      // A non-taxable document can hold its value in either column (a 0%-rated
      // line lands in `non_taxable_amount`, an exempt line likewise), so both
      // are reported under the one heading that is true.
      else totals.exemptSales += signedTaxable + signedNonTaxable;
    } else {
      totals.inputVat += signedVat;
      if (row.rateBucket === 'STANDARD') totals.taxablePurchases += signedTaxable;
      else totals.exemptPurchases += signedTaxable + signedNonTaxable;
    }
  }
  return {
    outputVat: roundMoney(totals.outputVat),
    inputVat: roundMoney(totals.inputVat),
    taxableSales: roundMoney(totals.taxableSales),
    zeroRatedSales: roundMoney(totals.zeroRatedSales),
    exemptSales: roundMoney(totals.exemptSales),
    taxablePurchases: roundMoney(totals.taxablePurchases),
    zeroRatedPurchases: roundMoney(totals.zeroRatedPurchases),
    exemptPurchases: roundMoney(totals.exemptPurchases),
  };
}

function branchBreakdown(rows: VatReturnDocumentRow[]): VatReturnBranchRow[] {
  const byBranch = new Map<string, VatReturnBranchRow>();
  for (const row of rows) {
    const entry = byBranch.get(row.branchId) || {
      branchId: row.branchId,
      outputVat: 0,
      inputVat: 0,
      netPayable: 0,
      taxableSales: 0,
      taxablePurchases: 0,
    };
    if (isSalesSide(row.kind)) {
      entry.outputVat += row.vat * row.sign;
      if (row.rateBucket === 'STANDARD') entry.taxableSales += row.taxable * row.sign;
    } else {
      entry.inputVat += row.vat * row.sign;
      if (row.rateBucket === 'STANDARD') entry.taxablePurchases += row.taxable * row.sign;
    }
    byBranch.set(row.branchId, entry);
  }
  return [...byBranch.values()]
    .map((entry) => ({
      branchId: entry.branchId,
      outputVat: roundMoney(entry.outputVat),
      inputVat: roundMoney(entry.inputVat),
      netPayable: roundMoney(Math.max(0, entry.outputVat - entry.inputVat)),
      taxableSales: roundMoney(entry.taxableSales),
      taxablePurchases: roundMoney(entry.taxablePurchases),
    }))
    .sort((a, b) => a.branchId.localeCompare(b.branchId));
}

/**
 * The ONE period a return reads.
 *
 * A window is the shared, already-resolved AD range (docs/dual-date-reporting
 * plan §8): the caller resolves a BS month/quarter/fiscal year or an AD range
 * through `resolveStatementWindow` before this service runs, so every document
 * query and the ledger tie-out filter the SAME two days. A bare `periodKey` is
 * the legacy filing month; it is its own one-month window.
 *
 * Filing stays on `gl_periods` (§8): a filed return is one accounting month. A
 * window that is one calendar month is that month; a wider window (a BS month
 * can cover two accounting months) reports but does not file — the payload says
 * so instead of guessing which month the operator meant.
 */
export interface BuildVatReturnOptions {
  /** The filing month, `YYYY-MM`. Ignored when `window` is given. */
  periodKey?: string;
  /** The resolved AD bounds this read reports over. */
  window?: { fromAD: string; toAD: string };
  /** A branch filter is a working view; the filed return is company-wide. */
  branchId?: string | null;
}

/**
 * The filing month a window names, or null when the window is not exactly one
 * calendar month (`1st .. last day`). Pure: no clock, no dimension table.
 */
export function filingMonthOfWindow(fromAD: string, toAD: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromAD) || !/^\d{4}-\d{2}-\d{2}$/.test(toAD)) return null;
  const first = new Date(`${fromAD}T00:00:00Z`);
  const last = new Date(`${toAD}T00:00:00Z`);
  if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime())) return null;
  const sameMonth =
    first.getUTCFullYear() === last.getUTCFullYear() &&
    first.getUTCMonth() === last.getUTCMonth();
  const lastDayOfMonth = new Date(
    Date.UTC(last.getUTCFullYear(), last.getUTCMonth() + 1, 0)
  ).getUTCDate();
  if (!sameMonth || first.getUTCDate() !== 1 || last.getUTCDate() !== lastDayOfMonth) return null;
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * The return for one month. A FILED month returns its stored snapshot; every
 * other month is computed on every read, so a draft can never go stale.
 */
export async function buildVatReturn(
  client: AccountingClient,
  options: BuildVatReturnOptions
): Promise<VatReturnPayload> {
  // A caller that names a window reads exactly those days. A caller that names
  // only a filing month reads that month — the same one-window rule.
  const bounds = options.window
    ? {
        startDateAD: options.window.fromAD,
        endDateAD: options.window.toAD,
        periodKey: filingMonthOfWindow(options.window.fromAD, options.window.toAD),
      }
    : (() => {
        const month = periodBounds(options.periodKey);
        return { startDateAD: month.startDateAD, endDateAD: month.endDateAD, periodKey: month.periodKey };
      })();
  const { startDateAD, endDateAD } = bounds;
  const periodKey = bounds.periodKey;
  const branchId = options.branchId ? text(options.branchId, 50) || null : null;

  // The filing month's own row, snapshot and carry only exist when the window
  // IS one accounting month; a wider report has no single period to file.
  const periodRow = periodKey
    ? (await client.query(VAT_PERIOD_ROW_SQL, [periodKey])).rows[0] || null
    : null;
  const filedRow = periodKey
    ? (await client.query(VAT_RETURN_ROW_SQL, [periodKey])).rows[0] || null
    : null;
  const carryRow = periodKey
    ? (await client.query(VAT_CARRY_FORWARD_SQL, [periodKey])).rows[0] || null
    : null;
  const rows = await loadDocuments(client, startDateAD, endDateAD, branchId);
  const documents = accumulate(rows);

  const glRows = (await client.query(VAT_GL_MOVEMENT_SQL, [startDateAD, endDateAD, branchId])).rows;
  let netCreditOutput = 0;
  let netCreditInput = 0;
  let outputCode: string | null = null;
  let inputCode: string | null = null;
  for (const row of glRows) {
    if (row.postingRole === 'TAX_OUTPUT') {
      netCreditOutput += Number(row.netCredit) || 0;
      outputCode = String(row.code ?? '') || outputCode;
    } else if (row.postingRole === 'TAX_INPUT') {
      netCreditInput += Number(row.netCredit) || 0;
      inputCode = String(row.code ?? '') || inputCode;
    }
  }
  // TAX_OUTPUT is credit-normal (output VAT collected); TAX_INPUT is
  // debit-normal (input VAT claimable), so its movement is the negated credit.
  const glOutput = roundMoney(netCreditOutput);
  const glInput = roundMoney(-netCreditInput);

  const creditBroughtForward = branchId ? 0 : money(carryRow?.credit);
  const available = roundMoney(documents.inputVat + creditBroughtForward);
  const netPayable = available >= documents.outputVat
    ? 0
    : roundMoney(documents.outputVat - available);
  const creditCarriedForward = available >= documents.outputVat
    ? roundMoney(available - documents.outputVat)
    : 0;

  const totals: VatReturnTotals = {
    ...documents,
    creditBroughtForward,
    netPayable,
    creditCarriedForward,
  };

  const reconciliation: VatReturnReconciliation = {
    documentOutput: documents.outputVat,
    glOutput,
    outputDifference: roundMoney(documents.outputVat - glOutput),
    documentInput: documents.inputVat,
    glInput,
    inputDifference: roundMoney(documents.inputVat - glInput),
    glAccounts: { output: outputCode, input: inputCode },
    tiedOut:
      roundMoney(documents.outputVat - glOutput) === 0 &&
      roundMoney(documents.inputVat - glInput) === 0,
  };

  // A FILED snapshot is what was filed. The annex still shows the documents as
  // they are now, so a later edit in a reopened period is visible as a
  // difference between `filed` and `totals` rather than hidden.
  const filed: VatReturnFiledSnapshot | null = filedRow
    ? {
        returnNumber: String(filedRow.returnNumber ?? ''),
        status: String(filedRow.status ?? ''),
        filedAt: filedRow.filedAt ? new Date(filedRow.filedAt).toISOString() : null,
        filedOnAD: filedRow.filedOnAD ? String(filedRow.filedOnAD).slice(0, 10) : null,
        filedBy: filedRow.filedBy ? String(filedRow.filedBy) : null,
        acknowledgementNo: filedRow.acknowledgementNo ? String(filedRow.acknowledgementNo) : null,
        note: filedRow.note ? String(filedRow.note) : null,
        outputVat: money(filedRow.outputVat),
        inputVat: money(filedRow.inputVat),
        netPayable: money(filedRow.netPayable),
        creditCarriedForward: money(filedRow.creditCarriedForward),
        glOutputVat: money(filedRow.glOutputVat),
        glInputVat: money(filedRow.glInputVat),
      }
    : null;

  const periodStatus: 'OPEN' | 'CLOSED' = periodRow?.status === 'CLOSED' ? 'CLOSED' : 'OPEN';
  let filingReason: string | null = null;
  if (!periodKey) {
    // §8 keeps filing on gl_periods: one filed return is one accounting month.
    filingReason =
      'A VAT return is filed for one accounting month. This window spans more than one — ' +
      'choose a single month (a BS month can cover two accounting months; file each).';
  } else if (filed && filed.status === 'FILED') filingReason = `Filed on ${filed.filedOnAD || 'an earlier date'}.`;
  else if (!periodRow) filingReason = `No accounting period exists for ${periodKey}. Open and close it first.`;
  else if (periodStatus !== 'CLOSED') filingReason = `Accounting period ${periodKey} is still open. Close it before filing.`;
  else if (branchId) filingReason = 'A branch-filtered view cannot be filed; the return is company-wide.';

  const missingPan = rows.filter(
    (row) => row.kind === 'PURCHASE_INVOICE' && row.partyPan === ''
  ).length;

  return {
    period: {
      key: periodKey,
      startDateAD,
      endDateAD,
      periodId: periodRow?.id ? String(periodRow.id) : null,
      fiscalYearId: periodRow?.fiscalYearId ? String(periodRow.fiscalYearId) : null,
      status: periodStatus,
      singleMonth: periodKey !== null,
    },
    scope: branchId ? 'BRANCH' : 'COMPANY',
    branchId,
    totals,
    reconciliation,
    branches: branchBreakdown(rows),
    annex: { rows, missingPan },
    filed,
    filing: { allowed: filingReason === null, reason: filingReason },
  };
}

export interface FileVatReturnInput {
  periodKey: string;
  actor: string | null;
  acknowledgementNo?: unknown;
  note?: unknown;
  /** Actual filing date (AD). Defaults to today's business date. */
  filedOnAD?: unknown;
  isDemo?: boolean;
}

function filingDateAD(value: unknown): string {
  if (value === undefined || value === null || value === '') return businessDateAD();
  const date = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, 'The VAT filing date must be a real date (YYYY-MM-DD).');
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, 'The VAT filing date must be a real date (YYYY-MM-DD).');
  }
  return date;
}

/**
 * File a month: freeze the figures, record who filed and when.
 *
 * Refusals are deliberate and specific — already filed (409), period open or
 * missing (409, naming the close action), purchase documents with no supplier
 * PAN and no explanatory note (400). The return number is the period key, so a
 * month cannot accumulate two returns under different numbers.
 */
export async function fileVatReturn(
  client: AccountingClient,
  input: FileVatReturnInput
): Promise<{ periodKey: string; returnNumber: string; payload: VatReturnPayload }> {
  const payload = await buildVatReturn(client, { periodKey: input.periodKey, branchId: null });
  // A filing always names one accounting month, so this is never null here; the
  // narrow tells the compiler what §8 guarantees (filing stays on gl_periods).
  const filingKey = payload.period.key;
  if (!filingKey) {
    throw new ApiError(400, 'A VAT return is filed for one accounting month.');
  }
  if (payload.filed && payload.filed.status === 'FILED') {
    throw new ApiError(
      409,
      `The VAT return for ${filingKey} was already filed${payload.filed.filedOnAD ? ` on ${payload.filed.filedOnAD}` : ''}. Unfile it before filing again.`
    );
  }
  if (!payload.period.periodId) {
    throw new ApiError(
      409,
      `No accounting period exists for ${filingKey}. Open and close the period before filing its VAT return.`
    );
  }
  if (payload.period.status !== 'CLOSED') {
    throw new ApiError(
      409,
      `Accounting period ${filingKey} is still open. Close the period before filing its VAT return.`
    );
  }
  const note = text(input.note, 500);
  if (payload.annex.missingPan > 0 && !note) {
    throw new ApiError(
      400,
      `${payload.annex.missingPan} purchase document(s) have no supplier PAN. Record the supplier PAN, or file with a note saying why it is missing.`
    );
  }

  const filedOnAD = filingDateAD(input.filedOnAD);
  const id = `vat-${filingKey.replace('-', '')}`;
  const returnNumber = `VAT-${filingKey}`;
  await client.query(VAT_RETURN_INSERT_SQL, [
    id,
    returnNumber,
    payload.period.fiscalYearId,
    payload.period.periodId,
    filingKey,
    payload.totals.outputVat,
    payload.totals.inputVat,
    payload.totals.creditBroughtForward,
    payload.totals.netPayable,
    payload.totals.creditCarriedForward,
    payload.totals.taxableSales,
    payload.totals.zeroRatedSales,
    payload.totals.exemptSales,
    payload.totals.taxablePurchases,
    payload.totals.zeroRatedPurchases,
    payload.totals.exemptPurchases,
    payload.reconciliation.glOutput,
    payload.reconciliation.glInput,
    filedOnAD,
    input.actor,
    text(input.acknowledgementNo, 100) || null,
    note || null,
    input.actor,
  ]);

  const filed = await buildVatReturn(client, { periodKey: filingKey, branchId: null });
  return { periodKey: filingKey, returnNumber, payload: filed };
}

export interface UnfileVatReturnInput {
  periodKey: string;
  reason: unknown;
}

/**
 * Remove a filing so the month can be corrected. The period stays CLOSED: the
 * point of unfiling is to refile the same closed month, not to reopen posting.
 */
export async function unfileVatReturn(
  client: AccountingClient,
  input: UnfileVatReturnInput
): Promise<{ periodKey: string; returnNumber: string }> {
  const { periodKey } = periodBounds(input.periodKey);
  const reason = text(input.reason, 500);
  if (!reason) {
    throw new ApiError(400, 'A reason is required to unfile a VAT return.');
  }
  const deleted = await client.query(VAT_RETURN_DELETE_SQL, [periodKey]);
  const row = deleted.rows[0];
  if (!row) {
    throw new ApiError(404, `No filed VAT return exists for ${periodKey}.`);
  }
  return { periodKey, returnNumber: String(row.returnNumber ?? '') };
}

/**
 * The unfiled-at audit detail, kept beside the service so the controller does
 * not have to invent its own wording.
 */
export function describeVatReturn(payload: VatReturnPayload): string {
  return [
    `VAT ${payload.period.key}`,
    `output ${payload.totals.outputVat.toFixed(2)}`,
    `input ${payload.totals.inputVat.toFixed(2)}`,
    `credit b/f ${payload.totals.creditBroughtForward.toFixed(2)}`,
    `payable ${payload.totals.netPayable.toFixed(2)}`,
    `credit c/f ${payload.totals.creditCarriedForward.toFixed(2)}`,
    payload.reconciliation.tiedOut
      ? 'ledger tied out'
      : `ledger difference output ${payload.reconciliation.outputDifference.toFixed(2)} input ${payload.reconciliation.inputDifference.toFixed(2)}`,
  ].join(', ');
}
