import React from 'react';
import { KPI_TONE_TEXT, type KpiStripItem } from '../common/KpiStrip';
import type { ProfitAndLossResponse, StatementGroupBlock, StatementSection } from '../../services/api/accounting';
import { SectionBody, StatementAmount } from './StatementPrimitives';
import { TAccountView } from './TAccountView';
import { buildProfitAndLossTAccount, type StatementFormat } from './statementTFormat';
import { ComparativePanel } from './ComparativePanel';
import { profitAndLossComparisonRows } from './comparative';
import { money } from './statementFormat';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { precedingEqualWindow } from '../../utils/comparativePeriod';

type ProfitAndLossGroup = StatementSection['statementGroup'];

const SECTION_LABELS: Record<string, string> = {
  REVENUE: 'Revenue',
  COST_OF_SALES: 'Cost of sales',
  OPERATING_EXPENSE: 'Operating expenses',
  DEPRECIATION_AMORTISATION: 'Depreciation and amortisation',
  IMPAIRMENT: 'Impairment loss',
  FINANCE_COST: 'Finance costs',
  OTHER_INCOME: 'Other income',
  OTHER_EXPENSE: 'Other expenses',
  BONUS: 'Staff bonus',
  INCOME_TAX: 'Income tax expense',
  OTHER_COMPREHENSIVE_INCOME: 'Other comprehensive income',
};

const SubtotalRow: React.FC<{
  label: string;
  value: number;
  strong?: boolean;
  final?: boolean;
}> = ({ label, value, strong = false, final = false }) => (
  <div
    className={`flex items-center justify-between gap-3 border-t px-3 py-2 text-xs ${
      strong
        ? 'border-slate-200 bg-slate-100 font-bold text-slate-900 dark:border-slate-700 dark:bg-slate-900/80 dark:text-white'
        : 'border-slate-100 bg-slate-50/60 text-slate-600 dark:border-slate-800/60 dark:bg-slate-900/30 dark:text-slate-300'
    }`}
  >
    <span>{label}</span>
    <StatementAmount
      value={value}
      className={
        final
          ? value < 0
            ? 'text-rose-600 dark:text-rose-400'
            : 'text-emerald-700 dark:text-emerald-400'
          : 'text-slate-800 dark:text-slate-200'
      }
    />
  </div>
);

/**
 * The four headline figures, as items for a KpiStrip.
 *
 * Exported because the register renders them on its filter card (one header
 * band instead of a card per band). `data` may be null while the statement is
 * loading: the row then keeps its height with an em dash, so the page does not
 * grow when the figures arrive.
 */
export function profitAndLossKpis(data: ProfitAndLossResponse | null): KpiStripItem[] {
  const figure = (value?: number) => (data ? money(value ?? 0) : '—');
  const net = data?.netProfit ?? 0;
  return [
    { label: 'TOTAL INCOME', value: figure(data?.totalIncome), tone: KPI_TONE_TEXT.emerald, hint: 'Revenue and other income' },
    { label: 'COST OF SALES', value: figure(data?.costOfSales), tone: KPI_TONE_TEXT.rose, hint: 'Inventory consumed by sales' },
    { label: 'OPERATING EXPENSES', value: figure(data?.operatingExpense), tone: KPI_TONE_TEXT.amber, hint: 'Period operating costs' },
    {
      label: 'NET PROFIT',
      value: figure(data?.netProfit),
      tone: KPI_TONE_TEXT[net >= 0 ? 'indigo' : 'rose'],
      hint: 'Income less all expenses',
    },
  ];
}

