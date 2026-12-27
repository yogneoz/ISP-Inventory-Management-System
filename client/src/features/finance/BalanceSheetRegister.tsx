/**
 * Balance Sheet register — assets, liabilities and equity as of the selected
 * date, posted from the ledger under the `gl-view` gate. The Movement view is
 * an additive opening/period/closing presentation from its own server read;
 * the Closing view keeps the statutory point-in-time contract.
 */
import React, { useEffect, useState } from 'react';
import { AlertTriangle, Download, Landmark, Printer } from 'lucide-react';
import { exportToCSV } from '../../utils/exportUtils';
import { balanceSheetExport, balanceSheetMovementExport } from '../../components/accounting/statementExport';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import { api } from '../../services/api';
import type {
  BalanceSheetMovementResponse,
  BalanceSheetResponse,
  StatementGroupBlock,
} from '../../services/api/accounting';
import {
  AccountingRegisterShell,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { BalanceSheetView, balanceSheetKpis } from '../../components/accounting/BalanceSheetView';
import { StatusPill } from '../../components/accounting/StatementPrimitives';
import { money } from '../../components/accounting/statementFormat';
import { KpiStrip } from '../../components/common/KpiStrip';
import { BalanceSheetMovementView } from '../../components/accounting/BalanceSheetMovementView';
import {
  BalanceSheetViewToggle,
  ComparativeToggle,
  StatementFormatToggle,
} from '../../components/accounting/StatementViewControls';
import type {
  BalanceSheetReportView,
} from '../../components/accounting/StatementViewControls';
import type { StatementFormat } from '../../components/accounting/statementTFormat';
import { priorBalanceSheetDate } from '../../utils/comparativePeriod';
import { StatementGroupDrilldown } from '../../components/accounting/StatementGroupDrilldown';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';

export const BalanceSheetRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
  fiscalYearStartAD,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches } = useBootstrapData();
  // The fiscal-year start is the natural opening point for the movement view,
  // so the shared period field starts there; the operator can change it and
  // must press Query before the figures move.
  const calendarScope = useAccountingCalendarScope();
  const scope = useAccountingScope(branches, currentUser, {
    defaultFrom: fiscalYearStartAD,
    tab: 'accounting-balance-sheet',
    ...calendarScope,
  });
  const [data, setData] = useState<BalanceSheetResponse | null>(null);
  const [movement, setMovement] = useState<BalanceSheetMovementResponse | null>(null);
  const [openGroup, setOpenGroup] = useState<StatementGroupBlock | null>(null);
  const [view, setView] = useState<BalanceSheetReportView>('CLOSING');
  const [format, setFormat] = useState<StatementFormat>('NORMAL');
  const [comparative, setComparative] = useState(false);
  const [prior, setPrior] = useState<BalanceSheetResponse | null>(null);
  const [priorLoading, setPriorLoading] = useState(false);
  const [priorError, setPriorError] = useState('');
  const [loading, setLoading] = useState(false);
  const [movementLoading, setMovementLoading] = useState(false);
  const [error, setError] = useState('');
  const [movementError, setMovementError] = useState('');
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const activationKey = useActivationKey('accounting-balance-sheet');
  const isVisible = useTabActive('accounting-balance-sheet') && scope.allowed;

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    void api.getBalanceSheet(scope.asOfQuery)
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || 'Failed to load the balance sheet.');
        setData(null);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.asOfQuery, activationKey, reloadKey]);

  useEffect(() => {
    if (!isVisible || view !== 'MOVEMENT') return;
    let live = true;
    setMovementLoading(true);
    setMovementError('');
    setMovement(null);
    void api.getBalanceSheetMovement(scope.rangeQuery)
      .then((next) => {
        if (live) setMovement(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setMovement(null);
        setMovementError(err?.message || 'Failed to load the balance-sheet movement.');
      })
      .finally(() => {
        if (live) setMovementLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, view, scope.rangeQuery, activationKey, reloadKey]);

  const priorAsOf = data ? priorBalanceSheetDate(fiscalYearStartAD, data.asOf) : null;

  useEffect(() => {
    if (!comparative || !data) {
      setPrior(null);
      setPriorError('');
      setPriorLoading(false);
      return;
    }
    if (!priorAsOf) {
      setPrior(null);
      setPriorError('The prior balance-sheet date could not be derived from this scope.');
      setPriorLoading(false);
      return;
    }
    let live = true;
    setPriorLoading(true);
    setPriorError('');
    setPrior(null);
    void api.getBalanceSheet({ branchId: scope.query.branchId, to: priorAsOf })
      .then((next) => {
        if (live) setPrior(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setPrior(null);
        setPriorError(err?.message || 'The prior balance sheet could not be loaded.');
      })
      .finally(() => {
        if (live) setPriorLoading(false);
      });
    return () => {
      live = false;
    };
  }, [comparative, data, priorAsOf, scope.query.branchId]);

  // A refreshed statement or a new presentation closes the old drill-down so
  // it cannot be compared with figures from a different view.
  useEffect(() => {
    setOpenGroup(null);
  }, [data, format, comparative, view, scope.fromDate]);

  const activeLoading = view === 'MOVEMENT' ? movementLoading : loading;
  const activeError = view === 'MOVEMENT' ? movementError : error;

  const branchName =
    scope.branchId === 'ALL'
      ? 'All branches'
      : scope.scopedBranches.find((branch) => branch.id === scope.branchId)?.name || scope.branchId;
  const canExport = view === 'MOVEMENT' ? Boolean(movement) : Boolean(data);
  const exportCsv = () => {
    if (view === 'MOVEMENT') {
      if (!movement) return;
      const { rows, columns } = balanceSheetMovementExport(movement);
      exportToCSV({
        filename: `balance-sheet-movement-${movement.asOf}`,
        data: rows,
        columns,
        reportTitle: 'Balance Sheet Movement',
        branchName,
        generatedBy: currentUser?.name,
      });
      return;
    }
    if (!data) return;
    const { rows, columns } = balanceSheetExport(data);
    exportToCSV({
      filename: `balance-sheet-${data.asOf}`,
      data: rows,
      columns,
      reportTitle: 'Balance Sheet',
      branchName,
      generatedBy: currentUser?.name,
    });
  };

  /**
   * The server prints the closing balance sheet this register renders, through
   * the authenticated statement route. The movement presentation has no print
   * route, so its button is shown only on the Closing view.
   */
  const printPdf = async () => {
    if (!data) return;
    setPrinting(true);
    setPrintError('');
    try {
      const blob = await api.getBalanceSheetPdf(scope.asOfQuery);
      if (typeof URL.createObjectURL !== 'function') {
        throw new Error('This browser cannot open the balance-sheet PDF.');
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `balance-sheet-${data.asOf}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setPrintError(err?.message || 'The balance-sheet PDF could not be generated.');
    } finally {
      setPrinting(false);
    }
  };

  return (
    <AccountingRegisterShell
      title="Balance Sheet"
      description={
        view === 'MOVEMENT'
          ? 'Opening, period and closing balances from posted journal lines.'
          : 'Assets, liabilities and equity as of the selected date, from posted journal lines.'
      }
      icon={<Landmark className="h-5 w-5 text-indigo-500" />}
      registerName={view === 'MOVEMENT' ? 'balance-sheet movement' : 'balance sheet'}
      scope={scope}
      dateMode={dateMode}
      periodWindow={data?.window ?? null}
      loading={activeLoading}
      error={activeError}
      headerActions={
        <>
          <BalanceSheetViewToggle view={view} onChange={setView} />
          {view === 'CLOSING' && (
            <>
              <ComparativeToggle enabled={comparative} onChange={setComparative} />
              <StatementFormatToggle format={format} onChange={setFormat} />
            </>
          )}
          <button
            type="button"
            onClick={exportCsv}
            disabled={!canExport}
            className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            CSV
          </button>
          {view === 'CLOSING' && (
            <button
              type="button"
              onClick={printPdf}
              disabled={printing || !data}
              className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Printer className={`h-3.5 w-3.5 text-slate-400 ${printing ? 'animate-pulse' : ''}`} />
              {printing ? 'Preparing PDF…' : 'Print / PDF'}
            </button>
          )}
        </>
      }
      summary={
        // The movement view reads its own response, so the closing figures
        // would describe a different statement; only the closing view carries
        // them on the card.
        view === 'CLOSING' ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <KpiStrip
              items={balanceSheetKpis(data)}
              className="border-0 bg-transparent px-0 py-0 dark:bg-transparent"
            />
            {data && (
              <StatusPill
                ok={data.balanced}
                okLabel="Balance sheet balances"
                badLabel={`Difference ${money(data.difference)}`}
              />
            )}
          </div>
        ) : undefined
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
      {view === 'MOVEMENT' ? (
        movement ? (
          <BalanceSheetMovementView data={movement} />
        ) : (
          !movementLoading &&
          !movementError && <RegisterEmpty message="No balance-sheet movement has been loaded yet." />
        )
      ) : data ? (
        <>
          <BalanceSheetView
            data={data}
            format={format}
            comparative={comparative}
            prior={prior}
            priorLoading={priorLoading}
            priorError={priorError}
            priorAsOf={priorAsOf}
            onOpenGroup={setOpenGroup}
          />
          {openGroup && (
            <StatementGroupDrilldown
              group={openGroup}
              statement="BALANCE_SHEET"
              branchId={data.branchId}
              from={null}
              to={data.asOf}
              onClose={() => setOpenGroup(null)}
            />
          )}
        </>
      ) : (
        !loading &&
        !error && <RegisterEmpty message="No balance sheet has been loaded yet." />
      )}
    </AccountingRegisterShell>
  );
};

export default BalanceSheetRegister;
