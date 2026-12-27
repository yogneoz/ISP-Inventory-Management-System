/**
 * Finance & Accounting → Payroll Postings.
 *
 * A read-only register of POSTED and PAID payroll runs. Every figure comes from
 * the immutable run and run-line snapshots, and the linked posting/payment
 * journals are shown alongside it — each number opens the voucher it posted,
 * through the same dialog the other finance registers use. DRAFT and APPROVED runs are deliberately
 * excluded; posting and payment remain on the People & HR payroll screen and
 * the `gl-payroll-post` routes.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Download, RefreshCw, Wallet } from 'lucide-react';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import { JournalLink, VoucherDetailDialog } from '../../components/accounting/VoucherDetailDialog';
import { SearchSelect, type SearchSelectOption } from '../../components/common/SearchSelect';
import { TablePagination, useClientPagination } from '../../components/common/TablePagination';
import { filterLabelClass } from '../../components/common/styleConstants';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { useActivationKey } from '../../components/common/KeepMounted';
import { api } from '../../services/api';
import type { HrPayrollPostingRow } from '../../services/api';
import type { Branch, User } from '../../types';
import { formatNumber, getCurrencyConfig } from '../../utils/nprFormat';
import { exportToCSV } from '../../utils/exportUtils';
import {
  getScopedBranches,
  hasGlobalBranchScope,
  isOperationAllowed,
} from '../../utils/permissions';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';
import { useFiscalYearScope } from '../../hooks/useFiscalYearScope';
import {
  periodSelectionParams,
  periodSelectionWindow,
  type PeriodSelection,
} from '../../utils/periodSelection';
import type { HrPayrollPostingsQuery } from '../../services/api/hr';

interface PayrollPostingsRegisterProps {
  currentUser?: User | null;
  /** Header calendar switch: BS opens the Nepali grid, AD the native picker. */
  dateMode?: 'BS' | 'AD';
}

const PAGE_SIZE = 15;

// Flush, because the table below carries fifteen columns: padding here would
// cost the register 32 px of table width and push the journal columns into a
// horizontal scrollbar. The pager and the empty states pad themselves.
const panel =
  'overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900/40';
const errorBox =
  'flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300';

const statusBadgeClass = (status: string): string =>
  status === 'PAID'
    ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
    : 'border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-300';

