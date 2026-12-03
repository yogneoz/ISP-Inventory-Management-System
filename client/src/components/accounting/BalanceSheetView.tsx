import React from 'react';
import type { BalanceSheetResponse, StatementGroupBlock } from '../../services/api/accounting';
import { SectionBody } from './StatementPrimitives';
import { TAccountView } from './TAccountView';
import { buildBalanceSheetTAccount, type StatementFormat } from './statementTFormat';
import { ComparativePanel } from './ComparativePanel';
import { balanceSheetComparisonRows } from './comparative';
import { money } from './statementFormat';
import { KPI_TONE_TEXT, type KpiStripItem } from '../common/KpiStrip';
import { formatDualDate } from '../../utils/nepaliCalendar';

/**
 * The headline balance-sheet figures, as items for a KpiStrip.
 *
 * Exported because the register renders them on its filter card, beside the
 * balancing status pill (one header band instead of a figure band of its own).
 * `data` may be null while the statement is loading: the row keeps its height
 * with an em dash.
 */
export function balanceSheetKpis(data: BalanceSheetResponse | null): KpiStripItem[] {
  const figure = (value?: number) => (data ? money(value ?? 0) : '—');
  const difference = Math.abs(data?.difference ?? 0);
  return [
    {
      label: 'TOTAL ASSETS',
      value: figure(data?.totalAssets),
      tone: KPI_TONE_TEXT.indigo,
      hint: 'Every asset group plus current earnings',
    },
    {
      label: 'TOTAL LIABILITIES',
      value: figure(data?.totalLiabilities),
      tone: KPI_TONE_TEXT.rose,
      hint: 'Including due to head office',
    },
    {
      label: 'TOTAL EQUITY',
      value: figure(data?.totalEquity),
      tone: KPI_TONE_TEXT.emerald,
      hint: 'Capital, reserves and current earnings',
    },
    {
      label: 'CASH & BANK',
      value: figure(data?.cashAndBank),
      tone: KPI_TONE_TEXT.amber,
      hint: data && !data.balanced ? `Out by ${money(difference)}` : 'Per the cash book',
    },
  ];
}

export const BalanceSheetView: React.FC<{
  data: BalanceSheetResponse;
  /** Normal or two-sided presentation; the figures are identical. */
  format?: StatementFormat;
  comparative?: boolean;
  prior?: BalanceSheetResponse | null;
  priorLoading?: boolean;
  priorError?: string;
  /** Prior fiscal-year-end date, even while its response is loading. */
  priorAsOf?: string | null;
  /** Opens the posted journal lines behind a group subtotal. */
  onOpenGroup?: (group: StatementGroupBlock) => void;
}> = ({
  data,
  format = 'NORMAL',
  comparative = false,
  prior = null,
  priorLoading = false,
  priorError = '',
  priorAsOf = null,
  onOpenGroup,
}) => {
  const comparison = comparative ? (
    <ComparativePanel
      title="Comparative balance sheet"
      currentLabel={`As of ${formatDualDate(data.asOf)}`}
      priorLabel={priorAsOf ? `As of ${formatDualDate(priorAsOf)}` : null}
      rows={balanceSheetComparisonRows(data, prior)}
      note="Prior figures are the end of the immediately preceding fiscal year (the day before the current fiscal-year start). Current earnings and the balancing equity line come from each period's own response, never from the current column."
      loading={priorLoading}
      error={priorError}
    />
  ) : null;

  if (format === 'T_FORMAT') {
    return (
      <div className="space-y-2">
        {comparison}
        <TAccountView
          title="Balance sheet — T format"
          subtitle={`Assets against liabilities and equity as of ${formatDualDate(data.asOf)}, from posted journal lines.`}
          report={buildBalanceSheetTAccount(data)}
          debitLabel="Assets"
          creditLabel="Liabilities & equity"
          note="Current earnings is the same equity line shown on the normal balance sheet; it is included once in the credit total."
          onOpenGroup={onOpenGroup}
        />
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {comparison}
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
        <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">Assets</h3>
          <span className="font-mono text-sm font-bold">{money(data.totalAssets)}</span>
        </div>
        <SectionBody sections={data.assets.sections} onOpenGroup={onOpenGroup} />
        <div className="border-t border-slate-200 bg-slate-100 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900/80">
          <div className="flex items-center justify-between py-0.5 text-slate-600 dark:text-slate-400">
            <span>Cash &amp; bank (per cash book)</span>
            <span className="font-mono font-bold">{money(data.cashAndBank)}</span>
          </div>
          <div className="flex items-center justify-between py-0.5 text-slate-600 dark:text-slate-400">
            <span>Due from head office</span>
            <span className="font-mono">{money(data.interBranch.dueFromHeadOffice)}</span>
          </div>
          <div className="mt-1 flex items-center justify-between border-t border-slate-200 pt-1 text-sm font-bold dark:border-slate-700">
            <span>Total assets</span>
            <span className="font-mono">{money(data.totalAssets)}</span>
          </div>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
        <div className="border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200">
            Liabilities &amp; equity
          </h3>
        </div>
        <SectionBody sections={data.liabilities.sections} onOpenGroup={onOpenGroup} />
        <div className="border-t border-slate-100 px-3 py-2 dark:border-slate-800/60">
          <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Equity</h4>
          <SectionBody sections={data.equity.sections} onOpenGroup={onOpenGroup} />
          <div className="flex items-start justify-between gap-3 py-0.5 text-xs text-slate-600 dark:text-slate-400">
            <div>
              <span>Current earnings (cumulative through as-of)</span>
              <span className="mt-0.5 block text-[10px] leading-snug text-slate-400 dark:text-slate-500">
                Income − expenses, including opening balances
              </span>
            </div>
            <span className="shrink-0 font-mono">{money(data.equity.currentEarnings)}</span>
          </div>
        </div>
        <div className="border-t border-slate-200 bg-slate-100 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900/80">
          <div className="flex items-center justify-between py-0.5 text-slate-600 dark:text-slate-400">
            <span>Total liabilities</span>
            <span className="font-mono">{money(data.totalLiabilities)}</span>
          </div>
          <div className="flex items-center justify-between py-0.5 text-slate-600 dark:text-slate-400">
            <span>Total equity</span>
            <span className="font-mono">{money(data.totalEquity)}</span>
          </div>
          <div className="flex items-center justify-between py-0.5 text-slate-600 dark:text-slate-400">
            <span>Due to head office</span>
            <span className="font-mono">{money(data.interBranch.dueToHeadOffice)}</span>
          </div>
          <div className="mt-1 flex items-center justify-between border-t border-slate-200 pt-1 text-sm font-bold dark:border-slate-700">
            <span>Total liabilities &amp; equity</span>
            <span className="font-mono">{money(data.totalLiabilitiesAndEquity)}</span>
          </div>
        </div>
      </div>
    </div>
    </div>
  );
};
