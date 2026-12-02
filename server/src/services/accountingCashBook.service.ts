/**
 * Cash, bank and wallet book read side (ACC-2).
 *
 * The book is derived only from POSTED journal lines on the custody ledgers:
 * CASH for a branch till, BANK for a bank account, WALLET for a provider
 * clearing account. It deliberately does not read customer_payments or
 * vendor_payments: those documents create the journal, and the journal is what
 * this book — like every other accounting read — trusts.
 *
 * Cash books are branch balances: a shared cash ledger's company balance is not
 * a till. Bank and wallet books are per external account, so their opening,
 * receipts, payments and closing are company-wide while `branchReceipts` and
 * `branchPayments` show the selected branch's share. That distinction is why a
 * branch filter can never turn a shared bank's balance into a fictitious branch
 * balance.
 *
 * The screen prints a day book, not a list: every account carries its days in
 * date order, each with the opening the day started on, the receipts and the
 * payments grouped apart, and the closing the next day opens with. Each voucher
 * also carries its counterpart ledger lines, because a till line on its own
 * ("CR-00001, 7,500") does not say who paid it.
 */
import { roundMoney } from '../utils/money';
import {
  CASH_BANK_ACCOUNT_ROWS_SQL,
  CASH_BANK_CONTRA_ROWS_SQL,
  CASH_BANK_ENTRY_ROWS_SQL,
} from '../models/accounting.repo';
import type { AccountingClient } from './accounting.service';
import {
  statementBranchLabel,
  type StatementWindow,
} from './accountingStatements.service';

export type CashBookKind = 'CASH' | 'BANK' | 'WALLET' | 'CASH_BANK';

export interface CashBookOptions {
  /** A single custody kind; omitted keeps the legacy combined cash+bank view. */
  kind?: CashBookKind;
  /** Narrow the book to one custody account. */
  accountId?: string | null;
}

/** The other side of a custody voucher: the ledger the money came from or went to. */
export interface CashBookContraLine {
  accountId: string;
  accountCode: string;
  accountName: string;
  accountKind: string;
  /** Party (customer, supplier, employee, branch) when the line is controlled. */
  subledgerName: string | null;
  debit: number;
  credit: number;
}

export interface CashBookEntry {
  journalDateAD: string;
  journalDateBS: string | null;
  journalNo: string;
  journalId: string;
  sourceType: string;
  sourceId: string | null;
  branchId: string;
  branchCode: string | null;
  branchName: string | null;
  memo: string | null;
  debit: number;
  credit: number;
  type: 'RECEIPT' | 'PAYMENT';
  /** Signed running balance including the opening figure. */
  balance: number;
  /** Every line of the voucher except this custody account's own lines. */
  contra: CashBookContraLine[];
}

/**
 * One day of an account: what it opened with, what came in, what went out and
 * what it closed with. `closing` is the next day's `opening`, so a reader can
 * follow the balance across the period without trusting a second figure.
 */
export interface CashBookDay {
  dateAD: string;
  dateBS: string | null;
  opening: number;
  receipts: number;
  payments: number;
  closing: number;
  /** Receipt vouchers of the day, then the payment vouchers — never interleaved. */
  receiptEntries: CashBookEntry[];
  paymentEntries: CashBookEntry[];
}

export interface CashBookAccount {
  accountId: string;
  code: string;
  name: string;
  accountKind: 'CASH' | 'BANK' | 'WALLET';
  postingRole: string | null;
  /** Owner branch; NULL means the custody account is shared. */
  branchId: string | null;
  branchCode: string | null;
  branchName: string | null;
  isShared: boolean;
  providerCode: string | null;
  merchantId: string | null;
  settlementAccountId: string | null;
  bankName: string | null;
  bankBranch: string | null;
  accountNumber: string | null;
  accountHolder: string | null;
  swiftCode: string | null;
  isActive: boolean;
  opening: number;
  receipts: number;
  payments: number;
  closing: number;
  /** Movement in the selected branch/window (company-wide for a global read). */
  branchReceipts: number;
  branchPayments: number;
  branchMovement: number;
  entries: CashBookEntry[];
  days: CashBookDay[];
}

