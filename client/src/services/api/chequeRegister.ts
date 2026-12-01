/**
 * Cheque register read API.
 */
import { fetchJson } from './http';

export type ChequeStatus = 'CLEARED' | 'UNCLEARED' | 'PENDING';
export type ChequeDirection = 'RECEIVED' | 'ISSUED' | 'VOUCHER';

export interface ChequeRow {
  journalId: string;
  journalNo: string;
  voucherType: string;
  direction: ChequeDirection;
  chequeNo: string;
  chequeDateAD: string;
  chequeDateBS: string | null;
  journalDateAD: string;
  party: string | null;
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

export async function getCheques(query: ChequeQuery): Promise<ChequeRegisterResponse> {
  const params = new URLSearchParams({ from: query.from, to: query.to });
  if (query.branchId && query.branchId !== 'ALL') params.set('branchId', query.branchId);
  if (query.status) params.set('status', query.status);
  return fetchJson<ChequeRegisterResponse>(`/api/accounting/cheques?${params.toString()}`);
}
