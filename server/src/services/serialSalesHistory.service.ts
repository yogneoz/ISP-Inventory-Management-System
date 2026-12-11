/**
 * Sales-side serial history entries.
 *
 * A sold unit leaves the shelf on a sales invoice, comes back on a sales
 * return, and goes out again if that return is cancelled. Each of those is a
 * movement in the register, so each appends an entry with the date, the status,
 * the source and — like every other movement — the person who made it.
 *
 * The actor comes from the request (services/serialActor.ts). An entry written
 * outside a request carries no `by` key at all, so the drill-down shows no
 * "Action By" line instead of borrowing a name.
 */
import { serialActor } from './serialActor';

/** Adds the actor when the request has one; no request, no `by` key. */
function withActor<T extends object>(entry: T): T & { by?: string } {
  const actor = serialActor();
  return actor ? { ...entry, by: actor } : entry;
}

export interface SalesReturnLike {
  id: string;
  returnNumber?: string;
  returnDateAD?: string;
  invoiceNumber?: string;
}

export interface SalesInvoiceLike {
  id: string;
  invoiceNumber?: string;
}

/** The entry a posted sales return appends to every returned unit. */
export function salesReturnHistoryEntry(ret: SalesReturnLike) {
  return withActor({
    status: 'IN_STOCK',
    sourceType: 'SALES_RETURN',
    sourceId: ret.id,
    dateAD: String(ret.returnDateAD || '').split('T')[0],
    notes: `Returned by customer via ${ret.returnNumber}`,
  });
}

/** The entry an invoice cancellation appends when it releases the sold units. */
export function salesInvoiceCancelHistoryEntry(
  inv: SalesInvoiceLike,
  dateAD: string,
  reason?: string | null
) {
  return withActor({
    status: 'IN_STOCK',
    sourceType: 'SALES_INVOICE_CANCELLED',
    sourceId: inv.invoiceNumber,
    dateAD,
    notes: `Sales invoice ${inv.invoiceNumber} cancelled${reason ? ` — ${reason}` : ''}`,
  });
}

/** The entry a cancelled sales return appends when it re-issues the units. */
export function salesReturnCancelHistoryEntry(ret: SalesReturnLike, dateAD: string) {
  return withActor({
    status: 'SOLD',
    sourceType: 'SALES_RETURN_CANCELLED',
    sourceId: ret.id,
    dateAD,
    notes: `Sales return ${ret.returnNumber} cancelled`,
  });
}