function money(value: unknown): number {
  return roundMoney(Number(value) || 0);
}

function emptyBook(window: StatementWindow, book: CashBookKind) {
  return {
    book,
    branchId: statementBranchLabel(window),
    from: window.from,
    to: window.to,
    accounts: [] as CashBookAccount[],
    opening: 0,
    receipts: 0,
    payments: 0,
    closing: 0,
    branchReceipts: 0,
    branchPayments: 0,
    branchMovement: 0,
  };
}

/** Cut the period's running balance into days, carrying the closing forward. */
function buildDays(opening: number, entries: CashBookEntry[]): CashBookDay[] {
  const byDate = new Map<string, CashBookEntry[]>();
  for (const entry of entries) {
    const list = byDate.get(entry.journalDateAD);
    if (list) list.push(entry);
    else byDate.set(entry.journalDateAD, [entry]);
  }
  let running = opening;
  return [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([dateAD, dayEntries]) => {
      const receipts = roundMoney(dayEntries.reduce((total, entry) => total + entry.debit, 0));
      const payments = roundMoney(dayEntries.reduce((total, entry) => total + entry.credit, 0));
      const dayOpening = running;
      running = roundMoney(running + receipts - payments);
      return {
        dateAD,
        dateBS: dayEntries.find((entry) => entry.journalDateBS)?.journalDateBS || null,
        opening: dayOpening,
        receipts,
        payments,
        closing: running,
        receiptEntries: dayEntries.filter((entry) => entry.debit > 0),
        paymentEntries: dayEntries.filter((entry) => entry.credit > 0),
      };
    });
}

