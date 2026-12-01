/**
 * Cheque register — every cheque-bearing voucher in the period, with the
 * lifecycle the reconciliation workspace already proves: cleared, uncleared or
 * still post-dated.
 *
 * The screen is a read: clearing happens in Cash & Bank Book's reconciliation
 * view, not here, so a cheque cannot be marked cleared without a statement line
 * behind it.
 */
import React, { useEffect, useState } from 'react';
import { Download, Printer, Wallet } from 'lucide-react';
import {
  getCheques,
  type ChequeRegisterResponse,
  type ChequeStatus,
} from '../../services/api/chequeRegister';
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

const STATUS_CLASS: Record<ChequeStatus, string> = {
  CLEARED: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  UNCLEARED: 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  PENDING: 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300',
};

const DIRECTION_LABEL: Record<string, string> = {
  RECEIVED: 'Received',
  ISSUED: 'Issued',
  VOUCHER: 'Voucher',
};

export const ChequeRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
  fiscalYearStartAD,
}) => {
  const { branches, companyProfile } = useBootstrapData();
  const scope = useAccountingScope(branches, currentUser, { defaultFrom: fiscalYearStartAD });
  const [status, setStatus] = useState<'ALL' | ChequeStatus>('ALL');
  const [data, setData] = useState<ChequeRegisterResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const activationKey = useActivationKey('cheque-register');
  const isVisible = useTabActive('cheque-register') && scope.allowed;

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    void getCheques({
      from: scope.fromDate,
      to: scope.asOfDate,
      branchId: scope.branchId,
      status: status === 'ALL' ? undefined : status,
    })
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || 'Failed to load the cheque register.');
        setData(null);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.branchId, scope.fromDate, scope.asOfDate, status, activationKey, reloadKey]);

  const rows = data?.rows || [];

  const handleExport = () => {
    exportToCSV(
      'Cheque_Register',
      rows.map((row) => ({
        ChequeDateAD: row.chequeDateAD,
        ChequeDateBS: row.chequeDateBS || '',
        ChequeNo: row.chequeNo,
        Direction: DIRECTION_LABEL[row.direction] || row.direction,
        Party: row.party || '',
        Voucher: row.journalNo,
        Branch: row.branchName || '',
        Amount: row.amount,
        Status: row.status,
        AgeDays: row.ageDays,
      })),
      [
        { key: 'ChequeDateAD', label: 'Cheque date (AD)' },
        { key: 'ChequeDateBS', label: 'Cheque date (BS)' },
        { key: 'ChequeNo', label: 'Cheque no.' },
        { key: 'Direction', label: 'Received / Issued' },
        { key: 'Party', label: 'Party' },
        { key: 'Voucher', label: 'Voucher' },
        { key: 'Branch', label: 'Branch' },
        { key: 'Amount', label: 'Amount' },
        { key: 'Status', label: 'Status' },
        { key: 'AgeDays', label: 'Age in days' },
      ],
      companyProfile
    );
  };

  return (
    <AccountingRegisterShell
      title="Cheque Register"
      description="Cheques received and issued, with post-dated instruments and the uncleared value still to hit the bank."
      icon={<Wallet className="h-5 w-5 text-indigo-500" />}
      registerName="cheque register"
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
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <label className="text-xs font-semibold text-slate-500 dark:text-slate-400">
          Status
          <select
            aria-label="Cheque status"
            value={status}
            onChange={(event) => setStatus(event.target.value as 'ALL' | ChequeStatus)}
            className="ml-2 h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
          >
            <option value="ALL">All cheques</option>
            <option value="UNCLEARED">Uncleared</option>
            <option value="PENDING">Post-dated</option>
            <option value="CLEARED">Cleared</option>
          </select>
        </label>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {data ? (
            <>
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {data.totals.cheques}
              </span>{' '}
              {data.totals.cheques === 1 ? 'cheque' : 'cheques'} · uncleared value{' '}
              <span className="font-mono font-semibold text-amber-600 dark:text-amber-400">
                {formatNPR(data.totals.unclearedAmount)}
              </span>
            </>
          ) : (
            <span className="text-slate-400 dark:text-slate-500">Loading totals…</span>
          )}
        </span>
      </div>

      {rows.length > 0 ? (
        <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
          <table className="print-table w-full text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500 dark:bg-slate-900 dark:text-slate-400">
              <tr>
                <th className="px-2.5 py-1.5 text-left">Cheque date</th>
                <th className="px-2.5 py-1.5 text-left">Cheque no.</th>
                <th className="px-2.5 py-1.5 text-left">Direction</th>
                <th className="px-2.5 py-1.5 text-left">Party</th>
                <th className="px-2.5 py-1.5 text-left">Voucher</th>
                <th className="px-2.5 py-1.5 text-left">Branch</th>
                <th className="px-2.5 py-1.5 text-right">Amount</th>
                <th className="px-2.5 py-1.5 text-left">Status</th>
                <th className="px-2.5 py-1.5 text-right">Age (days)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={`${row.journalId}:${row.chequeNo}`}
                  className="border-t border-slate-100 dark:border-slate-800"
                >
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">
                    {row.chequeDateAD}
                    {row.chequeDateBS ? (
                      <span className="ml-1 text-slate-400">({row.chequeDateBS})</span>
                    ) : null}
                  </td>
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">{row.chequeNo}</td>
                  <td className="px-2.5 py-1.5">{DIRECTION_LABEL[row.direction] || row.direction}</td>
                  <td className="px-2.5 py-1.5">{row.party || '—'}</td>
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">{row.journalNo}</td>
                  <td className="px-2.5 py-1.5">{row.branchName || row.branchId}</td>
                  <td className="px-2.5 py-1.5 text-right font-mono">{formatNPR(row.amount)}</td>
                  <td className="px-2.5 py-1.5">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_CLASS[row.status]}`}>
                      {row.status}
                    </span>
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono">{row.ageDays}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !loading && !error && <RegisterEmpty message="No cheque-bearing vouchers in this period." />
      )}
    </AccountingRegisterShell>
  );
};

export default ChequeRegister;
