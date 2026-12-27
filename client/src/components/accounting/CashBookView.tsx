import React from 'react';
import { Landmark } from 'lucide-react';
import { KPI_TONE_TEXT, type KpiStripItem } from '../common/KpiStrip';
import { InfoCard } from '../common/InfoCard';
import type { CashBookAccount, CashBookContraLine, CashBookEntry, CashBookResponse } from '../../services/api/accounting';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { money } from './statementFormat';
import { JournalLink } from './VoucherDetailDialog';

/** The ledgers a voucher moved against the till — what the money was for. */
const ContraLabel: React.FC<{ lines: CashBookContraLine[] }> = ({ lines }) => {
  if (lines.length === 0) {
    return <span className="text-[11px] italic text-slate-400 dark:text-slate-500">No counterparty line</span>;
  }
  return (
    <span className="block space-y-0.5">
      {lines.map((line, index) => (
        <span key={`${line.accountId}-${index}`} className="block">
          <span className="font-medium text-slate-700 dark:text-slate-200">{line.accountName}</span>
          <span className="ml-1 font-mono text-[10px] text-slate-400 dark:text-slate-500">{line.accountCode}</span>
          {line.subledgerName ? (
            <span className="text-[11px] text-slate-500 dark:text-slate-400"> · {line.subledgerName}</span>
          ) : null}
        </span>
      ))}
    </span>
  );
};

const VoucherRow: React.FC<{
  entry: CashBookEntry;
  side: 'RECEIPT' | 'PAYMENT';
  showBranch: boolean;
  onOpenVoucher?: (journalId: string) => void;
}> = ({ entry, side, showBranch, onOpenVoucher }) => (
  <tr className="align-top border-t border-slate-100 hover:bg-indigo-50/40 dark:border-slate-800/70 dark:hover:bg-slate-800/40">
    <td className="whitespace-nowrap px-2.5 py-1.5 align-top font-mono text-[11px]">
      {onOpenVoucher && entry.journalId ? (
        <JournalLink journalId={entry.journalId} journalNo={entry.journalNo} onOpen={onOpenVoucher} />
      ) : (
        <span className="text-indigo-600 dark:text-indigo-400">{entry.journalNo}</span>
      )}
      {showBranch && (
        <span className="mt-0.5 block font-sans text-[10px] text-slate-400 dark:text-slate-500">
          {entry.branchCode || entry.branchId}
        </span>
      )}
    </td>
    <td className="px-2.5 py-1.5">
      <ContraLabel lines={entry.contra} />
      {entry.memo && (
        <span className="mt-0.5 block max-w-[22rem] truncate text-[10px] text-slate-400 dark:text-slate-500" title={entry.memo}>
          <span className="font-semibold">Narration: </span>
          {entry.memo}
        </span>
      )}
    </td>
    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
      {side === 'RECEIPT' && entry.debit ? money(entry.debit) : ''}
    </td>
    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-rose-600 dark:text-rose-400">
      {side === 'PAYMENT' && entry.credit ? money(entry.credit) : ''}
    </td>
    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{money(entry.balance)}</td>
  </tr>
);

const SectionRow: React.FC<{ label: string; count: number; tone: 'in' | 'out' }> = ({ label, count, tone }) => (
  <tr className="border-t border-slate-100 dark:border-slate-800/70">
    <td colSpan={5} className="px-2.5 py-1 pt-2">
      <span
        className={`text-[10px] font-bold uppercase tracking-wider ${
          tone === 'in' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
        }`}
      >
        {label}
      </span>
      <span className="ml-1.5 font-mono text-[10px] text-slate-400 dark:text-slate-500">
        {count} {count === 1 ? 'voucher' : 'vouchers'}
      </span>
    </td>
  </tr>
);

const SubtotalRow: React.FC<{ label: string; receipts?: number; payments?: number }> = ({
  label,
  receipts,
  payments,
}) => (
  <tr>
    <td colSpan={2} className="px-2.5 py-0.5 text-right text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
      {label}
    </td>
    <td className="px-2.5 py-0.5 text-right font-mono text-[11px] font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
      {receipts === undefined ? '' : money(receipts)}
    </td>
    <td className="px-2.5 py-0.5 text-right font-mono text-[11px] font-semibold tabular-nums text-rose-600 dark:text-rose-400">
      {payments === undefined ? '' : money(payments)}
    </td>
    <td />
  </tr>
);

