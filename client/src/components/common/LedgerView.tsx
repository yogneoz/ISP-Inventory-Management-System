/**
 * Shared party sub-ledger view — the presentational half of the two finance
 * ledgers (Customer Ledger & Receivables, Vendor Ledger & Payments).
 *
 * The two screens are the same document with different vocabulary: same
 * filter card, same four score cards, same seven-column table with an opening
 * row and a closing row, same CSV export. Only the words, the icon, the color
 * direction (a receivable is good when it is positive, a payable is not) and
 * the party picker differ, so this file owns the markup and every screen
 * supplies its own vocabulary through a small config.
 *
 * Ownership split (deliberate):
 *   - the SCREEN owns the request: party selection, the AD range, the branch
 *     filter, the `api.*` call, `useActivationKey` and the fetch effect. That
 *     keeps each screen's server surface pinned where the register-refresh
 *     guards look for it, and keeps refetch-on-reactivation screen-local.
 *   - this VIEW owns the DOM: header chrome, filter card, error banner, score
 *     cards, table, empty state and the CSV export.
 *
 * Lives under components/common (not features/finance) on purpose: it is not a
 * screen, so it must stay out of the screen-count and screen-surface tables.
 */
import React from 'react';
import { Search, Download, RefreshCw, Wallet, Loader2 } from 'lucide-react';
import { FilterCard } from './FilterCard';
import { PeriodRangeField } from './PeriodRangeField';
import { BsPeriodPicker } from './BsPeriodPicker';
import type { RegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { StatCardTone } from './StatCard';
import { StatementLoadingPlaceholder } from './StatementLoadingPlaceholder';
import { KpiStrip, KPI_TONE_TEXT } from './KpiStrip';
import { formatNumber } from '../../utils/nprFormat';
import { exportToCSV, CSVColumn } from '../../utils/exportUtils';
import type { Branch } from '../../types';
import { filterLabelClass } from './styleConstants';

/** One posted line of a party sub-ledger. */
export interface SubLedgerLine {
  id: string;
  documentNumber: string;
  dateAD: string;
  dateBS: string;
  type: 'INVOICE' | 'PAYMENT' | 'RETURN' | 'OPENING' | 'ADJUSTMENT';
  notes?: string | null;
  paymentMethod?: string;
  debit: number;
  credit: number;
  balance: number;
}

/** The API payload both ledgers return, normalized to one party-agnostic shape. */
export interface SubLedgerData {
  /** Party display name (customer or supplier). */
  partyName: string;
  /** Optional secondary identifier rendered beside the name (customer code). */
  partyCode?: string;
  openingBalance: number;
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  ledger: SubLedgerLine[];
  /** Account-level proof that the party subledger equals the AR/AP control. */
  windowLabel?: string;
  tieOut?: {
    partyBalance: number;
    controlBalance: number;
    subledgerBalance: number;
    difference: number;
    status: 'RECONCILED' | 'DIFFERENCE';
    controlAccountCode: string;
    controlAccountName: string;
  };
}

export interface LedgerFilters {
  fromAd: string;
  toAd: string;
  branchId: string;
}

/** Pill shown in the Type column for one line kind. */
export interface LedgerBadge {
  label: string;
  className: string;
  Icon: React.ComponentType<{ className?: string }>;
}

/**
 * Per-screen color direction. StatCard tones tint the score cards; the
 * `*Cell` classes tint the table cells. A vendor ledger is the mirror image of
 * a customer ledger (positive = payable = rose), hence the per-screen values.
 */
export interface LedgerTones {
  opening: { positive: StatCardTone; negative: StatCardTone };
  debit: StatCardTone;
  credit: StatCardTone;
  closing: { positive: StatCardTone; negative: StatCardTone };
  debitCell: string;
  creditCell: string;
  balancePositive: string;
  balanceNeutral: string;
}

export interface LedgerScoreCard {
  label: string;
  value: number;
  tone: StatCardTone;
}

export interface LedgerViewProps {
  title: string;
  subtitle: string;
  /** Filter/column vocabulary, e.g. 'Customer' | 'Supplier'. */
  partyLabel: string;
  /** Rows for the built-in native select. Omit when `partySelector` is supplied. */
  parties?: Array<{ id: string; label: string }>;
  /**
   * Optional searchable party control (e.g. CustomerPicker). Replaces the
   * native select for directories too large to render as <option>s.
   */
  partySelector?: React.ReactNode;
  selectedPartyId: string;
  onSelectParty: (partyId: string) => void;
  branches: Branch[];
  filters: LedgerFilters;
  /** Shared period controller: BS presets, header-year default and draft range. */
  period?: RegisterPeriodFilter;
  onFilterChange: (patch: Partial<LedgerFilters>) => void;
  /** Runs the screen's own fetch with the screen's current filters. */
  onLoad: () => void;
  /** Optional screen-specific action beside Refresh (e.g. Receive Payment). */
  headerActions?: React.ReactNode;
  /** Optional cursor footer, rendered outside the table's data state. */
  footer?: React.ReactNode;
  /**
   * Optional complete-statement export source. When supplied, the CSV action
   * ignores the rows loaded by the pager and reads this snapshot instead.
   */
  fetchExport?: () => Promise<SubLedgerData>;
  loading: boolean;
  error: string;
  data: SubLedgerData | null;
  dateMode: 'BS' | 'AD';
  /** Page icon shown in the header. */
  headerIcon: React.ComponentType<{ className?: string }>;
  /** Party icon shown beside the loaded party's name. */
  partyIcon: React.ComponentType<{ className?: string }>;
  /** The four score cards, in render order. */
  scoreCards: (data: SubLedgerData) => LedgerScoreCard[];
  tones: LedgerTones;
  columns: { debit: string; credit: string };
  badges: Record<SubLedgerLine['type'], LedgerBadge>;
  /** Label of the final totals row, e.g. 'Receivable (Closing Balance)'. */
  closingLabel: string;
  /** CSV filename prefix; the party name is appended at export time. */
  exportFilenamePrefix: string;
  exportColumns: CSVColumn<Record<string, any>>[];
  /** Shown before the first successful load. Omit for no empty-state panel. */
  emptyPrompt?: string;
}

/**
 * The export row keys are shared by every screen; a screen only changes the
 * column LABELS, so the generated file keeps its wording while the row shape
 * lives here.
 */
const EXPORT_COLUMN_KEYS = {
  dateAD: 'DateAD',
  dateBS: 'DateBS',
  documentNumber: 'Document No',
  type: 'Type',
  debit: 'Debit',
  credit: 'Credit',
  balance: 'Running Balance',
  notes: 'Notes',
} as const;

/** Columns after the date pair, in file order. */
const EXPORT_TAIL_KEYS = [
  'documentNumber',
  'type',
  'debit',
  'credit',
  'balance',
  'notes',
] as const;

/** Labels a screen may override; `date` names both halves of the date pair. */
export type LedgerExportLabels = Partial<
  Record<keyof typeof EXPORT_COLUMN_KEYS | 'date', string>
>;

/** The export column labels every ledger shares. Both halves of the business
 *  date are always exported — the AD value as stored and the BS value derived
 *  from the calendar — with `dateMode` only deciding which one leads. */
export function ledgerExportColumns(
  labels: LedgerExportLabels,
  dateMode: 'BS' | 'AD'
): CSVColumn<Record<string, any>>[] {
  const dateColumn = (kind: 'AD' | 'BS'): CSVColumn<Record<string, any>> => ({
    key: kind === 'AD' ? EXPORT_COLUMN_KEYS.dateAD : EXPORT_COLUMN_KEYS.dateBS,
    label: `${labels.date ?? 'Date'} (${kind})`,
  });
  const dateColumns =
    dateMode === 'BS' ? [dateColumn('BS'), dateColumn('AD')] : [dateColumn('AD'), dateColumn('BS')];
  return [
    ...dateColumns,
    ...EXPORT_TAIL_KEYS.map((key) => ({
      key: EXPORT_COLUMN_KEYS[key],
      label: labels[key] ?? EXPORT_COLUMN_KEYS[key],
    })),
  ];
}

/** The exact row projection shared by the table's CSV export and tests. */
export function ledgerExportRows(data: SubLedgerData): Record<string, any>[] {
  return data.ledger.map((line) => ({
    [EXPORT_COLUMN_KEYS.dateAD]: line.dateAD,
    [EXPORT_COLUMN_KEYS.dateBS]: line.dateBS,
    [EXPORT_COLUMN_KEYS.documentNumber]: line.documentNumber,
    [EXPORT_COLUMN_KEYS.type]: line.type,
    [EXPORT_COLUMN_KEYS.debit]: line.debit,
    [EXPORT_COLUMN_KEYS.credit]: line.credit,
    [EXPORT_COLUMN_KEYS.balance]: line.balance,
    [EXPORT_COLUMN_KEYS.notes]: line.notes || '',
  }));
}

export const LedgerView: React.FC<LedgerViewProps> = ({
  title,
  subtitle,
  partyLabel,
  parties = [],
  partySelector,
  selectedPartyId,
  onSelectParty,
  branches,
  filters,
  period,
  onFilterChange,
  onLoad,
  headerActions,
  footer,
  fetchExport,
  loading,
  error,
  data,
  dateMode,
  headerIcon: HeaderIcon,
  partyIcon: PartyIcon,
  scoreCards,
  tones,
  columns,
  badges,
  closingLabel,
  exportFilenamePrefix,
  exportColumns,
  emptyPrompt,
}) => {
  const [exporting, setExporting] = React.useState(false);
  const [exportError, setExportError] = React.useState('');

  const handleExport = async () => {
    if (!data || !selectedPartyId) return;
    setExportError('');
    setExporting(true);
    try {
      // A paged statement must export its complete filtered history. The
      // explicit export read is independent of how many pages are on screen;
      // the file is written only after that whole response has arrived.
      const snapshot = fetchExport ? await fetchExport() : data;
      const rows = ledgerExportRows(snapshot);
      if (rows.length === 0) {
        setExportError(
          'No statement entries matched these filters. No file was written. Retry after changing or clearing the filters.'
        );
        return;
      }
      const filename = `${exportFilenamePrefix}${snapshot.partyName.replace(/\s+/g, '_')}`;
      if (fetchExport) {
        // No volatile export-time header: the same statement and filters must
        // produce byte-identical files regardless of when the export is run.
        exportToCSV({
          filename,
          data: rows,
          columns: exportColumns as CSVColumn<Record<string, any>>[],
          includeMetadataHeader: false,
        });
      } else {
        exportToCSV(filename, rows, exportColumns);
      }
    } catch (err: any) {
      setExportError(
        `${err?.message || 'The complete statement could not be loaded.'} No file was written. Retry when the connection is available.`
      );
    } finally {
      setExporting(false);
    }
  };

  const loadDisabled = !selectedPartyId || loading;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <HeaderIcon className="h-6 w-6 text-indigo-600 dark:text-indigo-400" />
            {title}
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{subtitle}</p>
        </div>
        <div className="flex items-center gap-2">
          {headerActions}
          <button
            type="button"
            onClick={onLoad}
            disabled={loadDisabled}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-sm font-medium transition"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Loading...' : 'Refresh'}
          </button>
          <button
            type="button"
            onClick={() => { void handleExport(); }}
            disabled={exporting || !data || data.ledger.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-300 bg-white dark:border-slate-600 dark:bg-[#0f1218] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 text-sm font-medium transition"
          >
            {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {exporting ? 'Exporting...' : 'Export CSV'}
          </button>
        </div>
      </div>

      {exportError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300"
        >
          <span>{exportError}</span>
          <button
            type="button"
            onClick={() => { void handleExport(); }}
            disabled={exporting}
            className="rounded-md border border-rose-300 px-2.5 py-1 text-xs font-semibold transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-700 dark:hover:bg-rose-950"
          >
            Retry export
          </button>
        </div>
      )}

      {/* Filters — the shared compact card: party, period, branch and the
          single Load action on one baseline, so the ledger table gets the
          height a second card (or a two-row filter) used to take. */}
      <FilterCard
        filterChildren={
          <>
            {/* The party control is supplied by the screen (CustomerPicker,
                VendorPicker…), so its input height is pinned here: a picker
                that renders taller than h-8 would lift its caption off the
                row and break the one-line filter card. */}
            <div className="w-full sm:w-64 [&_input]:h-8">
              <span className={filterLabelClass}>{partyLabel}</span>
              {partySelector ?? (
                <select
                  aria-label={partyLabel}
                  value={selectedPartyId}
                  onChange={(e) => onSelectParty(e.target.value)}
                  className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                >
                  <option value="">Select {partyLabel.toLowerCase()}...</option>
                  {parties.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
              )}
            </div>
            <PeriodRangeField
              from={period ? period.draft.from : filters.fromAd}
              to={period ? period.draft.to : filters.toAd}
              onChange={(range) => {
                if (period) {
                  period.setFrom(range.from);
                  period.setTo(range.to);
                } else {
                  onFilterChange({ fromAd: range.from, toAd: range.to });
                }
              }}
              label="Period"
              startAriaLabel="Ledger from"
              endAriaLabel="Ledger to"
              requireEnd={false}
              pending={period?.pending}
              mode={dateMode}
            />
            {period && (
              <BsPeriodPicker
                enabled={period.dualDateEnabled}
                months={period.bsMonths}
                fiscalYear={period.bsFiscalYear}
                selection={period.pickerSelection}
                onSelect={period.selectBsPeriod}
              />
            )}
            <div className="w-full sm:w-48">
              <label htmlFor="ledger-branch-filter" className={filterLabelClass}>Branch</label>
              <select
                id="ledger-branch-filter"
                aria-label="Ledger branch"
                value={filters.branchId}
                onChange={(e) => onFilterChange({ branchId: e.target.value })}
                className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white"
              >
                <option value="ALL">All Branches</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={onLoad}
              disabled={loadDisabled}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white transition hover:opacity-80 disabled:opacity-40 dark:bg-white dark:text-slate-900"
            >
              <Search className="h-3.5 w-3.5" />
              Load Ledger
            </button>
          </>
        }
      />

      {error && (
        <div className="p-4 rounded-lg border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 text-sm">
          {error}
        </div>
      )}

      {/* Ledger summary + table */}
      {data && (
        <>
          {/* Summary figures — one inline bar, so the ledger table keeps the
              vertical space the old four-card row used to claim. */}
          <KpiStrip
            items={scoreCards(data).map((card) => ({
              label: card.label,
              value: formatNumber(card.value),
              tone: KPI_TONE_TEXT[card.tone],
            }))}
          />

          {data.tieOut && (
            <div className="flex flex-col gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 px-4 py-3 text-xs text-slate-600 dark:text-slate-300 md:flex-row md:items-center md:justify-between">
              <div>
                <span className="font-semibold text-slate-800 dark:text-slate-100">
                  Control tie-out · {data.tieOut.controlAccountCode} {data.tieOut.controlAccountName}
                </span>
                <span className="ml-2">
                  Party {formatNumber(data.tieOut.partyBalance)} · GL control {formatNumber(data.tieOut.controlBalance)} · All party books {formatNumber(data.tieOut.subledgerBalance)} · Difference {formatNumber(data.tieOut.difference)}
                </span>
              </div>
              <span
                className={`inline-flex w-fit items-center rounded-full px-2 py-0.5 font-semibold ${
                  data.tieOut.status === 'RECONCILED'
                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                    : 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
                }`}
              >
                {data.tieOut.status === 'RECONCILED' ? 'Reconciled' : 'Difference'}
              </span>
            </div>
          )}

          {/* Ledger table */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
              <div className="flex items-center gap-2 text-slate-900 dark:text-white font-semibold">
                <PartyIcon className="h-4 w-4 text-indigo-500" />
                {data.partyName}
                {data.partyCode && (
                  <span className="text-xs font-normal text-slate-500 dark:text-slate-400">({data.partyCode})</span>
                )}
                <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                  {data.ledger.length} entries
                  {data.windowLabel ? ` · ${data.windowLabel}` : ''}
                </span>
              </div>
            </div>
            <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-900/50 text-slate-500 dark:text-slate-400 text-xs uppercase tracking-wide">
                    <th className="px-4 py-3 text-left font-semibold">Date (AD / BS)</th>
                    <th className="px-4 py-3 text-left font-semibold">Document No</th>
                    <th className="px-4 py-3 text-left font-semibold">Type</th>
                    <th className="px-4 py-3 text-right font-semibold">{columns.debit}</th>
                    <th className="px-4 py-3 text-right font-semibold">{columns.credit}</th>
                    <th className="px-4 py-3 text-right font-semibold">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/30">
                    <td className="px-4 py-2 font-medium text-slate-600 dark:text-slate-300" colSpan={5}>Opening Balance</td>
                    <td className="px-4 py-2 text-right font-semibold text-slate-800 dark:text-slate-100">{formatNumber(data.openingBalance)}</td>
                  </tr>
                  {data.ledger.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-slate-400 dark:text-slate-500">
                        No transactions found in the selected range.
                      </td>
                    </tr>
                  )}
                  {data.ledger.map((line, idx) => {
                    const badge = badges[line.type];
                    const BadgeIcon = badge.Icon;
                    return (
                      <tr key={`${line.id}-${idx}`} className="border-t border-slate-100 dark:border-slate-700/60">
                        <td className="px-4 py-2 whitespace-nowrap text-slate-700 dark:text-slate-300">
                          <span>{dateMode === 'BS' ? line.dateBS : line.dateAD}</span>
                          <span className="block text-[10px] text-slate-400 dark:text-slate-500">
                            {dateMode === 'BS' ? line.dateAD : line.dateBS}
                          </span>
                        </td>
                        <td className="px-4 py-2 font-medium text-slate-800 dark:text-slate-100">{line.documentNumber}</td>
                        <td className="px-4 py-2">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${badge.className}`}>
                            <BadgeIcon className="h-3 w-3" /> {badge.label}
                            {line.type === 'PAYMENT' && line.paymentMethod ? ` (${line.paymentMethod})` : ''}
                          </span>
                        </td>
                        <td className={`px-4 py-2 text-right ${tones.debitCell}`}>{line.debit > 0 ? formatNumber(line.debit) : '—'}</td>
                        <td className={`px-4 py-2 text-right ${tones.creditCell}`}>{line.credit > 0 ? formatNumber(line.credit) : '—'}</td>
                        <td className={`px-4 py-2 text-right font-semibold ${line.balance > 0 ? tones.balancePositive : tones.balanceNeutral}`}>
                          {formatNumber(line.balance)}
                        </td>
                      </tr>
                    );
                  })}
                  <tr className="border-t-2 border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900/50 font-semibold">
                    <td className="px-4 py-3 text-slate-800 dark:text-slate-100" colSpan={5}>{closingLabel}</td>
                    <td className={`px-4 py-3 text-right ${data.closingBalance > 0 ? tones.balancePositive : tones.balanceNeutral}`}>
                      {formatNumber(data.closingBalance)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* `!data` keeps the placeholder off a statement that is on screen;
          `!error` keeps a failed read from showing a spinner beside its error. */}
      {loading && !data && !error && (
        <StatementLoadingPlaceholder label="statement" className="py-24" />
      )}
      {emptyPrompt && !data && !error && !loading && (
        <div className="flex flex-col items-center justify-center py-16 text-slate-400 dark:text-slate-500">
          <Wallet className="h-12 w-12 mb-3 opacity-40" />
          <p>{emptyPrompt}</p>
        </div>
      )}
      {footer}
    </div>
  );
};

export default LedgerView;
