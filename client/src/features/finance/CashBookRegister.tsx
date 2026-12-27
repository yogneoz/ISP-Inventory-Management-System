/**
 * Cash, Bank & Wallet book register — each custody view reads its own ledger
 * kind under the `gl-view` gate. Cash is a branch till; bank and wallet are
 * company balances with the selected branch's movement shown separately.
 */
import React, { useEffect, useState } from 'react';
import { Download, Wallet } from 'lucide-react';
import { exportToCSV } from '../../utils/exportUtils';
import { cashBookExport } from '../../components/accounting/statementExport';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import { api } from '../../services/api';
import type { CashBookResponse } from '../../services/api/accounting';
import {
  AccountingRegisterShell,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { CashBookView, cashBookKpis } from '../../components/accounting/CashBookView';
import { KpiStrip } from '../../components/common/KpiStrip';
import { BankReconciliationPanel } from '../../components/accounting/BankReconciliationPanel';
import { WalletReconciliationPanel } from '../../components/accounting/WalletReconciliationPanel';
import { VoucherDetailDialog } from '../../components/accounting/VoucherDetailDialog';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';

export const CashBookRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches } = useBootstrapData();
  const calendarScope = useAccountingCalendarScope();
  const scope = useAccountingScope(branches, currentUser, {
    tab: 'accounting-cash-book',
    ...calendarScope,
  });
  const [data, setData] = useState<CashBookResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [view, setView] = useState<'CASH' | 'BANK' | 'WALLET' | 'RECONCILE' | 'WALLET_RECONCILE'>('CASH');
  const activationKey = useActivationKey('accounting-cash-book');
  const isVisible = useTabActive('accounting-cash-book') && scope.allowed;

  useEffect(() => {
    if (!isVisible || view === 'RECONCILE' || view === 'WALLET_RECONCILE') return;
    let live = true;
    setLoading(true);
    setError('');
    // `rangeQuery` carries the applied reporting window: a BS month, quarter or
    // fiscal year travels as the canonical selector, and the endpoint resolves
    // its AD bounds before the SQL runs. A plain AD range still sends `from`
    // and `to`. The response names the window it read (`window`).
    const request =
      view === 'BANK'
        ? api.getBankPosition(scope.rangeQuery)
        : api.getCashBook({ ...scope.rangeQuery, kind: view });
    void request
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || `Failed to load the ${view.toLowerCase()} book.`);
        setData(null);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, view, scope.rangeQuery, activationKey, reloadKey]);

  // The figures name the custody the tab shows, so the book being read has to
  // be known before the response arrives (the strip renders em dashes until it
  // does). Reconciliation tabs have no summary of their own.
  const bookView: 'CASH' | 'BANK' | 'WALLET' =
    view === 'BANK' ? 'BANK' : view === 'WALLET' ? 'WALLET' : 'CASH';
  const title =
    view === 'RECONCILE'
      ? 'Bank Reconciliation'
      : view === 'WALLET_RECONCILE'
        ? 'Provider Reconciliation'
        : view === 'CASH'
          ? 'Cash Book'
          : view === 'BANK'
            ? 'Bank Book'
            : 'Wallet Clearing Book';
  const description =
    view === 'RECONCILE'
      ? 'Reconcile one bank account company-wide: import its statement, match every branch’s posted bank-ledger lines and lock the period.'
      : view === 'WALLET_RECONCILE'
        ? 'Settle provider clearing to bank net plus fee, then import the provider statement and match its net deposits to settlements.'
        : view === 'CASH'
          ? 'Each branch till day by day: the day it opened on, its receipts, its payments and the closing carried into the next day.'
          : view === 'BANK'
            ? 'Each bank account day by day — opening, receipts, payments and closing — with the selected branch’s movement shown separately.'
            : 'Provider clearing balances awaiting settlement, with each branch’s wallet movement shown separately.';
  const isReconciliation = view === 'RECONCILE' || view === 'WALLET_RECONCILE';

  const exportCsv = () => {
    if (!data || isReconciliation) return;
    const { rows, columns } = cashBookExport(data);
    const branchName =
      scope.branchId === 'ALL'
        ? 'All branches'
        : scope.scopedBranches.find((branch) => branch.id === scope.branchId)?.name || scope.branchId;
    exportToCSV({
      filename: `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${data.to}`,
      data: rows,
      columns,
      reportTitle: title,
      branchName,
      generatedBy: currentUser?.name,
    });
  };
  return (
    <>
    <AccountingRegisterShell
      title={title}
      description={description}
      icon={<Wallet className="h-5 w-5 text-indigo-500" />}
      registerName={isReconciliation ? `${view.toLowerCase()} workspace` : `${view.toLowerCase()} book`}
      scope={scope}
      dateMode={dateMode}
      loading={isReconciliation ? false : loading}
      error={isReconciliation ? '' : error}
      summary={
        isReconciliation ? undefined : (
          <KpiStrip
            items={cashBookKpis(data, bookView)}
            className="border-0 bg-transparent px-0 py-0 dark:bg-transparent"
          />
        )
      }
      headerActions={
        isReconciliation || !data ? undefined : (
          <button
            type="button"
            onClick={exportCsv}
            className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            CSV
          </button>
        )
      }
      onRefresh={() => setReloadKey((key) => key + 1)}
      onRetry={() => setReloadKey((key) => key + 1)}
    >
      <div role="tablist" aria-label="Cash, bank and wallet views" className="mb-3 inline-flex flex-wrap rounded-xl border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-slate-900/60">
        {([
          ['CASH', 'Cash book'],
          ['BANK', 'Bank book'],
          ['WALLET', 'Wallet clearing'],
          ['RECONCILE', 'Bank reconciliation'],
          ['WALLET_RECONCILE', 'Provider reconciliation'],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={view === key}
            onClick={() => setView(key)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${view === key ? 'bg-white text-indigo-700 shadow-sm dark:bg-slate-800 dark:text-indigo-300' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {view === 'RECONCILE' ? (
        <BankReconciliationPanel
          branchId={scope.branchId}
          to={scope.asOfDate}
          dateMode={dateMode}
          currentUser={currentUser}
        />
      ) : view === 'WALLET_RECONCILE' ? (
        <WalletReconciliationPanel
          branchId={scope.branchId}
          to={scope.asOfDate}
          dateMode={dateMode}
          currentUser={currentUser}
        />
      ) : data ? (
        <CashBookView data={data} dateMode={dateMode} onOpenVoucher={setDetailId} />
      ) : (
        !loading &&
        !error && <RegisterEmpty message={`No ${title.toLowerCase()} has been loaded yet.`} />
      )}
    </AccountingRegisterShell>
    {detailId && <VoucherDetailDialog journalId={detailId} onClose={() => setDetailId(null)} />}
    </>
  );
};

export default CashBookRegister;