export const ProfitAndLossView: React.FC<{
  data: ProfitAndLossResponse;
  /** Normal or two-sided presentation; the figures are identical. */
  format?: StatementFormat;
  comparative?: boolean;
  prior?: ProfitAndLossResponse | null;
  priorLoading?: boolean;
  priorError?: string;
  /** Opens the posted journal lines behind a group subtotal. */
  onOpenGroup?: (group: StatementGroupBlock) => void;
}> = ({
  data,
  format = 'NORMAL',
  comparative = false,
  prior = null,
  priorLoading = false,
  priorError = '',
  onOpenGroup,
}) => {
  const priorWindow = precedingEqualWindow(data.from, data.to);
  const comparison = comparative ? (
    <ComparativePanel
      title="Comparative profit & loss"
      currentLabel={`${data.from ? formatDualDate(data.from) : 'From inception'} → ${formatDualDate(data.to)}`}
      priorLabel={priorWindow ? `${formatDualDate(priorWindow.from)} → ${formatDualDate(priorWindow.to)}` : null}
      rows={profitAndLossComparisonRows(data, prior)}
      note="Prior figures use the equal-length period ending the day before the current period start. Change % is shown only when the prior figure is non-zero."
      loading={priorLoading}
      error={priorError}
    />
  ) : null;

  if (format === 'T_FORMAT') {
    return (
      <div className="space-y-4">
        {comparison}
        <TAccountView
          title="Profit & loss — T format"
          subtitle={`Turnover in the period ${data.from ? formatDualDate(data.from) : 'from inception'} → ${formatDualDate(data.to)}, from posted journal lines.`}
          report={buildProfitAndLossTAccount(data)}
          debitLabel="Expenses"
          creditLabel="Income"
          note="Gross profit is brought down from the trading account; a net profit is carried down on the debit side, and a net loss is carried down on the credit side. Other comprehensive income is reported after profit for the period in the normal statement."
          onOpenGroup={onOpenGroup}
        />
      </div>
    );
  }

  const sectionFor = (group: ProfitAndLossGroup) =>
    data.sections.find((section) => section.statementGroup === group);

  const renderSection = (group: ProfitAndLossGroup, optional = false) => {
    const section = sectionFor(group);
    if (!section && optional) return null;
    if (!section) {
      return (
        <div
          key={group}
          className="flex items-center justify-between gap-3 border-b border-slate-100 px-3 py-1.5 dark:border-slate-800/60"
        >
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
            {SECTION_LABELS[group] || group}
          </span>
          <StatementAmount value={0} className="text-xs font-bold text-slate-400 dark:text-slate-500" />
        </div>
      );
    }
    return (
      <div key={group}>
        <SectionBody sections={[section]} onOpenGroup={onOpenGroup} />
      </div>
    );
  };

  return (
    <div className="space-y-2">
      {comparison}

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
        <div className="border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200">Statement of profit or loss</h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Turnover in the period {data.from ? formatDualDate(data.from) : 'from inception'} →{' '}
            {formatDualDate(data.to)}, from posted journal lines.
          </p>
        </div>
        <div>
          {renderSection('REVENUE')}
          {renderSection('COST_OF_SALES')}
          <SubtotalRow label="Gross profit" value={data.grossProfit} strong />
          {renderSection('OPERATING_EXPENSE')}
          {renderSection('DEPRECIATION_AMORTISATION')}
          {renderSection('IMPAIRMENT')}
          {renderSection('FINANCE_COST')}
          {renderSection('OTHER_INCOME')}
          {renderSection('OTHER_EXPENSE', true)}
          <SubtotalRow
            label="Profit before tax and bonus"
            value={data.profitBeforeTaxAndBonus}
            strong
          />
          {renderSection('BONUS')}
          <SubtotalRow label="Profit before tax" value={data.profitBeforeTax} strong />
          {renderSection('INCOME_TAX')}
          <SubtotalRow
            label="Profit after tax (net profit)"
            value={data.netProfit}
            strong
            final
          />
          {renderSection('OTHER_COMPREHENSIVE_INCOME')}
          <SubtotalRow
            label="Total comprehensive income"
            value={data.totalComprehensiveIncome}
            strong
            final
          />
        </div>
      </div>
    </div>
  );
};
