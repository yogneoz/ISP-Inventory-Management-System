/**
 * Day Book — every posted financial document of the period in one stream.
 *
 * The module registers (sales, purchases, returns, posted vouchers) each answer
 * their own question; this screen answers the daily one: what was entered on
 * this day, across all of them. Rows are read from the server union, so a
 * document appears here exactly as its own register stores it.
 */
import React, { useEffect, useState } from 'react';
import { BookOpen, Download, Printer } from 'lucide-react';
import { getDayBook, type DayBookKind, type DayBookResponse } from '../../services/api/dayBook';
import { JournalLink, VoucherDetailDialog } from '../../components/accounting/VoucherDetailDialog';
import {
  AccountingRegisterShell,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import { useBootstrapData } from '../../contexts/AppProviders';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';

const KIND_LABEL: Record<DayBookKind, string> = {
  SALES_INVOICE: 'Sales invoice',
  SALES_RETURN: 'Credit note',
  PURCHASE_INVOICE: 'Purchase bill',
  PURCHASE_RETURN: 'Debit note',
  JOURNAL: 'Voucher',
};

const KIND_CLASS: Record<DayBookKind, string> = {
  SALES_INVOICE: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  SALES_RETURN: 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  PURCHASE_INVOICE: 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300',
  PURCHASE_RETURN: 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300',
  JOURNAL: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
};

const KIND_ORDER: DayBookKind[] = [
  'SALES_INVOICE',
  'SALES_RETURN',
  'PURCHASE_INVOICE',
  'PURCHASE_RETURN',
  'JOURNAL',
];

type DayBookTargetTab = 'sales-list' | 'purchase-list' | 'sales-returns' | 'purchase-returns';

interface DayBookRegisterProps extends AccountingScreenProps {
  /** Open a source document in its own register, addressed by document number. */
  onOpenRecord?: (tab: DayBookTargetTab, documentNo: string) => void;
}

const TARGET_TAB: Record<Exclude<DayBookKind, 'JOURNAL'>, DayBookTargetTab> = {
  SALES_INVOICE: 'sales-list',
  PURCHASE_INVOICE: 'purchase-list',
  SALES_RETURN: 'sales-returns',
  PURCHASE_RETURN: 'purchase-returns',
};

export const DayBookRegister: React.FC<DayBookRegisterProps> = ({
  dateMode,
  currentUser,
  fiscalYearStartAD,
  onOpenRecord,
}) => {
  const { branches, companyProfile } = useBootstrapData();
  const scope = useAccountingScope(branches, currentUser, { defaultFrom: fiscalYearStartAD });
  const [kind, setKind] = useState<'ALL' | DayBookKind>('ALL');
  const [data, setData] = useState<DayBookResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [journalDetailId, setJournalDetailId] = useState<string | null>(null);
  const activationKey = useActivationKey('day-book');
  const isVisible = useTabActive('day-book') && scope.allowed;

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    void getDayBook({
      from: scope.fromDate,
      to: scope.asOfDate,
      branchId: scope.branchId,
      kind: kind === 'ALL' ? undefined : kind,
    })
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || 'Failed to load the day book.');
        setData(null);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.branchId, scope.fromDate, scope.asOfDate, kind, activationKey, reloadKey]);

  const rows = data?.rows || [];
  const visibleKinds = KIND_ORDER.filter((entry) => (data?.totals.byKind[entry] || 0) > 0);

  const handleExport = () => {
    exportToCSV(
      'Day_Book',
      rows.map((row) => ({
        DateAD: row.dateAD,
        DateBS: row.dateBS || '',
        Type: KIND_LABEL[row.kind],
        Document: row.documentNo,
        Party: row.party || '',
        Branch: row.branchName || '',
        Amount: row.amount,
        Status: row.status,
      })),
      [
        { key: 'DateAD', label: 'Date (AD)' },
        { key: 'DateBS', label: 'Date (BS)' },
        { key: 'Type', label: 'Type' },
        { key: 'Document', label: 'Document' },
        { key: 'Party', label: 'Party' },
        { key: 'Branch', label: 'Branch' },
        { key: 'Amount', label: 'Amount' },
        { key: 'Status', label: 'Status' },
      ],
      companyProfile
    );
  };

  return (
    <AccountingRegisterShell
      title="Day Book"
      description="Every sales invoice, credit note, purchase bill, debit note and posted voucher of the period, in the order it was entered."
      icon={<BookOpen className="h-5 w-5 text-indigo-500" />}
      registerName="day book"
      scope={scope}
      dateMode={dateMode}
      printable
      loading={loading}
      error={error}
      onRefresh={() => setReloadKey((key) => key + 1)}
      onRetry={() => setReloadKey((key) => key + 1)}
      headerActions={
        <>
          <button
            type="button"
            onClick={handleExport}
            disabled={rows.length === 0}
            className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            CSV
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            disabled={rows.length === 0}
            className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Printer className="h-3.5 w-3.5 text-slate-400" />
            Print
          </button>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <label className="text-xs font-semibold text-slate-500 dark:text-slate-400">
          Document type
          <select
            aria-label="Day Book document type"
            value={kind}
            onChange={(event) => setKind(event.target.value as 'ALL' | DayBookKind)}
            className="ml-2 h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
          >
            <option value="ALL">All documents</option>
            {KIND_ORDER.map((entry) => (
              <option key={entry} value={entry}>
                {KIND_LABEL[entry]}
              </option>
            ))}
          </select>
        </label>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {data ? (
            <>
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {data.totals.documents}
              </span>{' '}
              {data.totals.documents === 1 ? 'document' : 'documents'} ·{' '}
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {formatNPR(data.totals.amount)}
              </span>
            </>
          ) : (
            <span className="text-slate-400 dark:text-slate-500">Loading totals…</span>
          )}
        </span>
        {visibleKinds.length > 0 && (
          <span className="flex flex-wrap gap-1">
            {visibleKinds.map((entry) => (
              <span
                key={entry}
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${KIND_CLASS[entry]}`}
              >
                {KIND_LABEL[entry]} {data?.totals.byKind[entry]}
              </span>
            ))}
          </span>
        )}
      </div>

      {rows.length > 0 ? (
        <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
          <table className="print-table w-full text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500 dark:bg-slate-900 dark:text-slate-400">
              <tr>
                <th className="px-2.5 py-1.5 text-left whitespace-nowrap">Date (AD)</th>
                <th className="px-2.5 py-1.5 text-left whitespace-nowrap">Date (BS)</th>
                <th className="px-2.5 py-1.5 text-left">Type</th>
                <th className="px-2.5 py-1.5 text-left">Document</th>
                <th className="px-2.5 py-1.5 text-left">Party</th>
                <th className="px-2.5 py-1.5 text-left">Branch</th>
                <th className="px-2.5 py-1.5 text-right">Amount</th>
                <th className="px-2.5 py-1.5 text-left">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={`${row.kind}:${row.sourceId}:${row.dateAD}`}
                  className="border-t border-slate-100 dark:border-slate-800"
                >
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">{row.dateAD}</td>
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap text-slate-500 dark:text-slate-400">
                    {row.dateBS || '—'}
                  </td>
                  <td className="px-2.5 py-1.5">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${KIND_CLASS[row.kind]}`}>
                      {KIND_LABEL[row.kind]}
                    </span>
                  </td>
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">
                    {row.kind === 'JOURNAL' ? (
                      <JournalLink
                        journalId={row.sourceId}
                        journalNo={row.documentNo}
                        onOpen={setJournalDetailId}
                      />
                    ) : onOpenRecord ? (
                      <button
                        type="button"
                        onClick={() => onOpenRecord(TARGET_TAB[row.kind as Exclude<DayBookKind, "JOURNAL">], row.documentNo)}
                        title={`Open ${row.documentNo}`}
                        className="rounded font-mono text-[11px] font-bold text-indigo-600 underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-400"
                      >
                        {row.documentNo}
                      </button>
                    ) : (
                      row.documentNo
                    )}
                  </td>
                  <td className="px-2.5 py-1.5">{row.party || '—'}</td>
                  <td className="px-2.5 py-1.5">{row.branchName || row.branchId || '—'}</td>
                  <td className="px-2.5 py-1.5 text-right font-mono">{formatNPR(row.amount)}</td>
                  <td className="px-2.5 py-1.5">
                    <span
                      className={
                        row.status === 'POSTED'
                          ? 'font-semibold text-emerald-600 dark:text-emerald-400'
                          : 'font-semibold text-amber-600 dark:text-amber-400'
                      }
                    >
                      {row.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !loading && !error && <RegisterEmpty message="No documents were entered in this period." />
      )}
      {journalDetailId && (
        <VoucherDetailDialog journalId={journalDetailId} onClose={() => setJournalDetailId(null)} />
      )}
    </AccountingRegisterShell>
  );
};

export default DayBookRegister;
