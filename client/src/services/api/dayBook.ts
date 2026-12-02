/**
 * Day Book read API.
 *
 * The register sends the period and branch it shows; the server returns one row
 * per document with the document's own total, and the ledger lines each document
 * posted. Nothing is summed here beyond the count strip, so the list cannot
 * disagree with the registers it links to.
 */
import { fetchJson } from './http';

export type DayBookKind =
  | 'SALES_INVOICE'
  | 'SALES_RETURN'
  | 'PURCHASE_INVOICE'
  | 'PURCHASE_RETURN'
  | 'JOURNAL';

/** One posted ledger line of a document: the account and its subledger party. */
export interface DayBookLine {
  lineNo: number;
  accountCode: string;
  accountName: string;
  subledgerType: string | null;
  subledgerName: string | null;
  debit: number;
  credit: number;
}

export interface DayBookRow {
  dateAD: string;
  dateBS: string | null;
  kind: DayBookKind;
  documentNo: string;
  party: string | null;
  branchId: string | null;
  branchName: string | null;
  amount: number;
  status: string;
  sourceId: string;
  /** Empty for a document that has not posted (a draft return). */
  lines: DayBookLine[];
}

export interface DayBookResponse {
  from: string;
  to: string;
  branchId: string | null;
  kind: DayBookKind | null;
  rows: DayBookRow[];
  totals: {
    documents: number;
    amount: number;
    byKind: Record<string, number>;
  };
  generatedAt: string;
}

export interface DayBookQuery {
  from: string;
  to: string;
  branchId?: string;
  kind?: DayBookKind;
}

export async function getDayBook(query: DayBookQuery): Promise<DayBookResponse> {
  const params = new URLSearchParams({ from: query.from, to: query.to });
  if (query.branchId && query.branchId !== 'ALL') params.set('branchId', query.branchId);
  if (query.kind) params.set('kind', query.kind);
  return fetchJson<DayBookResponse>(`/api/accounting/day-book?${params.toString()}`);
}
