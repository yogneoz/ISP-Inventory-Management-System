import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  BsMonthRow,
  ReportingWindow,
  ReportingWindowPayload,
} from '../../../../shared/bsReporting';
import { BsPeriodPicker } from '../common/BsPeriodPicker';
import {
  periodSelectionParams,
  periodSelectionWindow,
  type PeriodSelection,
} from '../../utils/periodSelection';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { PageHeader } from '../common/PageHeader';
import { FilterCard } from '../common/FilterCard';
import type { Branch, User } from '../../types';
import { localTodayAD } from '../../utils/localDate';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { invalidateReportCache } from '../../utils/reportCache';
import { filterLabelClass } from '../../components/common/styleConstants';
import {
  getScopedBranches,
  hasGlobalBranchScope,
  isOperationAllowed,
} from '../../utils/permissions';
import {
  PeriodRangeField,
  usePeriodRangeFilter,
  type PeriodRange,
} from '../common/PeriodRangeField';
import { useTabActive } from '../common/KeepMounted';
import { useFiscalYearScope } from '../../hooks/useFiscalYearScope';
import type { NavTab } from '../layout/Sidebar';
import {
  readReportFilterUrl,
  resolveBranchParam,
  syncReportFilterUrl,
} from '../../utils/reportFilterUrl';

export interface AccountingScope {
  allowed: boolean;
  canSeeAllBranches: boolean;
  scopedBranches: Branch[];
  /** The branch the figures on screen were read for. */
  branchId: string;
  setBranchId: (id: string) => void;
  /**
   * The period the figures on screen were read for. `fromDate` is empty for a
   * from-inception read; `asOfDate` is the range end.
   */
  asOfDate: string;
  fromDate: string;
  /** The range being edited. Choosing dates never loads anything by itself. */
  draft: PeriodRange;
  setDraftFrom: (date: string) => void;
  setDraftTo: (date: string) => void;
  /** Adopt the draft range: the only path from a date edit to a request. */
  applyPeriod: () => void;
  /** The draft differs from the range the screen shows. */
  periodPending: boolean;
  /** Applied query for reads that take only an as-of date. */
  query: { branchId?: string; to: string };
  /**
   * Applied query for reads that take an optional period start. A BS preset
   * replaces `from`/`to` with the canonical BS parameter — the server refuses
   * a request that names both periods.
   */
  rangeQuery: {
    branchId?: string;
    from?: string;
    to?: string;
    calendar?: 'AD' | 'BS';
    bsMonth?: string;
    bsQuarter?: string;
    bsFiscalYear?: string;
  };
  /**
   * Applied query for a point-in-time read. The statutory balance sheet is "as
   * of" a date and refuses `from` outright, so a plain range sends its end
   * alone; a BS preset still sends its canonical selector, which the endpoint
   * resolves to the end of that window.
   */
  asOfQuery: {
    branchId?: string;
    to?: string;
    calendar?: 'AD' | 'BS';
    bsMonth?: string;
    bsQuarter?: string;
    bsFiscalYear?: string;
  };
  /** Company-wide dual-date switch; false is an international tenant. */
  dualDateEnabled: boolean;
  /** The seeded BS months the picker offers (empty for an AD-only tenant). */
  bsMonths: BsMonthRow[];
  /** The header's fiscal year in `bs_months` spelling (`2082-83`). */
  bsFiscalYear: string;
  /** The applied BS preset, or null for a plain AD range. */
  selection: PeriodSelection | null;
  selectBsPeriod: (next: PeriodSelection) => void;
  /** The applied BS selection resolved to its AD bounds, for display. */
  selectionWindow: ReportingWindow | null;
}

export interface AccountingScopeOptions {
  defaultFrom?: string;
  tab?: string;
  /** company_profile.dual_date_enabled: false hides every BS control. */
  dualDateEnabled?: boolean;
  /** The seeded BS month dimension; empty keeps the presets off screen. */
  bsMonths?: BsMonthRow[];
}

const NO_BS_MONTHS: BsMonthRow[] = [];

export interface AccountingScreenProps {
  dateMode: 'BS' | 'AD';
  fiscalYearStartAD?: string;
  /** The signed-in account; the ledger read is gated by `gl-view`. */
  currentUser?: User | null;
}

