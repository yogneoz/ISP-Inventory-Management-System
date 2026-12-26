/**
 * Ledger postings for the two operational documents that move the most money:
 * sales invoices and purchase invoices.
 *
 * The functions here run on the caller's transaction client. They never open a
 * transaction of their own, so the document, its stock movement, its subledger
 * entries, its audit row and its journal either all commit or all roll back.
 *
 * Account choice comes from the chart's posting defaults, never from a
 * hard-coded code:
 *   - sales:     AR control (customer subledger), sales revenue, output VAT,
 *                and COGS / inventory at the deducted row's weighted-average
 *                cost;
 *   - purchases: inventory, input VAT, AP control (supplier subledger).
 *
 * Each line is written as a leg that names the account and whether its normal
 * side increases. The engine derives the debit/credit from the account's
 * permanent `normal_balance`, so this file never states a column.
 *
 * A missing default is a configuration failure and refuses the document. It is
 * never silently skipped: an invoice that quietly posts no journal is worse
 * than one that refuses and says which account to map.
 *
 * Cancellations/voids post a contra journal rather than deleting rows. The
 * original stays POSTED and the reversal carries `reversal_of_id`, so the two
 * sides net to zero in every balance query while the audit trail remains
 * complete.
 */
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import {
  ACCOUNTS_BY_POSTING_ROLES_SQL,
  JOURNAL_FIND_BY_SOURCE_SQL,
  type PostingRole,
} from '../models/accounting.repo';
import {
  postJournal,
  postJournalLegs,
  readJournal,
  type AccountingClient,
  type JournalLeg,
  type JournalLineInput,
} from './accounting.service';
import { resolveNarrationTemplate } from './narrationTemplate.service';

const SALES_ROLES = [
  'AR_CONTROL',
  'SALES',
  'TAX_OUTPUT',
  'COGS',
  'INVENTORY',
] as const satisfies readonly PostingRole[];

const PURCHASE_ROLES = ['AP_CONTROL', 'INVENTORY', 'TAX_INPUT'] as const satisfies readonly PostingRole[];

interface PostingAccount {
  id: string;
  code: string;
  name: string;
  isControl: boolean;
  subledgerType: string;
  /** `D` or `C`: the permanent side the leg engine posts against. */
  accountNormalBalance: string;
}

async function loadPostingDefaults(
  client: AccountingClient,
  roles: readonly PostingRole[]
): Promise<Record<string, PostingAccount>> {
  const rows = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [roles])).rows;
  const byRole: Record<string, PostingAccount> = {};
  for (const row of rows) {
    if (row.postingRole) byRole[row.postingRole] = row;
  }
  const missing = roles.filter((role) => !byRole[role]);
  if (missing.length > 0) {
    throw new ApiError(
      400,
      `Accounting is not configured for invoices: no active account has the ${missing.join(
        ', '
      )} posting default. Set it in Accounting → Posting defaults, then post the invoice again.`
    );
  }
  return byRole;
}

function money(value: unknown): number {
  return roundMoney(Number(value) || 0);
}

function controlLeg(
  account: PostingAccount,
  increase: boolean,
  amount: number,
  partyId: unknown,
  partyName: unknown,
  memo: string
): JournalLeg {
  return {
    accountId: account.id,
    increase,
    amount,
    memo,
    subledgerType: account.subledgerType,
    partyId: typeof partyId === 'string' && partyId.trim() ? partyId.trim() : null,
    partyName: typeof partyName === 'string' && partyName.trim() ? partyName.trim() : null,
  };
}

function ordinaryLeg(account: PostingAccount, increase: boolean, amount: number, memo: string): JournalLeg {
  return { accountId: account.id, increase, amount, memo };
}

export interface InvoiceCogsEntry {
  productId: string;
  quantity: number;
  /** Weighted-average unit cost read from the stock row inside the same transaction. */
  unitCost: number;
}