const AccountCard: React.FC<{
  account: CashBookAccount;
  label: string;
  dateMode: 'BS' | 'AD';
  companyBook: boolean;
  onOpenVoucher?: (journalId: string) => void;
}> = ({ account, label, dateMode, companyBook, onOpenVoucher }) => {
  const days = account.days || [];
  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
        <div>
          <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200">
            <span className="mr-2 font-mono text-[11px] text-slate-400">{account.code}</span>
            {account.name}
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {account.accountKind || account.postingRole || 'CUSTODY'}
            {account.providerCode ? ` · ${account.providerCode}` : ''}
            {account.isShared
              ? ' · shared company ledger'
              : account.branchName
                ? ` · ${account.branchName}${account.branchCode ? ` (${account.branchCode})` : ''}`
                : account.branchCode
                  ? ` · owner ${account.branchCode}`
                  : ''}
            {account.bankName ? ` · ${account.bankName}` : ''}
            {account.accountNumber ? ` · ${account.accountNumber}` : ''}
          </p>
        </div>
        <span className="font-mono text-sm font-bold text-slate-900 dark:text-white">
          Opening {money(account.opening)} · Closing {money(account.closing)}
        </span>
      </div>

      <div className="overflow-x-auto bg-white dark:bg-[#0f1218]">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-200 bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300">
            <tr>
              <th className="px-2.5 py-1.5">Voucher</th>
              <th className="px-2.5 py-1.5">Ledger / subledger</th>
              <th className="px-2.5 py-1.5 text-right">Receipt</th>
              <th className="px-2.5 py-1.5 text-right">Payment</th>
              <th className="px-2.5 py-1.5 text-right">Balance</th>
            </tr>
          </thead>
          <tbody className="font-medium">
            {days.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-4 text-center text-slate-400">
                  No {label} movement in this period — it opens and closes on{' '}
                  {money(account.opening)}.
                </td>
              </tr>
            ) : (
              days.map((day) => (
                <React.Fragment key={day.dateAD}>
                  <tr className="border-t-2 border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/60">
                    <td colSpan={4} className="px-2.5 py-1.5">
                      <span className="text-[11px] font-bold text-slate-800 dark:text-slate-100">
                        {formatDualDate(day.dateAD, dateMode)}
                      </span>
                      <span className="ml-2 text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        opening for the day
                      </span>
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono text-[11px] font-bold tabular-nums text-slate-800 dark:text-slate-100">
                      {money(day.opening)}
                    </td>
                  </tr>

                  <SectionRow label="Receipts" count={day.receiptEntries.length} tone="in" />
                  {day.receiptEntries.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-2.5 py-1 text-[11px] italic text-slate-400 dark:text-slate-500">
                        No receipt on this day.
                      </td>
                    </tr>
                  ) : (
                    day.receiptEntries.map((entry, index) => (
                      <VoucherRow
                        key={`r-${entry.journalId}-${entry.branchId}-${index}`}
                        entry={entry}
                        side="RECEIPT"
                        showBranch={companyBook}
                        onOpenVoucher={onOpenVoucher}
                      />
                    ))
                  )}
                  <SubtotalRow label="Receipts for the day" receipts={day.receipts} />

                  <SectionRow label="Payments" count={day.paymentEntries.length} tone="out" />
                  {day.paymentEntries.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-2.5 py-1 text-[11px] italic text-slate-400 dark:text-slate-500">
                        No payment on this day.
                      </td>
                    </tr>
                  ) : (
                    day.paymentEntries.map((entry, index) => (
                      <VoucherRow
                        key={`p-${entry.journalId}-${entry.branchId}-${index}`}
                        entry={entry}
                        side="PAYMENT"
                        showBranch={companyBook}
                        onOpenVoucher={onOpenVoucher}
                      />
                    ))
                  )}
                  <SubtotalRow label="Payments for the day" payments={day.payments} />

                  <tr className="border-t border-slate-200 bg-slate-50/70 dark:border-slate-700 dark:bg-slate-800/40">
                    <td colSpan={4} className="px-2.5 py-1.5 text-right text-[10px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                      Day closing — carried to the next day
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono text-[11px] font-bold tabular-nums text-slate-900 dark:text-white">
                      {money(day.closing)}
                    </td>
                  </tr>
                </React.Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/**
 * The four custody figures, as items for a KpiStrip.
 *
 * Exported because the register renders them on its filter card (one header
 * band instead of a figure band of its own). `data` may be null while the book
 * is loading: the row then keeps its height with an em dash, so the card does
 * not grow when the figures arrive.
 */
export function cashBookKpis(
  data: CashBookResponse | null,
  book: 'CASH' | 'BANK' | 'WALLET' = 'CASH'
): KpiStripItem[] {
  const companyBook = book === 'BANK' || book === 'WALLET';
  const figure = (value?: number) => (data ? money(value ?? 0) : '—');
  return [
    {
      label: 'OPENING BALANCE',
      value: figure(data?.opening),
      tone: KPI_TONE_TEXT.indigo,
      hint: 'Before the period start',
    },
    {
      label: 'RECEIPTS',
      value: figure(data?.receipts),
      tone: KPI_TONE_TEXT.emerald,
      hint: companyBook ? 'Company-wide debits' : 'Branch debits to cash',
    },
    {
      label: 'PAYMENTS',
      value: figure(data?.payments),
      tone: KPI_TONE_TEXT.rose,
      hint: companyBook ? 'Company-wide credits' : 'Branch credits to cash',
    },
    {
      label: 'CLOSING BALANCE',
      value: figure(data?.closing),
      tone: KPI_TONE_TEXT.amber,
      hint: companyBook ? 'Company balance per account' : 'Branch till closing',
    },
  ];
}

export const CashBookView: React.FC<{
  data: CashBookResponse;
  dateMode: 'BS' | 'AD';
  onOpenVoucher?: (journalId: string) => void;
}> = ({ data, dateMode, onOpenVoucher }) => {
  const companyBook = data.book === 'BANK' || data.book === 'WALLET';
  const label = data.book === 'BANK' ? 'bank' : data.book === 'WALLET' ? 'wallet clearing' : 'cash';
  return (
    <div className="space-y-4">
      {companyBook && (
        <InfoCard
          compact
          eyebrow="Company balance"
          icon={<Landmark className="h-3.5 w-3.5" />}
          title={`Company ${label} balance ${money(data.closing)}`}
          description={
            <>
              Selected-branch movement {money(data.branchMovement)} ({money(data.branchReceipts)} in,{' '}
              {money(data.branchPayments)} out). A branch filter never splits the external account
              balance.
            </>
          }
        />
      )}

      {data.accounts.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white px-4 py-8 text-center text-xs text-slate-400 dark:border-slate-800 dark:bg-[#0f1218]">
          No {label} account carries a posted balance for this branch and date.
        </div>
      ) : (
        data.accounts.map((account) => (
          <AccountCard
            key={account.accountId}
            account={account}
            label={label}
            dateMode={dateMode}
            companyBook={companyBook}
            onOpenVoucher={onOpenVoucher}
          />
        ))
      )}
    </div>
  );
};