export const PayrollPostingsRegister: React.FC<PayrollPostingsRegisterProps> = ({
  currentUser,
  dateMode = 'BS',
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, companyProfile } = useBootstrapData();
  // The tenant's seeded months are what the preset picker offers, and the
  // header's fiscal year is the window a fresh visit opens on.
  const calendarScope = useAccountingCalendarScope();
  const fiscalYearScope = useFiscalYearScope();
  // The two money columns carry the symbol in their headers instead of on
  // every cell: fifteen columns have to fit 1280 px, and a repeated
  // "NPR " prefix on 11 px cells cost more width than the header label.
  const currency = getCurrencyConfig().code;
  const allowed = isOperationAllowed('gl-view', currentUser?.role);
  const canSeeAll = hasGlobalBranchScope(currentUser);
  const scopedBranches = useMemo(
    () => getScopedBranches(currentUser, branches).filter((branch) => branch.active),
    [branches, currentUser]
  );
  const activationKey = useActivationKey('finance-payroll-postings');

  const branchOptions = useMemo<SearchSelectOption[]>(() => {
    const options: SearchSelectOption[] = canSeeAll
      ? [{ value: 'ALL', label: 'All branches' }]
      : [];
    for (const branch of scopedBranches) {
      options.push({ value: branch.id, label: `${branch.code} · ${branch.name}` });
    }
    return options;
  }, [canSeeAll, scopedBranches]);

  const initialBranch = () => {
    if (canSeeAll) return 'ALL';
    if (currentUser?.branchId && currentUser.branchId !== 'ALL') return currentUser.branchId;
    return scopedBranches[0]?.id || '';
  };

  const [branchId, setBranchId] = useState(initialBranch);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  // A BS preset is a selection of its own: when one is applied it IS the
  // period, because the resolver refuses a request that names both.
  const [selection, setSelection] = useState<PeriodSelection | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  // FilterCard keeps the keystroke buffer until the debounce commits it, so the
  // export re-queries with this draft instead of the applied term — otherwise a
  // search typed and exported in the same breath writes the previous result set.
  const searchDraftRef = useRef<string | null>(null);
  const [rows, setRows] = useState<HrPayrollPostingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // The journal id whose voucher is open in the shared detail dialog; the row
  // already carries it, so the register never re-derives the voucher from the
  // number on screen.
  const [detailId, setDetailId] = useState<string | null>(null);

  useEffect(() => {
    if (branchId && branchOptions.some((option) => option.value === branchId)) return;
    setBranchId(branchOptions[0]?.value || '');
  }, [branchId, branchOptions]);

  // The register is a period read: the shared resolver refuses a request with
  // no period instead of defaulting one, so a fresh visit opens on the header
  // fiscal year rather than sending an empty range and showing a refusal.
  useEffect(() => {
    if (fromDate || toDate || selection) return;
    setFromDate(fiscalYearScope.defaultFrom);
    setToDate(fiscalYearScope.defaultTo);
  }, [fromDate, toDate, selection, fiscalYearScope.defaultFrom, fiscalYearScope.defaultTo]);

  // Nothing is read until the register has a period: one date end, or none, is
  // a read of every voucher and the server refuses it.
  const periodReady = Boolean(selection) || Boolean(fromDate && toDate);

  // The applied window: a BS month, quarter or fiscal year as its one canonical
  // selector, a plain AD range as `from`/`to`. The server resolves it before
  // its SQL runs and names the window it read.
  const periodParams = (): HrPayrollPostingsQuery =>
    (selection
      ? periodSelectionParams(selection)
      : {
          ...(fromDate ? { from: fromDate } : {}),
          ...(toDate ? { to: toDate } : {}),
        }) as HrPayrollPostingsQuery;

  const load = useCallback(async () => {
    if (!allowed || !branchId || !periodReady) {
      setRows([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const next = await api.getHrPayrollPostings({
        branchId: branchId === 'ALL' ? undefined : branchId,
        ...periodParams(),
        query: searchTerm || undefined,
      });
      setRows(Array.isArray(next) ? next : next.rows || []);
    } catch (err: any) {
      setError(err?.message || 'The payroll-postings register could not be loaded.');
      setRows([]);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, branchId, fromDate, searchTerm, toDate, selection, periodReady]);

  useEffect(() => {
    if (!allowed) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, load, activationKey]);

  const pagination = useClientPagination(rows, PAGE_SIZE, [
    branchId,
    fromDate,
    selection,
    toDate,
    searchTerm,
  ]);

  /**
   * Figures for the footer, summed over every loaded run rather than the
   * visible page: the register is read for reconciliation, so the filtered set
   * has to tie out in one place. Head count is deliberately NOT summed — the
   * same people appear in every run, and a total would read as a headcount.
   */
  const totals = useMemo(() => {
    const sum = (pick: (row: HrPayrollPostingRow) => number | string) =>
      rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0);
    return {
      gross: sum((row) => row.grossTotal),
      incentive: sum((row) => row.incentiveTotal),
      arrears: sum((row) => row.arrearsTotal),
      tds: sum((row) => row.tdsTotal),
      ssf: sum((row) => row.ssfTotal),
      advances: sum((row) => row.advanceTotal),
      loans: sum((row) => row.loanTotal),
      net: sum((row) => row.netTotal),
      postedDebit: sum((row) => row.journalDebit),
      paidDebit: sum((row) => row.paymentDebit),
    };
  }, [rows]);

  const clearFilters = () => {
    // Clearing the period means the fiscal-year window, not an empty range the
    // server would refuse.
    setSelection(null);
    setFromDate(fiscalYearScope.defaultFrom);
    setToDate(fiscalYearScope.defaultTo);
    setSearchTerm('');
  };

  if (!allowed) {
    return (
      <div className="space-y-4">
        <PageHeader
          title="Payroll Postings"
          description="Read-only register of posted and paid payroll runs."
          icon={<Wallet className="h-5 w-5 text-indigo-500" />}
        />
        <div className={errorBox}>
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>You do not have permission to view accounting ledgers.</span>
        </div>
      </div>
    );
  }

  const filterActive = Boolean(fromDate || toDate || searchTerm || selection);
  const branchNote =
    branchId === 'ALL'
      ? 'all branches'
      : branchOptions.find((option) => option.value === branchId)?.label || branchId;
  const periodNote = fromDate || toDate
    ? `${fromDate ? formatDualDate(fromDate, dateMode) : 'inception'} → ${
        toDate ? formatDualDate(toDate, dateMode) : 'today'
      }`
    : 'all periods';
  const scopeNote = `${branchNote}, ${periodNote}`;

  // Same shape as the table: one row per run, both calendars on every date and
  // both journals, so an export lines up with what is on screen.
  const handleExportCSV = async () => {
    let exportRows = rows;
    try {
      const next = await api.getHrPayrollPostings({
        branchId: branchId === 'ALL' ? undefined : branchId,
        ...periodParams(),
        query: (searchDraftRef.current ?? searchTerm).trim() || undefined,
      });
      exportRows = Array.isArray(next) ? next : next.rows || [];
    } catch (err: any) {
      setError(err?.message || 'The payroll-postings register could not be reloaded for export.');
      return;
    }
    if (exportRows.length === 0) return;
    const amount = (value: number | string) => Number(Number(value).toFixed(2));
    exportToCSV({
      filename: 'Payroll_Postings_Register',
      reportTitle: 'Payroll Postings Register',
      branchName: branchNote,
      generatedBy: currentUser?.name,
      companyInfo: companyProfile,
      data: exportRows.map((row) => ({
        runNo: row.runNo,
        runDateAD: row.runDateAD,
        runDateBS: row.runDateBS,
        branch: row.branchName || row.branchId,
        period: row.periodKey,
        status: row.status,
        employees: row.employeeCount,
        gross: amount(row.grossTotal),
        incentive: amount(row.incentiveTotal),
        arrears: amount(row.arrearsTotal),
        tds: amount(row.tdsTotal),
        ssf: amount(row.ssfTotal),
        advances: amount(row.advanceTotal),
        loans: amount(row.loanTotal),
        net: amount(row.netTotal),
        postingJournal: row.journalNo,
        postingJournalDateAD: row.journalDateAD,
        postingJournalDateBS: row.journalDateBS,
        postingDebit: amount(row.journalDebit),
        paymentJournal: row.paymentJournalNo,
        paymentDateAD: row.paidDateAD,
        paymentDateBS: row.paidDateBS,
        paymentMethod: row.paymentMethod,
        paymentDebit: amount(row.paymentDebit),
      })),
      columns: [
        { key: 'runNo', label: 'Run #' },
        { key: 'runDateAD', label: 'Run date (AD)' },
        { key: 'runDateBS', label: 'Run date (BS)' },
        { key: 'branch', label: 'Branch' },
        { key: 'period', label: 'Period' },
        { key: 'status', label: 'Status' },
        { key: 'employees', label: 'Employees' },
        { key: 'gross', label: `Gross (${currency})` },
        { key: 'incentive', label: 'Incentive' },
        { key: 'arrears', label: 'Arrears' },
        { key: 'tds', label: 'TDS' },
        { key: 'ssf', label: 'SSF' },
        { key: 'advances', label: 'Advances' },
        { key: 'loans', label: 'Loans' },
        { key: 'net', label: `Net pay (${currency})` },
        { key: 'postingJournal', label: 'Posting journal' },
        { key: 'postingJournalDateAD', label: 'Posting journal date (AD)' },
        { key: 'postingJournalDateBS', label: 'Posting journal date (BS)' },
        { key: 'postingDebit', label: 'Posted debit' },
        { key: 'paymentJournal', label: 'Payment journal' },
        { key: 'paymentDateAD', label: 'Payment date (AD)' },
        { key: 'paymentDateBS', label: 'Payment date (BS)' },
        { key: 'paymentMethod', label: 'Payment method' },
        { key: 'paymentDebit', label: 'Paid debit' },
      ],
    });
  };

  return (
    <div className="space-y-2">
      <PageHeader
        title="Payroll Postings"
        description="Read-only register of posted and paid payroll runs, their immutable salary snapshots and linked journals. DRAFT and APPROVED runs are excluded."
        icon={<Wallet className="h-5 w-5 text-indigo-500" />}
        actions={
          <>
            <button
              type="button"
              onClick={() => void handleExportCSV()}
              disabled={rows.length === 0}
              className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              title="Download every run matching the current filters, one row per run"
            >
              <Download className="h-3.5 w-3.5 text-slate-400" />
              Export CSV
            </button>
            <button type="button" onClick={() => void load()} disabled={loading} className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800">
              <RefreshCw className={`h-3.5 w-3.5 text-slate-400 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </>
        }
      />

      <FilterCard
        searchPlaceholder="Run no., period or branch"
        searchValue={searchTerm}
        onSearchApply={setSearchTerm}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        onClearAll={clearFilters}
        hasActiveFilters={filterActive}
        filterChildren={
          <>
            <div className="w-full sm:w-56">
              <span className={filterLabelClass}>Branch</span>
              <SearchSelect
                value={branchId}
                options={branchOptions}
                onChange={(next) => {
                  if (!next) return;
                  setBranchId(next);
                }}
                allowClear={false}
                inputClassName="h-8 text-xs font-semibold"
                placeholder="Search branches…"
                ariaLabel="Payroll postings branch"
                emptyLabel="No branch matches this search."
              />
            </div>
            {calendarScope.dualDateEnabled && calendarScope.bsMonths.length > 0 && (
              <BsPeriodPicker
                enabled
                months={calendarScope.bsMonths}
                fiscalYear={fiscalYearScope.bsFiscalYear}
                selection={
                  selection || {
                    kind: 'AD',
                    from: fromDate,
                    to: toDate,
                  }
                }
                onSelect={(next) => {
                  // A preset is the whole period. It writes its resolved AD
                  // bounds into the range, so the fields show the days the
                  // server will read, and typing over them replaces the preset.
                  const resolved = periodSelectionWindow(next, calendarScope.bsMonths);
                  if (!resolved) return;
                  setSelection(next);
                  setFromDate(resolved.adFrom);
                  setToDate(resolved.adTo);
                }}
              />
            )}
            <PeriodRangeField
              from={fromDate}
              to={toDate}
              onChange={(range) => {
                // Typing a range replaces the preset, exactly as a preset
                // replaces the range.
                setSelection(null);
                setFromDate(range.from);
                setToDate(range.to);
              }}
              label="Period (AD)"
              startAriaLabel="Payroll postings from"
              endAriaLabel="Payroll postings to"
              requireEnd={false}
              mode={dateMode}
            />
          </>
        }
        footnote={
          <div role="status" aria-live="polite" className="flex w-full items-center justify-between gap-3">
            <span className="truncate">
              {rows.length} posted run{rows.length === 1 ? '' : 's'} loaded
              {loading ? ' · loading…' : ''}
              {` · ${scopeNote}`}
            </span>
            {error && (
              <span
                role="alert"
                className="flex shrink-0 items-center gap-1 text-rose-700 dark:text-rose-300"
                title={error}
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="max-w-[26rem] truncate">{error}</span>
              </span>
            )}
          </div>
        }
      />

      <section className={panel}>
        {loading && rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-slate-400">Loading payroll postings…</p>
        ) : rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-slate-400">
            {filterActive
              ? 'No posted payroll run matches these filters.'
              : 'No payroll run has been posted in this branch yet.'}
          </p>
        ) : (
          <>
            <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-[10px] uppercase tracking-normal text-slate-400">
                  <tr>
                    <th className="px-1 py-1.5">Run date</th>
                    <th className="px-1 py-1.5">Run / branch</th>
                    <th className="px-1 py-1.5">Period</th>
                    <th className="px-1 py-1.5">Status</th>
                    <th className="px-1 py-1.5 text-right">Employees</th>
                    <th className="px-1 py-1.5 text-right">Gross ({currency})</th>
                    <th className="px-1 py-1.5 text-right">Incentive</th>
                    <th className="px-1 py-1.5 text-right">Arrears</th>
                    <th className="px-1 py-1.5 text-right">TDS</th>
                    <th className="px-1 py-1.5 text-right">SSF</th>
                    <th className="px-1 py-1.5 text-right">Advances</th>
                    <th className="px-1 py-1.5 text-right">Loans</th>
                    <th className="px-1 py-1.5 text-right">Net pay ({currency})</th>
                    <th className="px-1 py-1.5">Posting journal</th>
                    <th className="px-1 py-1.5">Payment journal</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {pagination.pagedItems.map((row) => (
                    <tr key={row.id}>
                      <td className="whitespace-nowrap px-1 py-1.5 text-slate-500">
                        <span className="block font-medium text-slate-700 dark:text-slate-200">
                          {row.runDateAD}
                        </span>
                        {row.runDateBS && (
                          <span className="block text-[10px]">
                            {/BS$/i.test(row.runDateBS.trim())
                              ? row.runDateBS
                              : `${row.runDateBS} BS`}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5">
                        <span className="block font-mono font-semibold text-slate-700 dark:text-slate-200">
                          {row.runNo}
                        </span>
                        <span className="block text-[10px] text-slate-400">
                          {row.branchName || row.branchId}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 font-mono text-slate-500">
                        {row.periodKey}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5">
                        <span
                          className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${statusBadgeClass(row.status)}`}
                        >
                          {row.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums text-slate-500">
                        {row.employeeCount}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.grossTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.incentiveTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.arrearsTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.tdsTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.ssfTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.advanceTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">
                        {formatNumber(row.loanTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-right font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                        {formatNumber(row.netTotal, 2)}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-slate-500">
                        {row.journalId && row.journalNo ? (
                          <JournalLink
                            journalId={row.journalId}
                            journalNo={row.journalNo}
                            onOpen={setDetailId}
                            className="block text-left"
                          />
                        ) : (
                          <span className="block font-mono font-semibold text-slate-700 dark:text-slate-200">
                            {row.journalNo || '—'}
                          </span>
                        )}
                        <span className="block text-[10px]">
                          {row.journalDateAD || '—'}
                        </span>
                        <span className="block text-[10px]">
                          {formatNumber(row.journalDebit, 2)}
                        </span>
                        {row.narration && (
                          <span
                            className="block max-w-[220px] truncate text-[10px] text-slate-400 dark:text-slate-500"
                            title={row.narration}
                          >
                            {row.narration}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-1 py-1.5 text-slate-500">
                        {row.paymentJournalNo ? (
                          <>
                            {row.paidJournalId ? (
                              <JournalLink
                                journalId={row.paidJournalId}
                                journalNo={row.paymentJournalNo}
                                onOpen={setDetailId}
                                className="block text-left"
                              />
                            ) : (
                              <span className="block font-mono font-semibold text-slate-700 dark:text-slate-200">
                                {row.paymentJournalNo}
                              </span>
                            )}
                            <span className="block text-[10px]">
                              {row.paidDateAD || '—'}
                              {row.paymentMethod ? ` · ${row.paymentMethod}` : ''}
                            </span>
                            <span className="block text-[10px]">
                              {formatNumber(row.paymentDebit, 2)}
                            </span>
                          </>
                        ) : (
                          <span className="block text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t-2 border-slate-200 bg-slate-50 font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200">
                  <tr>
                    <td colSpan={4} className="px-1 py-1.5 text-[10px] uppercase tracking-wide">
                      Totals · {rows.length} run{rows.length === 1 ? '' : 's'}
                    </td>
                    <td
                      className="px-1 py-1.5 text-right text-slate-400"
                      title="Head count is per run; summing it would overstate the people paid"
                    >
                      —
                    </td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.gross, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.incentive, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.arrears, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.tds, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.ssf, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.advances, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.loans, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums">{formatNumber(totals.net, 2)}</td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums text-slate-500 dark:text-slate-400">
                      {formatNumber(totals.postedDebit, 2)}
                    </td>
                    <td className="whitespace-nowrap px-1 py-1.5 text-right tabular-nums text-slate-500 dark:text-slate-400">
                      {formatNumber(totals.paidDebit, 2)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <TablePagination
              page={pagination.page}
              pageCount={pagination.pageCount}
              totalItems={pagination.totalItems}
              rangeStart={pagination.rangeStart}
              rangeEnd={pagination.rangeEnd}
              pageSize={pagination.pageSize}
              onPageChange={pagination.setPage}
              onPageSizeChange={pagination.setPageSize}
              className="border-t border-slate-200 dark:border-slate-800"
            />
          </>
        )}
      </section>

      {detailId && (
        <VoucherDetailDialog journalId={detailId} onClose={() => setDetailId(null)} />
      )}
    </div>
  );
};

export default PayrollPostingsRegister;