export async function buildCashBook(
  client: AccountingClient,
  window: StatementWindow,
  options: CashBookOptions = {}
) {
  const book: CashBookKind = options.kind || 'CASH_BANK';
  if (window.empty) return emptyBook(window, book);

  const kinds =
    book === 'CASH'
      ? ['CASH']
      : book === 'BANK'
        ? ['BANK']
        : book === 'WALLET'
          ? ['WALLET']
          : ['CASH', 'BANK', 'WALLET'];
  // Bank and wallet balances belong to the external account, not to a branch.
  // Their company balance is returned beside the branch movement.
  const companyWide = book === 'BANK' || book === 'WALLET';
  const accountId = options.accountId || null;

  const [accountRows, entryRows, contraRows] = await Promise.all([
    client.query(CASH_BANK_ACCOUNT_ROWS_SQL, [
      window.from,
      window.to,
      window.branchId,
      kinds,
      companyWide,
      accountId,
    ]),
    client.query(CASH_BANK_ENTRY_ROWS_SQL, [
      window.from,
      window.to,
      window.branchId,
      kinds,
      companyWide,
      accountId,
    ]),
    client.query(CASH_BANK_CONTRA_ROWS_SQL, [
      window.from,
      window.to,
      window.branchId,
      kinds,
      companyWide,
    ]),
  ]);

  // One voucher can move several custody accounts; the contra of a line is the
  // voucher's other lines, read once and shared by every account that posted it.
  const contrasByJournal = new Map<string, any[]>();
  for (const row of contraRows.rows) {
    const key = `${String(row.journalId)}\u0000${String(row.journalDateAD).slice(0, 10)}`;
    const list = contrasByJournal.get(key);
    if (list) list.push(row);
    else contrasByJournal.set(key, [row]);
  }

  const entriesByAccount = new Map<string, any[]>();
  for (const row of entryRows.rows) {
    const key = String(row.accountId);
    const list = entriesByAccount.get(key);
    if (list) list.push(row);
    else entriesByAccount.set(key, [row]);
  }

  const accounts: CashBookAccount[] = accountRows.rows.map((row: any) => {
    const opening = money(row.opening);
    const receipts = money(row.receipts);
    const payments = money(row.payments);
    const branchReceipts = money(row.branchReceipts);
    const branchPayments = money(row.branchPayments);
    let running = opening;
    const entries: CashBookEntry[] = (entriesByAccount.get(String(row.accountId)) || []).map(
      (entry: any) => {
        const debit = money(entry.debit);
        const credit = money(entry.credit);
        running = roundMoney(running + debit - credit);
        const dateAD = String(entry.journalDateAD).slice(0, 10);
        const contra = (contrasByJournal.get(`${String(entry.journalId)}\u0000${dateAD}`) || [])
          .filter((line: any) => String(line.accountId) !== String(row.accountId))
          .map((line: any) => ({
            accountId: String(line.accountId),
            accountCode: String(line.accountCode),
            accountName: String(line.accountName),
            accountKind: String(line.accountKind),
            subledgerName: line.subledgerName ? String(line.subledgerName) : null,
            debit: money(line.debit),
            credit: money(line.credit),
          }));
        return {
          journalDateAD: dateAD,
          journalDateBS: entry.journalDateBS ? String(entry.journalDateBS) : null,
          journalNo: String(entry.journalNo),
          journalId: String(entry.journalId),
          sourceType: String(entry.sourceType),
          sourceId: entry.sourceId ? String(entry.sourceId) : null,
          branchId: String(entry.branchId),
          branchCode: entry.branchCode ? String(entry.branchCode) : null,
          branchName: entry.branchName ? String(entry.branchName) : null,
          memo: entry.memo ? String(entry.memo) : null,
          debit,
          credit,
          type: debit > 0 ? ('RECEIPT' as const) : ('PAYMENT' as const),
          balance: running,
          contra,
        };
      }
    );
    return {
      accountId: String(row.accountId),
      code: String(row.code),
      name: String(row.name),
      accountKind:
        row.accountKind === 'CASH' ? 'CASH' : row.accountKind === 'WALLET' ? 'WALLET' : 'BANK',
      postingRole: row.postingRole ? String(row.postingRole) : null,
      branchId: row.branchId ? String(row.branchId) : null,
      branchCode: row.branchCode ? String(row.branchCode) : null,
      branchName: row.branchName ? String(row.branchName) : null,
      isShared: !row.branchId,
      providerCode: row.providerCode ? String(row.providerCode) : null,
      merchantId: row.merchantId ? String(row.merchantId) : null,
      settlementAccountId: row.settlementAccountId ? String(row.settlementAccountId) : null,
      bankName: row.bankName ? String(row.bankName) : null,
      bankBranch: row.bankBranch ? String(row.bankBranch) : null,
      accountNumber: row.accountNumber ? String(row.accountNumber) : null,
      accountHolder: row.accountHolder ? String(row.accountHolder) : null,
      swiftCode: row.swiftCode ? String(row.swiftCode) : null,
      isActive: row.isActive === true,
      opening,
      receipts,
      payments,
      closing: roundMoney(opening + receipts - payments),
      branchReceipts,
      branchPayments,
      branchMovement: roundMoney(branchReceipts - branchPayments),
      entries,
      days: buildDays(opening, entries),
    };
  });

  const sum = (pick: (account: CashBookAccount) => number) =>
    roundMoney(accounts.reduce((total, account) => total + pick(account), 0));

  const opening = sum((account) => account.opening);
  const receipts = sum((account) => account.receipts);
  const payments = sum((account) => account.payments);
  const branchReceipts = sum((account) => account.branchReceipts);
  const branchPayments = sum((account) => account.branchPayments);

  return {
    book,
    branchId: statementBranchLabel(window),
    from: window.from,
    to: window.to,
    accounts,
    opening,
    receipts,
    payments,
    closing: roundMoney(opening + receipts - payments),
    branchReceipts,
    branchPayments,
    branchMovement: roundMoney(branchReceipts - branchPayments),
  };
}
