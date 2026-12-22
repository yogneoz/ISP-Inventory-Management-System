/**
 * Cheque register API.
 *
 * The read returns two kinds of row: a voucher cheque derived from a posted
 * journal, and an instrument the office recorded (cheque_instruments) — by hand,
 * or captured from the credit sale / credit purchase it arrived with.
 *
 * An instrument is not a posting. Its details are corrected in place, its
 * clearance date is recorded when the bank advice arrives, and the operator
 * posts the cleared cheque to settle the invoice and the ledger. When the
 * settlement turned out to be cash, it is cancelled instead of cleared.
 */
import { fetchJson } from './http';
import type { ReportingWindowPayload } from '../../../../shared/bsReporting';

export type ChequeStatus = 'CLEARED' | 'UNCLEARED' | 'PENDING' | 'CANCELLED';
export type ChequeDirection = 'RECEIVED' | 'ISSUED' | 'VOUCHER';
export type ChequeSource = 'VOUCHER' | 'MANUAL';
export type ChequeInstrumentStatus = 'UNCLEARED' | 'CLEARED';
export type ChequeSourceDocType = 'SALES_INVOICE' | 'PURCHASE_INVOICE';

export interface ChequeRow {
  /** Journal id for a voucher cheque, instrument id for a manual one. */
  journalId: string;
  source: ChequeSource;
  instrumentId: string | null;
  journalNo: string;
  voucherType: string;
  direction: ChequeDirection;
  chequeNo: string;
  chequeDateAD: string;
  chequeDateBS: string | null;
  journalDateAD: string;
  party: string | null;
  partyId: string | null;
  bankName: string | null;
  branchId: string;
  branchName: string | null;
  amount: number;
  memo: string | null;
  status: ChequeStatus;
  ageDays: number;
  clearedOn: string | null;
  cancelledOn: string | null;
  cancelReason: string | null;
  sourceDocType: ChequeSourceDocType | null;
  sourceDocId: string | null;
  sourceDocNo: string | null;
  postedJournalId: string | null;
  postedJournalNo: string | null;
  postedJournalDateAD: string | null;
  settlementAccountId: string | null;
}

export interface ChequeRegisterResponse {
  /** The reporting window the read resolved from, in both calendars. */
  window?: ReportingWindowPayload;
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
    cancelled: number;
    unclearedAmount: number;
  };
  generatedAt: string;
}

export interface ChequeQuery {
  from?: string;
  to?: string;
  /** The canonical BS preset; it replaces `from`/`to`, never joins them. */
  calendar?: 'AD' | 'BS';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
  branchId?: string;
  status?: ChequeStatus;
}

export interface ChequeInstrumentInput {
  branchId?: string;
  chequeNo: string;
  chequeDateAD: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  partyId?: string;
  bankName?: string;
  amount: number;
  memo?: string;
}

/** A correction is a partial write: only the fields the operator changed. */
export type ChequeInstrumentPatch = Partial<
  Pick<
    ChequeInstrumentInput,
    'chequeNo' | 'chequeDateAD' | 'direction' | 'party' | 'partyId' | 'bankName' | 'amount' | 'memo'
  >
> & {
  status?: ChequeInstrumentStatus;
  /** Kept beside a CLEARED status; sent as an empty string to clear it. */
  clearedOn?: string;
};

export interface ChequeInstrument {
  id: string;
  branchId: string;
  chequeNo: string;
  chequeDateAD: string;
  chequeDateBS: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  bankName: string | null;
  amount: number;
  status: 'UNCLEARED' | 'CLEARED' | 'CANCELLED';
  clearedOn: string | null;
  memo: string | null;
  sourceDocType: ChequeSourceDocType | null;
  sourceDocId: string | null;
  sourceDocNo: string | null;
  postedJournalId: string | null;
}

export interface ChequePostingResult {
  id: string;
  postedJournalId: string;
  postedJournalNo: string;
  postingDateAD: string;
  settlementAccountId: string;
  settledInvoice: { id: string; amountPaid: number; paymentStatus: string } | null;
}

export async function getCheques(query: ChequeQuery): Promise<ChequeRegisterResponse> {
  const params = new URLSearchParams();
  if (query.branchId && query.branchId !== 'ALL') params.set('branchId', query.branchId);
  if (query.calendar) params.set('calendar', query.calendar);
  if (query.bsMonth) params.set('bsMonth', query.bsMonth);
  if (query.bsQuarter) params.set('bsQuarter', query.bsQuarter);
  if (query.bsFiscalYear) params.set('bsFiscalYear', query.bsFiscalYear);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.status) params.set('status', query.status);
  return fetchJson<ChequeRegisterResponse>(`/api/accounting/cheques?${params.toString()}`);
}

/** Record a cheque that has no voucher (and so no invoice) behind it. */
export async function createCheque(input: ChequeInstrumentInput): Promise<ChequeInstrument> {
  return fetchJson<ChequeInstrument>('/api/accounting/cheques', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Correct a recorded cheque in place, or record the bank advice. */
export async function updateCheque(
  id: string,
  patch: ChequeInstrumentPatch
): Promise<ChequeInstrument> {
  return fetchJson<ChequeInstrument>(`/api/accounting/cheques/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

/** Post the cleared cheque: settle the credit invoice and the party ledger. */
export async function postCheque(
  id: string,
  input: { postingDateAD: string; settlementAccountId?: string }
): Promise<ChequePostingResult> {
  return fetchJson<ChequePostingResult>(`/api/accounting/cheques/${encodeURIComponent(id)}/post`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Cancel the cheque: the settlement was cash, so the invoice stays unpaid. */
export async function cancelCheque(
  id: string,
  reason: string
): Promise<{ id: string; status: 'CANCELLED'; cancelReason: string; cancelledOn: string }> {
  return fetchJson(`/api/accounting/cheques/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

/** Delete a cheque that was entered by mistake (never one that is posted). */
export async function deleteCheque(id: string): Promise<{ id: string; deleted: boolean }> {
  return fetchJson(`/api/accounting/cheques/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Record the bank advice for a manual cheque, or undo it. */
export async function setChequeStatus(
  id: string,
  status: ChequeInstrumentStatus,
  clearedOn?: string
): Promise<{ id: string; status: ChequeInstrumentStatus }> {
  return fetchJson(`/api/accounting/cheques/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(clearedOn ? { status, clearedOn } : { status }),
  });
}
