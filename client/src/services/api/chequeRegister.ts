/**
 * Cheque register API.
 *
 * The read returns two kinds of row: a voucher cheque derived from a posted
 * journal, and a manual instrument the office recorded by hand. A manual
 * instrument can be corrected or deleted (it is not a posted document), and
 * marked cleared or uncleared; a voucher cheque is corrected and cleared
 * through the voucher and bank reconciliation.
 */
import { fetchJson } from './http';

export type ChequeStatus = 'CLEARED' | 'UNCLEARED' | 'PENDING';
export type ChequeDirection = 'RECEIVED' | 'ISSUED' | 'VOUCHER';
export type ChequeSource = 'VOUCHER' | 'MANUAL';
export type ChequeInstrumentStatus = 'UNCLEARED' | 'CLEARED';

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
  bankName: string | null;
  branchId: string;
  branchName: string | null;
  amount: number;
  memo: string | null;
  status: ChequeStatus;
  ageDays: number;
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
    unclearedAmount: number;
  };
  generatedAt: string;
}

export interface ChequeQuery {
  from: string;
  to: string;
  branchId?: string;
  status?: ChequeStatus;
}

export interface ChequeInstrumentInput {
  branchId?: string;
  chequeNo: string;
  chequeDateAD: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  bankName?: string;
  amount: number;
  memo?: string;
}

/** A correction is a partial write: only the fields the operator changed. */
export type ChequeInstrumentPatch = Partial<
  Pick<ChequeInstrumentInput, 'chequeNo' | 'chequeDateAD' | 'direction' | 'party' | 'bankName' | 'amount' | 'memo'>
> & { status?: ChequeInstrumentStatus };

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
  status: ChequeInstrumentStatus;
  memo: string | null;
}

export async function getCheques(query: ChequeQuery): Promise<ChequeRegisterResponse> {
  const params = new URLSearchParams({ from: query.from, to: query.to });
  if (query.branchId && query.branchId !== 'ALL') params.set('branchId', query.branchId);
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

/** Correct a hand-recorded cheque in place. */
export async function updateCheque(
  id: string,
  patch: ChequeInstrumentPatch
): Promise<ChequeInstrument> {
  return fetchJson<ChequeInstrument>(`/api/accounting/cheques/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

/** Delete a hand-recorded cheque that was entered by mistake. */
export async function deleteCheque(id: string): Promise<{ id: string; deleted: boolean }> {
  return fetchJson(`/api/accounting/cheques/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Record the bank advice for a manual cheque, or undo it. */
export async function setChequeStatus(
  id: string,
  status: ChequeInstrumentStatus
): Promise<{ id: string; status: ChequeInstrumentStatus }> {
  return fetchJson(`/api/accounting/cheques/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}
