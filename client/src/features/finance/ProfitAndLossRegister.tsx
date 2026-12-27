/**
 * Profit & Loss register — income and expenses for the period, posted from the
 * ledger. Registered under Finance & Accounting with the `gl-view` gate.
 */
import React, { useEffect, useState } from 'react';
import { AlertTriangle, Download, Printer, TrendingUp } from 'lucide-react';
import { exportToCSV } from '../../utils/exportUtils';
import { profitAndLossExport } from '../../components/accounting/statementExport';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import { api } from '../../services/api';
import type { ProfitAndLossResponse, StatementGroupBlock } from '../../services/api/accounting';
import {
  AccountingRegisterShell,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { ProfitAndLossView, profitAndLossKpis } from '../../components/accounting/ProfitAndLossView';
import { KpiStrip } from '../../components/common/KpiStrip';
import { TradingAccountView, tradingAccountKpis } from '../../components/accounting/TradingAccountView';
import {
  ComparativeToggle,
  ProfitAndLossViewToggle,
  StatementFormatToggle,
  type ProfitAndLossReportView,
} from '../../components/accounting/StatementViewControls';
import type { StatementFormat } from '../../components/accounting/statementTFormat';
import { precedingEqualWindow } from '../../utils/comparativePeriod';
import { StatementGroupDrilldown } from '../../components/accounting/StatementGroupDrilldown';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';

export const ProfitAndLossRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches } = useBootstrapData();
  const calendarScope = useAccountingCalendarScope();
  const scope = useAccountingScope(branches, currentUser, {
    tab: 'accounting-profit-loss',
    ...calendarScope,
  });
  const [data, setData] = useState<ProfitAndLossResponse | null>(null);
  const [openGroup, setOpenGroup] = useState<StatementGroupBlock | null>(null);
  const [view, setView] = useState<ProfitAndLossReportView>('PROFIT_AND_LOSS');
  const [format, setFormat] = useState<StatementFormat>('NORMAL');
  const [comparative, setComparative] = useState(false);
  const [prior, setPrior] = useState<ProfitAndLossResponse | null>(null);
  const [priorLoading, setPriorLoading] = useState(false);
  const [priorError, setPriorError] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const activationKey = useActivationKey('accounting-profit-loss');
  const isVisible = useTabActive('accounting-profit-loss') && scope.allowed;

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    void api.getProfitAndLoss(scope.rangeQuery)
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || 'Failed to load the profit and loss statement.');
        setData(null);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.branchId, scope.asOfDate, scope.fromDate, activationKey, reloadKey]);

  useEffect(() => {
    if (!comparative || !data) {
      setPrior(null);
      setPriorError('');
      setPriorLoading(false);
      return;
    }
    const window = precedingEqualWindow(data.from, data.to);
    if (!window) {
      setPrior(null);
      setPriorError('This report has no period start, so a prior period cannot be derived.');
      setPriorLoading(false);
      return;
    }
    let live = true;
    setPriorLoading(true);
    setPriorError('');
    setPrior(null);
    void api.getProfitAndLoss({
      branchId: scope.query.branchId,
      from: window.from,
      to: window.to,
    })
      .then((next) => {
        if (live) setPrior(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setPrior(null);
        setPriorError(err?.message || 'The prior profit and loss statement could not be loaded.');
      })
      .finally(() => {
        if (live) setPriorLoading(false);
      });
    return () => {
      live = false;
    };
  }, [comparative, data, scope.query.branchId]);

  // A refreshed statement, a new report or a new presentation no longer shows
  // the same group in the same context; close the old drill-down.
  useEffect(() => {
    setOpenGroup(null);
  }, [data, view, format, comparative]);

  const exportCsv = () => {
    if (!data) return;
    const { rows, columns } = profitAndLossExport(data, view);
    const branchName =
      scope.branchId === 'ALL'
        ? 'All branches'
        : scope.scopedBranches.find((branch) => branch.id === scope.branchId)?.name || scope.branchId;
    const trading = view === 'TRADING';
    exportToCSV({
      filename: `${trading ? 'trading-account' : 'profit-and-loss'}-${data.to}`,
      data: rows,
      columns,
      reportTitle: trading ? 'Trading Account' : 'Profit & Loss',
      branchName,
      generatedBy: currentUser?.name,
    });
  };

  /**
   * The server prints the same statement this register renders. The Trading
   * view asks for the Trading Account print through `view=TRADING`.
   */
  const printPdf = async () => {
    if (!data) return;
    setPrinting(true);
    setPrintError('');
    const trading = view === 'TRADING';
    try {
      const blob = await api.getProfitAndLossPdf({
        ...scope.rangeQuery,
        view: trading ? 'TRADING' : undefined,
      });
      if (typeof URL.createObjectURL !== 'function') {
        throw new Error('This browser cannot open the statement PDF.');
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${trading ? 'trading-account' : 'profit-and-loss'}-${data.to}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setPrintError(err?.message || 'The statement PDF could not be generated.');
    } finally {
      setPrinting(false);
    }
  };

  return (
    <AccountingRegisterShell
      summary={
        <KpiStrip
          items={view === 'TRADING' ? tradingAccountKpis(data) : profitAndLossKpis(data)}
          className="border-0 bg-transparent px-0 py-0 dark:bg-transparent"
        />
      }
      title="Profit & Loss"
      description="Income, cost of sales and operating expenses for the period, from posted journal lines."
      icon={<TrendingUp className="h-5 w-5 text-indigo-500" />}
      registerName="profit and loss"
      scope={scope}
      dateMode={dateMode}
      periodWindow={data?.window ?? null}
      loading={loading}
      error={error}
      headerActions={
        <>
          <ComparativeToggle enabled={comparative} onChange={setComparative} />
          <ProfitAndLossViewToggle view={view} onChange={setView} />
          <StatementFormatToggle format={format} onChange={setFormat} />
          <button
            type="button"
            onClick={exportCsv}
            disabled={!data}
            className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            CSV
          </button>
          <button
            type="button"
            onClick={printPdf}
            disabled={printing || !data}
            className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Printer className={`h-3.5 w-3.5 text-slate-400 ${printing ? 'animate-pulse' : ''}`} />
            {printing ? 'Preparing PDF…' : 'Print / PDF'}
          </button>
        </>
      }
      onRefresh={() => setReloadKey((key) => key + 1)}
      onRetry={() => setReloadKey((key) => key + 1)}
    >
      {printError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-4 py-2 text-xs text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{printError}</span>
        </div>
      )}
      {data ? (
        <>
          {view === 'TRADING' ? (
            <TradingAccountView
              data={data}
              format={format}
              comparative={comparative}
              prior={prior}
              priorLoading={priorLoading}
              priorError={priorError}
              onOpenGroup={setOpenGroup}
            />
          ) : (
            <ProfitAndLossView
              data={data}
              format={format}
              comparative={comparative}
              prior={prior}
              priorLoading={priorLoading}
              priorError={priorError}
              onOpenGroup={setOpenGroup}
            />
          )}
          {openGroup && (
            <StatementGroupDrilldown
              group={openGroup}
              statement="PROFIT_AND_LOSS"
              branchId={data.branchId}
              from={data.from}
              to={data.to}
              onClose={() => setOpenGroup(null)}
            />
          )}
        </>
      ) : (
        !loading &&
        !error && <RegisterEmpty message="No profit and loss statement has been loaded yet." />
      )}
    </AccountingRegisterShell>
  );
};

export default ProfitAndLossRegister;