export interface SalesInvoiceLedgerInput {
  invoice: {
    id: string;
    invoiceNumber: string;
    branchId: string;
    invoiceDateAD: string;
    customerId?: string | null;
    customerName?: string | null;
    grandTotal: number | string;
    vatAmount: number | string;
    /** Nepal's 10% TSC on end-user telecom service; 0 or absent on goods. */
    tscAmount?: number | string | null;
  };
  cogs: readonly InvoiceCogsEntry[];
  actor?: string | null;
}

/**
 * Debit AR / credit revenue + output VAT, plus debit COGS / credit inventory at
 * weighted-average cost. Returns null only for a genuinely zero-value invoice,
 * which has no ledger effect.
 */
export async function postSalesInvoiceLedger(client: AccountingClient, input: SalesInvoiceLedgerInput) {
  const total = money(input.invoice.grandTotal);
  const vat = money(input.invoice.vatAmount);
  const tsc = money(input.invoice.tscAmount);
  const revenue = roundMoney(total - vat - tsc);
  const cogsTotal = roundMoney(
    input.cogs.reduce((sum, entry) => sum + money(entry.quantity) * money(entry.unitCost), 0)
  );
  if (Math.abs(total) < 0.005 && Math.abs(cogsTotal) < 0.005) return null;

  const defaults = await loadPostingDefaults(client, SALES_ROLES);
  const fallbackMemo = `Sales invoice ${input.invoice.invoiceNumber}`;
  // The active SALE narration template fills the invoice number and customer
  // name; the journal stores that final text, never the template id.
  const memo =
    (await resolveNarrationTemplate(
      client,
      'SALE',
      {
        invoice: input.invoice.invoiceNumber,
        customer: input.invoice.customerName,
      },
      input.invoice.invoiceNumber
    )) || fallbackMemo;
  const legs: JournalLeg[] = [];
  if (total > 0) {
    legs.push(
      controlLeg(defaults.AR_CONTROL, true, total, input.invoice.customerId, input.invoice.customerName, memo)
    );
  }
  if (revenue > 0) legs.push(ordinaryLeg(defaults.SALES, true, revenue, memo));
  if (vat > 0) legs.push(ordinaryLeg(defaults.TAX_OUTPUT, true, vat, memo));
  if (tsc > 0) {
    // TSC is an output charge with no input credit, so it has its own payable
    // account and never rides the VAT account. Only a bill that actually
    // collected TSC needs the mapping, so a goods-only chart still invoices.
    const tscAccount = (await loadPostingDefaults(client, ['TSC_PAYABLE']))['TSC_PAYABLE'];
    legs.push(ordinaryLeg(tscAccount, true, tsc, `${memo} — TSC 10%`));
  }
  if (cogsTotal > 0) {
    legs.push(ordinaryLeg(defaults.COGS, true, cogsTotal, `${memo} — weighted-average cost`));
    legs.push(ordinaryLeg(defaults.INVENTORY, false, cogsTotal, `${memo} — weighted-average cost`));
  }
  if (legs.length < 2) return null;

  return postJournalLegs(client, {
    journalDateAD: input.invoice.invoiceDateAD,
    branchId: input.invoice.branchId,
    memo,
    sourceType: 'SALES_INVOICE',
    sourceId: input.invoice.id,
    actor: input.actor || null,
    legs,
  });
}

export interface PurchaseInvoiceLedgerInput {
  invoice: {
    id: string;
    invoiceNumber: string;
    branchId: string;
    invoiceDateAD: string;
    supplierId?: string | null;
    supplierName?: string | null;
    grandTotal: number | string;
    vatAmount: number | string;
  };
  actor?: string | null;
}