/**
 * Branch/period scope for one accounting register. Branch changes apply at
 * once; a date change waits for `applyPeriod`, so the screens that render the
 * range cannot fetch a half-selected one.
 */
/** The scope a shared link arrived with (empty on a fresh visit). */
const urlScope = () =>
  readReportFilterUrl(typeof window === 'undefined' ? '' : window.location.search);

/** `branch` may name either the id or the short code a person writes. */
const branchParamId = (value: string, branches: readonly Branch[], allowAll: boolean): string => {
  if (!value) return '';
  if (allowAll && value.trim().toUpperCase() === 'ALL') return 'ALL';
  return resolveBranchParam(value, branches);
};

export function useAccountingScope(
  branches: Branch[],
  currentUser?: User | null,
  options: AccountingScopeOptions = {}
): AccountingScope {
  // The header bar's fiscal year is the default period for every register.
  // A screen may still pass its own opening date (a statement that starts at
  // the year boundary), but it no longer has to: the controller supplies one.
  const fiscalYearScope = useFiscalYearScope();
  const defaultFrom = options.defaultFrom || fiscalYearScope.defaultFrom;
  const defaultTo = fiscalYearScope.defaultTo;
  const dualDateEnabled = options.dualDateEnabled === true;
  const bsMonths = options.bsMonths ?? NO_BS_MONTHS;
  const scopedBranches = useMemo(
    () => getScopedBranches(currentUser, branches),
    [branches, currentUser]
  );
  const canSeeAllBranches = hasGlobalBranchScope(currentUser);
  // The branch this account opens on when the link says nothing.
  const defaultBranchId = useMemo(() => {
    if (canSeeAllBranches) return 'ALL';
    if (currentUser?.branchId && currentUser.branchId !== 'ALL') return currentUser.branchId;
    return scopedBranches[0]?.id || '';
  }, [canSeeAllBranches, currentUser?.branchId, scopedBranches]);
  const todayAD = useMemo(() => localTodayAD(), []);
  /**
   * Only the VISIBLE register owns the address bar. Every accounting tab stays
   * mounted for the session, so without this guard each hidden register would
   * write its own scope over the one on screen and the URL would flip on every
   * tab switch.
   */
  const active = useTabActive((options.tab || '') as unknown as NavTab);

  const [branchId, setBranchId] = useState(
    () => branchParamId(urlScope().branchId, scopedBranches, canSeeAllBranches) || defaultBranchId
  );
  const range = usePeriodRangeFilter(
    {
      from: urlScope().fromDate || defaultFrom,
      to: urlScope().toDate || defaultTo,
    },
    { requireEnd: true }
  );

  /**
   * The applied BS preset, if any. There is deliberately no calendar state
   * here: the BS/AD switch is the header's (`SessionContext.dateMode`), and a
   * register that drew a second one only moved its own date fields.
   */
  const [selection, setSelection] = useState<PeriodSelection | null>(null);
  const { applyNow: applyRangeNow, apply: applyRange } = range;

  /**
   * A BS preset is resolved here through the SAME pure rule the server applies,
   * and its AD bounds are written into the range so the date fields and the
   * "showing …" line keep telling the truth. The request carries the selection
   * itself (`bsMonth`/`bsQuarter`/`bsFiscalYear`), never the bounds too.
   */
  const selectBsPeriod = useCallback(
    (next: PeriodSelection) => {
      const resolved = periodSelectionWindow(next, bsMonths);
      if (!resolved) return;
      setSelection(next);
      applyRangeNow({ from: resolved.adFrom, to: resolved.adTo });
    },
    [applyRangeNow, bsMonths]
  );

  /** A hand-typed range is an AD range: applying it replaces any BS preset. */
  const applyPeriod = useCallback(() => {
    applyRange();
    setSelection(null);
  }, [applyRange]);

  /**
   * A register that becomes visible adopts the scope the link carries, so
   * switching from Profit & Loss to Trial Balance compares the same branch and
   * period instead of silently changing both. A bare URL (a fresh visit, or
   * every filter cleared) leaves each screen on its own defaults.
   */
  useEffect(() => {
    if (!active) return;
    const fromUrl = urlScope();
    if (!fromUrl.branchId && !fromUrl.fromDate && !fromUrl.toDate) return;
    const nextBranch = fromUrl.branchId
      ? branchParamId(fromUrl.branchId, scopedBranches, canSeeAllBranches)
      : '';
    if (nextBranch && nextBranch !== branchId) setBranchId(nextBranch);
    // An absent start means inception (the one meaning it has on every
    // screen); an absent end keeps this screen's own date rather than reading
    // an old link as "today".
    const nextFrom = fromUrl.fromDate;
    const nextTo = fromUrl.toDate || todayAD;
    if (nextFrom !== range.from || nextTo !== range.to) {
      range.applyNow({ from: nextFrom, to: nextTo });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    const allowed = canSeeAllBranches
      ? ['ALL', ...scopedBranches.map((branch) => branch.id)]
      : scopedBranches.map((branch) => branch.id);
    if (!allowed.includes(branchId)) setBranchId(allowed[0] || '');
  }, [branchId, canSeeAllBranches, scopedBranches]);

  // The fiscal-year start arrives with the bootstrap payload. Seed it as the
  // opening point when the caller asks for one, without overwriting a range the
  // operator has already chosen or cleared.
  useEffect(() => {
    if (defaultFrom) range.seedFrom(defaultFrom);
  }, [defaultFrom, range.seedFrom]);

  // Switching the fiscal year in the header is a scope change, not a hint: the
  // register moves to that year's window and drops any month/quarter preset
  // from the previous year, which would otherwise name a period it no longer
  // offers. The first render is skipped so a shared link keeps its own range.
  const fiscalYearId = fiscalYearScope.fiscalYear?.id || '';
  const lastFiscalYearId = useRef(fiscalYearId);
  useEffect(() => {
    if (lastFiscalYearId.current === fiscalYearId) return;
    lastFiscalYearId.current = fiscalYearId;
    if (!fiscalYearId || !defaultFrom || !defaultTo) return;
    setSelection(null);
    applyRangeNow({ from: defaultFrom, to: defaultTo });
  }, [fiscalYearId, defaultFrom, defaultTo, applyRangeNow]);

  // Publish the APPLIED scope. The period is written as it stands — "from"
  // empty means inception on every screen, and "to" is the as-of date the
  // report is about — because a param omitted as "this screen's default" reads
  // back differently on a screen whose default differs (Balance Sheet starts at
  // the fiscal-year start, Profit & Loss at inception). Only the branch is
  // omitted at its default, which is the same function of the account
  // everywhere.
  useEffect(() => {
    if (!active) return;
    syncReportFilterUrl({
      branchId: branchId === defaultBranchId ? '' : branchId,
      fromDate: range.from,
      toDate: range.to,
      sourceType: '',
      query: '',
    });
  }, [active, branchId, defaultBranchId, range.from, range.to]);

  const query = useMemo(
    () => ({ branchId: branchId === 'ALL' ? undefined : branchId, to: range.to }),
    [branchId, range.to]
  );
  const rangeQuery = useMemo(
    () =>
      ({
        branchId: branchId === 'ALL' ? undefined : branchId,
        ...(selection
          ? periodSelectionParams(selection)
          : {
              ...(range.from ? { from: range.from } : {}),
              to: range.to,
            }),
      }) as AccountingScope['rangeQuery'],
    [branchId, selection, range.from, range.to]
  );

  const asOfQuery = useMemo(
    () =>
      ({
        branchId: branchId === 'ALL' ? undefined : branchId,
        ...(selection ? periodSelectionParams(selection) : { to: range.to }),
      }) as AccountingScope['asOfQuery'],
    [branchId, selection, range.to]
  );

  const selectionWindow = useMemo(
    () => (selection ? periodSelectionWindow(selection, bsMonths) : null),
    [selection, bsMonths]
  );

  return {
    allowed: isOperationAllowed('gl-view', currentUser?.role),
    canSeeAllBranches,
    scopedBranches,
    branchId,
    setBranchId,
    asOfDate: range.to,
    fromDate: range.from,
    draft: range.draft,
    setDraftFrom: range.setFrom,
    setDraftTo: range.setTo,
    applyPeriod,
    periodPending: range.pending,
    query,
    rangeQuery,
    asOfQuery,
    dualDateEnabled,
    bsMonths,
    bsFiscalYear: fiscalYearScope.bsFiscalYear,
    selection,
    selectBsPeriod,
    selectionWindow,
  };
}

export const RegisterEmpty: React.FC<{ message: string }> = ({ message }) => (
  <div className="rounded-xl border border-slate-200 bg-white px-4 py-6 text-center text-xs text-slate-400 dark:border-slate-800 dark:bg-slate-900/40">
    {message}
  </div>
);

/**
 * Page chrome shared by the accounting registers: permission refusal, header
 * with refresh, one branch + period filter, and the body.
 *
 * The filter row is the SAME FilterCard every other register uses, so an
 * accounting screen and an inventory ledger put their controls on one baseline
 * and look like one product. The branch/period controls are its inline fields;
 * the "Showing … as of …" line and the read status are its footnote, so the
 * screen does not spend a second bordered card saying what it is showing —
 * that height belongs to the data.
 *
 * The filter row and the status line keep a fixed height whether a request is
 * running, finished or failed. Nothing is inserted above the body while
 * loading, so refreshing a register never pushes its figures down, and the body
 * keeps a minimum height so the first load does not collapse the page.
 */
export const AccountingRegisterShell: React.FC<{
  title: string;
  description: string;
  icon: React.ReactNode;
  /** Lower-case register name used in the loading line. */
  registerName: string;
  scope: AccountingScope;
  dateMode: 'BS' | 'AD';
  /** Consolidated screens show every branch as a table column. */
  hideBranchSelector?: boolean;
  /** Replaces the default showing-branch/period sentence. */
  scopeNote?: React.ReactNode;
  /**
   * The `window` the server resolved the figures with. When present it names
   * the period the screen is showing (BS label plus the AD days the query
   * filtered) instead of re-deriving one from the date fields.
   */
  periodWindow?: ReportingWindowPayload | null;
  /** Optional screen-specific actions rendered beside Refresh. */
  headerActions?: React.ReactNode;
  /** Register figures rendered on the filter card, under its status line. */
  summary?: React.ReactNode;
  /** Marks the whole register as the print document and hides screen chrome. */
  printable?: boolean;
  loading: boolean;
  error: string;
  onRefresh: () => void;
  onRetry: () => void;
  children: React.ReactNode;
}> = ({
  title,
  description,
  icon,
  registerName,
  scope,
  dateMode,
  hideBranchSelector = false,
  scopeNote,
  periodWindow = null,
  headerActions,
  summary,
  printable = false,
  loading,
  error,
  onRefresh,
  onRetry,
  children,
}) => {
  const branchSelectId = useId();
  const {
    allowed,
    canSeeAllBranches,
    scopedBranches,
    branchId,
    setBranchId,
    asOfDate,
    fromDate,
    draft,
    setDraftFrom,
    setDraftTo,
    applyPeriod,
    periodPending,
    dualDateEnabled,
    bsMonths,
    bsFiscalYear,
    selection,
    selectBsPeriod,
    selectionWindow,
  } = scope;

  // The picker shows the applied BS selection, or the AD range being edited.
  const pickerSelection: PeriodSelection = selection || {
    kind: 'AD',
    from: fromDate,
    to: asOfDate,
  };

  const branchLabel =
    branchId === 'ALL'
      ? 'all branches (company level)'
      : scopedBranches.find((branch) => branch.id === branchId)?.name || branchId;

  if (!allowed) {
    return (
      <div className="space-y-4">
        <PageHeader title={title} description={description} icon={icon} />
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-bold">Access refused</p>
            <p className="text-xs leading-5">
              Your account does not have the <span className="font-mono">gl-view</span> permission,
              so the ledger registers cannot be opened. Ask an administrator for access.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`space-y-2 ${printable ? 'printable-document' : ''}`}>
      <PageHeader
        title={title}
        description={description}
        icon={icon}
        actions={
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            {headerActions}
            <button
              type="button"
              onClick={() => {
                invalidateReportCache();
                onRefresh();
              }}
              disabled={loading}
              className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-slate-400 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
      />

      <FilterCard
        summary={summary}
        className={printable ? 'print:hidden' : undefined}
        filterChildren={
          <>
            {!hideBranchSelector && (
              <div className="w-full sm:w-64">
                <label htmlFor={branchSelectId} className={filterLabelClass}>
                  Branch
                </label>
                <select
                  id={branchSelectId}
                  aria-label="Accounting branch"
                  value={branchId}
                  onChange={(event) => setBranchId(event.target.value)}
                  className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                >
                  {canSeeAllBranches && <option value="ALL">All Branches (company level)</option>}
                  {scopedBranches.map((branch) => (
                    <option key={branch.id} value={branch.id}>
                      {branch.code} · {branch.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {dualDateEnabled && bsMonths.length > 0 && (
              <BsPeriodPicker
                enabled
                months={bsMonths}
                fiscalYear={bsFiscalYear}
                selection={pickerSelection}
                onSelect={selectBsPeriod}
              />
            )}
            <PeriodRangeField
              mode={dateMode}
              from={draft.from}
              to={draft.to}
              onChange={(next) => {
                setDraftFrom(next.from);
                setDraftTo(next.to);
              }}
              onApply={applyPeriod}
              pending={periodPending}
            />
          </>
        }
        footnote={
          <div role="status" aria-live="polite" className="flex items-center justify-between gap-3">
            <span className="truncate">
              {scopeNote ||
                (periodWindow ? (
                  <>
                    Showing {branchLabel} ·{' '}
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      {periodWindow.label}
                    </span>
                    {periodWindow.label.includes('→') ? (
                      // An AD window's label already IS its bounds, so printing
                      // them again read as "2026-07-17 → 2026-12-05 · 2026-07-17
                      // → 2026-12-05 AD" with a dangling separator between.
                      ' AD'
                    ) : (
                      <>
                        {periodWindow.bsRangeLabel && periodWindow.bsRangeLabel !== periodWindow.label
                          ? ` · ${periodWindow.bsRangeLabel}`
                          : ''}
                        {' · '}
                        <span className="tabular-nums text-slate-600 dark:text-slate-300">
                          {periodWindow.fromAd} → {periodWindow.toAd} AD
                        </span>
                      </>
                    )}
                    .
                  </>
                ) : (
                <>
                  Showing {branchLabel}{' '}
                  {fromDate ? (
                    <>
                      from{' '}
                      <span className="font-semibold text-slate-700 dark:text-slate-200">
                        {formatDualDate(fromDate, dateMode)}
                      </span>{' '}
                      to{' '}
                    </>
                  ) : (
                    <>as of </>
                  )}
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    {formatDualDate(asOfDate, dateMode)}
                  </span>
                  {selectionWindow && (
                    <span
                      data-bs-period={selectionWindow.label}
                      className="ml-1 rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300"
                    >
                      {selectionWindow.label}
                    </span>
                  )}
                  .
                </>
                ))}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {error ? (
                <>
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-500" aria-hidden />
                  <span className="max-w-[26rem] truncate text-rose-700 dark:text-rose-300" title={error}>
                    {error}
                  </span>
                  <button
                    type="button"
                    onClick={onRetry}
                    className="rounded-md border border-rose-300 px-1.5 py-0.5 text-[11px] font-bold text-rose-700 hover:bg-rose-100 dark:border-rose-500/40 dark:text-rose-300 dark:hover:bg-rose-900/40"
                  >
                    Retry
                  </button>
                </>
              ) : loading ? (
                <>
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  Loading {registerName}…
                </>
              ) : null}
            </span>
          </div>
        }
      />

      <div className={`min-h-[16rem] ${printable ? 'print:min-h-0' : ''}`}>{children}</div>
    </div>
  );
};

/**
 * The page the item-level analysis registers print on.
 *
 * Both registers share this one definition so they cannot drift apart: the
 * pivots are too wide for a portrait sheet, and a printer's non-printable
 * edge must not shave the outer value column.
 */
export const ANALYSIS_PRINT_PAGE_CSS =
  '@media print { @page { size: A4 landscape; margin: 10mm; } }';

/** Emits the shared analysis page rule only while its tab is on screen. */
export const AnalysisPrintPage: React.FC<{ visible: boolean }> = ({ visible }) =>
  visible ? <style>{ANALYSIS_PRINT_PAGE_CSS}</style> : null;
