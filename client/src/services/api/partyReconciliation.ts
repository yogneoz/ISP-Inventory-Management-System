/**
 * Party reconciliation API — snapshot sessions, line matches and locking.
 */
import type { ReportingWindowPayload } from '../../../../shared/bsReporting';
import { fetchJson } from './http';

export type PartyReconciliationType = 'CUSTOMER' | 'SUPPLIER';

export interface PartyReconciliationSession {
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

export interface PartyReconciliationLine {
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

export interface PartyReconciliationDetail {
  session: PartyReconciliationSession;
  lines: PartyReconciliationLine[];
  totals: {
    debit: number;
    credit: number;
    ledgerBalance: number;
    statementBalance: number | null;
    difference: number | null;
    lineCount: number;
    matchedCount: number;
  };
}

export interface PartyReconciliationCreate {
  partyType: PartyReconciliationType;
  partyId: string;
  partyName?: string;
  /** Plain AD window. A BS preset sends its canonical selector instead. */
  from?: string;
  to?: string;
  calendar?: 'AD' | 'BS';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
  statementClosingBalance?: number | null;
  notes?: string;
  branchId?: string;
}

/** A started session: the detail plus the period the server resolved and read. */
export type PartyReconciliationCreated = PartyReconciliationDetail & {
  window: ReportingWindowPayload;
};

export async function listPartyReconciliations(params: {
  branchId?: string;
  partyType?: PartyReconciliationType;
  partyId?: string;
} = {}): Promise<PartyReconciliationSession[]> {
  const query = new URLSearchParams();
  if (params.branchId && params.branchId !== 'ALL') query.set('branchId', params.branchId);
  if (params.partyType) query.set('partyType', params.partyType);
  if (params.partyId) query.set('partyId', params.partyId);
  const encoded = query.toString();
  const body = await fetchJson<{ rows: PartyReconciliationSession[] }>(
    `/api/accounting/party-reconciliation${encoded ? `?${encoded}` : ''}`
  );
  return body.rows;
}

export async function getPartyReconciliation(id: string): Promise<PartyReconciliationDetail> {
  return fetchJson(`/api/accounting/party-reconciliation/${encodeURIComponent(id)}`);
}

export async function createPartyReconciliation(
  input: PartyReconciliationCreate
): Promise<PartyReconciliationCreated> {
  return fetchJson('/api/accounting/party-reconciliation', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function setPartyReconciliationLine(
  sessionId: string,
  lineId: string,
  matched: boolean,
  note?: string
): Promise<PartyReconciliationDetail> {
  return fetchJson(
    `/api/accounting/party-reconciliation/${encodeURIComponent(sessionId)}/lines/${encodeURIComponent(lineId)}`,
    { method: 'PATCH', body: JSON.stringify({ matched, ...(note ? { note } : {}) }) }
  );
}

export async function lockPartyReconciliation(sessionId: string): Promise<PartyReconciliationDetail> {
  return fetchJson(
    `/api/accounting/party-reconciliation/${encodeURIComponent(sessionId)}/lock`,
    { method: 'POST' }
  );
}