/** Debit inventory + input VAT / credit AP for a received vendor bill. */
export async function postPurchaseInvoiceLedger(client: AccountingClient, input: PurchaseInvoiceLedgerInput) {
  const total = money(input.invoice.grandTotal);
  const vat = money(input.invoice.vatAmount);
  const net = roundMoney(total - vat);
  if (Math.abs(total) < 0.005) return null;

  const defaults = await loadPostingDefaults(client, PURCHASE_ROLES);
  const fallbackMemo = `Purchase invoice ${input.invoice.invoiceNumber}`;
  // The active PURCHASE narration template fills the invoice number and
  // supplier name; the journal stores that final text, never the template id.
  const memo =
    (await resolveNarrationTemplate(
      client,
      'PURCHASE',
      {
        invoice: input.invoice.invoiceNumber,
        supplier: input.invoice.supplierName,
      },
      input.invoice.invoiceNumber
    )) || fallbackMemo;
  const legs: JournalLeg[] = [];
  if (net > 0) legs.push(ordinaryLeg(defaults.INVENTORY, true, net, memo));
  if (vat > 0) legs.push(ordinaryLeg(defaults.TAX_INPUT, true, vat, memo));
  if (total > 0) {
    legs.push(
      controlLeg(defaults.AP_CONTROL, true, total, input.invoice.supplierId, input.invoice.supplierName, memo)
    );
  }
  if (legs.length < 2) return null;

  return postJournalLegs(client, {
    journalDateAD: input.invoice.invoiceDateAD,
    branchId: input.invoice.branchId,
    memo,
    sourceType: 'PURCHASE_INVOICE',
    sourceId: input.invoice.id,
    actor: input.actor || null,
    legs,
  });
}

export interface ReverseSourceJournalInput {
  sourceType: string;
  /** Defaults to `${sourceType}_REVERSAL`. */
  reversalSourceType?: string;
  sourceId: string;
  /** The cancellation/void date; the reversal belongs in today's open period. */
  dateAD: string;
  reason: string;
  actor?: string | null;
}

/**
 * Post the contra journal for any posted source document and link it to the
 * original. Invoices and payment documents share the same rule, so they share
 * this function rather than growing a near-copy per document type.
 *
 * The original is left POSTED: both journals then contribute to balances and
 * net to exactly zero, while the reversal is a first-class auditable document.
 * A legacy document that predates ledger posting has no journal, so there is
 * nothing to reverse and the caller can still cancel it.
 *
 * A contra journal mirrors the stored lines it is reversing, so it stays on
 * explicit debit/credit: the direction is already in history, not a business
 * decision this code makes. Only original postings use `increase` legs.
 */
export async function reverseSourceJournal(
  client: AccountingClient,
  input: ReverseSourceJournalInput
) {
  const found = (await client.query(JOURNAL_FIND_BY_SOURCE_SQL, [input.sourceType, input.sourceId])).rows[0];
  if (!found || found.status !== 'POSTED') return null;
  const original = await readJournal(client, found.id);
  if (!original) return null;

  const subledgerByLine = new Map<string, any>(
    (original.subledgerEntries || []).map((entry: any) => [String(entry.journalLineId), entry])
  );
  const lines = (original.lines || []).map((line: any) => {
    const base: JournalLineInput = {
      accountId: line.accountId,
      debit: money(line.credit),
      credit: money(line.debit),
      memo: `Reversal of ${original.journalNo}`,
    };
    if (line.isControl) {
      const party = subledgerByLine.get(String(line.id));
      base.subledgerType = line.subledgerType;
      base.partyId = party?.partyId ?? null;
      base.partyName = party?.partyName ?? null;
    }
    return base;
  });
  if (lines.length < 2) return null;

  return postJournal(client, {
    journalDateAD: input.dateAD,
    branchId: original.branchId,
    memo: `Reversal of ${original.journalNo} — ${input.sourceId}${input.reason ? ` (${input.reason})` : ''}`,
    sourceType: input.reversalSourceType || `${input.sourceType}_REVERSAL`,
    sourceId: input.sourceId,
    reversalOfId: original.id,
    actor: input.actor || null,
    lines,
  });
}

export interface ReverseInvoiceJournalInput {
  sourceType: 'SALES_INVOICE' | 'PURCHASE_INVOICE';
  sourceId: string;
  /** The cancellation/void date; the reversal belongs in today's open period. */
  dateAD: string;
  reason: string;
  actor?: string | null;
}

/** Invoice-specific wrapper over the shared contra-journal rule. */
export async function reverseInvoiceJournal(
  client: AccountingClient,
  input: ReverseInvoiceJournalInput
) {
  return reverseSourceJournal(client, input);
}
