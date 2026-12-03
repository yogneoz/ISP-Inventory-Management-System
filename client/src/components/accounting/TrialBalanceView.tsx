import React from 'react';
import { ChevronRight } from 'lucide-react';
import type {
  ControlAgreement,
  TrialBalanceAccount,
  TrialBalanceGroup,
  TrialBalanceResponse,
} from '../../services/api/accounting';
import { StatusPill } from './StatementPrimitives';
import { amountCell, money } from './statementFormat';
import { KPI_TONE_TEXT, type KpiStripItem } from '../common/KpiStrip';
import { ComparativePanel } from './ComparativePanel';
import { trialBalanceComparisonRows } from './comparative';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { precedingEqualWindow } from '../../utils/comparativePeriod';

const toRow = (
  account: TrialBalanceAccount,
  depth: number,
  onOpenAccount?: (account: TrialBalanceAccount) => void
) => (
  <tr key={account.accountId} className="text-slate-800 transition-colors hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/40">
    <td className="px-2.5 py-1.5 font-mono text-[11px] text-indigo-600 dark:text-indigo-400">{account.code}</td>
    <td className="px-2.5 py-1.5 font-bold" style={{ paddingLeft: 8 + (depth + 1) * 16 }}>
      {onOpenAccount ? (
        <button
          type="button"
          onClick={() => onOpenAccount(account)}
          aria-label={`Open journal lines for ${account.code} ${account.name}`}
          className="-mx-1 flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-indigo-50/70 dark:hover:bg-indigo-950/20"
        >
          {account.name}
          <ChevronRight className="h-3 w-3 shrink-0 text-slate-400" />
        </button>
      ) : (
        account.name
      )}
    </td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(account.openingDebit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(account.openingCredit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(account.periodDebit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(account.periodCredit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(account.closingDebit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(account.closingCredit)}</td>
  </tr>
);

const groupLabel = (group: TrialBalanceGroup, depth: number) => (
  <span
    className="flex flex-wrap items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300"
    style={{ paddingLeft: depth * 16 }}
  >
    {depth > 0 && <span className="text-slate-400">↳</span>}
    <span>
      {group.code} · {group.name}
    </span>
    {depth > 0 && (
      <span className="rounded-full bg-slate-200 px-1.5 py-0.5 text-[10px] normal-case tracking-normal text-slate-600 dark:bg-slate-700 dark:text-slate-300">
        sub-group
      </span>
    )}
  </span>
);

const toGroupRows = (
  group: TrialBalanceGroup,
  depth: number,
  includeAccounts: boolean,
  onOpenGroup?: (group: TrialBalanceGroup) => void,
  onOpenAccount?: (account: TrialBalanceAccount) => void
): React.ReactNode[] => [
  <tr
    key={`group-${group.groupId}`}
    className={depth === 0 ? 'bg-slate-100 dark:bg-slate-800/60' : 'bg-slate-50 dark:bg-slate-800/40'}
  >
    <td colSpan={2} className="px-2.5 py-1.5">
      {onOpenGroup ? (
        <button
          type="button"
          onClick={() => onOpenGroup(group)}
          aria-label={`Open journal lines for ${group.code} ${group.name}`}
          className="-mx-1 flex w-full items-center gap-1 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-indigo-50/70 dark:hover:bg-indigo-950/20"
        >
          {groupLabel(group, depth)}
          <ChevronRight className="h-3 w-3 shrink-0 text-slate-400" />
        </button>
      ) : (
        groupLabel(group, depth)
      )}
    </td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(group.openingDebit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(group.openingCredit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(group.periodDebit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(group.periodCredit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(group.closingDebit)}</td>
    <td className="px-2.5 py-1.5 text-right font-mono">{amountCell(group.closingCredit)}</td>
  </tr>,
  ...(includeAccounts ? group.accounts.map((account) => toRow(account, depth, onOpenAccount)) : []),
  ...group.children.flatMap((child) =>
    toGroupRows(child, depth + 1, includeAccounts, onOpenGroup, onOpenAccount)
  ),
];

/**
 * The four balanced totals, as items for a KpiStrip.
 *
 * Exported because the register renders them on its filter card, beside the
 * balancing status pill (one header band instead of a figure band of its own).
 * `data` may be null while the trial balance is loading: the row keeps its
 * height with an em dash.
 */
export function trialBalanceKpis(data: TrialBalanceResponse | null): KpiStripItem[] {
  const figure = (value?: number) => (data ? money(value ?? 0) : '—');
  return [
    {
      label: 'PERIOD DR',
      value: figure(data?.totals.periodDebit),
      tone: KPI_TONE_TEXT.indigo,
      hint: 'Debits posted in the period',
    },
    {
      label: 'PERIOD CR',
      value: figure(data?.totals.periodCredit),
      tone: KPI_TONE_TEXT.violet,
      hint: 'Credits posted in the period',
    },
    {
      label: 'CLOSING DR',
      value: figure(data?.totals.closingDebit),
      tone: KPI_TONE_TEXT.emerald,
      hint: 'Closing debit column total',
    },
    {
      label: 'CLOSING CR',
      value: figure(data?.totals.closingCredit),
      tone: KPI_TONE_TEXT.amber,
      hint: 'Closing credit column total',
    },
  ];
}

export const TrialBalanceView: React.FC<{
  data: TrialBalanceResponse;
  /** `GROUP_TOTALS` keeps group and sub-group subtotals but hides ledger rows. */
  detail?: 'DETAILED' | 'GROUP_TOTALS';
  comparative?: boolean;
  prior?: TrialBalanceResponse | null;
  priorLoading?: boolean;
  priorError?: string;
  onOpenGroup?: (group: TrialBalanceGroup) => void;
  onOpenAccount?: (account: TrialBalanceAccount) => void;
}> = ({
  data,
  detail = 'DETAILED',
  comparative = false,
  prior = null,
  priorLoading = false,
  priorError = '',
  onOpenGroup,
  onOpenAccount,
}) => {
  const groups = data.groups || [];
  const priorWindow = precedingEqualWindow(data.from, data.to);
  const rows = groups.length > 0
    ? groups.flatMap((group) =>
        toGroupRows(group, 0, detail === 'DETAILED', onOpenGroup, onOpenAccount)
      )
    : data.accounts.map((account) => toRow(account, 0, onOpenAccount));

  return (
    <div className="space-y-3">
      {comparative && (
        <ComparativePanel
          title="Comparative trial balance"
          currentLabel={`${data.from ? formatDualDate(data.from) : 'From inception'} → ${formatDualDate(data.to)}`}
          priorLabel={priorWindow ? `${formatDualDate(priorWindow.from)} → ${formatDualDate(priorWindow.to)}` : null}
          rows={trialBalanceComparisonRows(data, prior, detail === 'DETAILED')}
          note="Balances are closing debit minus closing credit per group and sub-group. Prior figures use the equal-length period ending the day before the current period start; a group absent from the prior chart contributes zero."
          loading={priorLoading}
          error={priorError}
        />
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
        <p className="border-b border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
          Debits must equal credits in every column.{' '}
          {detail === 'GROUP_TOTALS'
            ? 'Only group and sub-group subtotals are shown.'
            : 'Group and sub-group rows are subtotals.'}
        </p>
        <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300">
              <tr>
                <th className="px-2.5 py-1.5">Code</th>
                <th className="px-2.5 py-1.5">Account / group</th>
                <th className="px-2.5 py-1.5 text-right">Opening Dr</th>
                <th className="px-2.5 py-1.5 text-right">Opening Cr</th>
                <th className="px-2.5 py-1.5 text-right">Period Dr</th>
                <th className="px-2.5 py-1.5 text-right">Period Cr</th>
                <th className="px-2.5 py-1.5 text-right">Closing Dr</th>
                <th className="px-2.5 py-1.5 text-right">Closing Cr</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-medium dark:divide-slate-800/60">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                    No posted journal lines fall in this period for the selected branch.
                  </td>
                </tr>
              ) : (
                rows
              )}
            </tbody>
            <tfoot className="border-t border-slate-200 bg-slate-100 text-xs font-bold text-slate-800 dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-200">
              <tr>
                <td colSpan={2} className="px-2.5 py-1.5 text-right uppercase tracking-wider">Totals</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(data.totals.openingDebit)}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(data.totals.openingCredit)}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(data.totals.periodDebit)}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(data.totals.periodCredit)}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(data.totals.closingDebit)}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(data.totals.closingCredit)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <ControlAgreementTable controls={data.controls} reconciled={data.controlsReconciled} />
    </div>
  );
};

const ControlAgreementTable: React.FC<{ controls: ControlAgreement[]; reconciled: boolean }> = ({
  controls,
  reconciled,
}) => (
  <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
      <div>
        <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200">Control accounts</h3>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          General-ledger balance against the party or branch subledger.
        </p>
      </div>
      <StatusPill ok={reconciled} okLabel="All reconciled" badLabel="Difference found" />
    </div>
    <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className="border-b border-slate-200 bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300">
          <tr>
            <th className="px-2.5 py-1.5">Account</th>
            <th className="px-2.5 py-1.5">Subledger</th>
            <th className="px-2.5 py-1.5 text-right">GL balance</th>
            <th className="px-2.5 py-1.5 text-right">Subledger balance</th>
            <th className="px-2.5 py-1.5 text-right">Difference</th>
            <th className="px-2.5 py-1.5 text-center">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 font-medium dark:divide-slate-800/60">
          {controls.length === 0 ? (
            <tr>
              <td colSpan={6} className="px-3 py-4 text-center text-slate-400">
                No control account has a posted balance for this scope.
              </td>
            </tr>
          ) : (
            controls.map((control) => (
              <tr key={control.accountId} className="text-slate-800 dark:text-slate-300">
                <td className="px-2.5 py-1.5 font-bold">
                  <span className="mr-2 font-mono text-[11px] text-slate-400">{control.code}</span>
                  {control.name}
                </td>
                <td className="px-2.5 py-1.5 text-slate-500 dark:text-slate-400">{control.subledgerType}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(control.glBalance)}</td>
                <td className="px-2.5 py-1.5 text-right font-mono">{money(control.subledgerBalance)}</td>
                <td className={`px-2.5 py-1.5 text-right font-mono ${Math.abs(control.difference) >= 0.005 ? 'text-rose-600 dark:text-rose-400' : ''}`}>
                  {money(control.difference)}
                </td>
                <td className="px-2.5 py-1.5 text-center">
                  <StatusPill ok={control.status === 'RECONCILED'} okLabel="Reconciled" badLabel="Difference" />
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  </div>
);
