/**
 * Day Book — every posted voucher of the period in one stream.
 *
 * This is the register that used to be the Posted Vouchers screen. It keeps
 * that job — branch/period/search scope, keyset paging, the voucher detail and
 * the contra reversal — and takes over what the document-union Day Book screen
 * printed: the party each voucher was booked against, the source document
 * behind it, a document-type filter, CSV and Print.
 *
 * One row is one voucher, which is what the ledger holds. A sales invoice that
 * posted a sales voucher and a COGS voucher is two rows here with the same
 * invoice number in its memo, because the books contain two postings; a
 * document list that showed it once could not be checked against the ledger.
 *
 * Reversal stays restricted to the families the entry screens own (manual,
 * cash receipt, cash payment, contra). An operational voucher is reversed by
 * reversing the document that created it.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useDialog } from '../../components/common/DialogProvider';
import { invalidateReportCache } from '../../utils/reportCache';
import { FilterCard } from '../../components/common/FilterCard';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import {
  AlertCircle,
  ClipboardList,
  Download,
  Eye,
  Loader2,
  Printer,
  RefreshCw,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { PageHeader } from '../../components/common/PageHeader';
import { SearchSelect, type SearchSelectOption } from '../../components/common/SearchSelect';
import {
  JOURNAL_SOURCE_TYPES,
  VoucherDetailDialog,
  journalStatus,
  sourceLabel,
  statusBadgeClass,
} from '../../components/accounting/VoucherDetailDialog';
import { btnGhost, btnPrimary, inputClass, labelClass, filterLabelClass } from '../../components/common/styleConstants';
import { api } from '../../services/api';
import { KeysetLoadMore } from '../../components/common/KeysetLoadMore';
import { useKeysetPager } from '../../hooks/useKeysetPager';
import { useAnyTabActive } from '../../components/common/KeepMounted';
import type { AccountingJournal, AccountingJournalListQuery } from '../../services/api/accounting';
import type { User } from '../../types';
import { localTodayAD } from '../../utils/localDate';
import { formatMoney } from '../../utils/nprFormat';
import { exportToCSV } from '../../utils/exportUtils';
import {
  readReportFilterUrl,
  resolveBranchParam,
  syncReportFilterUrl,
} from '../../utils/reportFilterUrl';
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

export interface DayBookRegisterProps {
  currentUser?: User | null;
  /** App's transactionLog register counter: journal-writing mutations bump it. */
  sseRefreshKey?: number;
  /** Header calendar for the From/To date filter; rows keep AD dates. */
  dateMode: 'BS' | 'AD';
}

/** Voucher families the manual entry screens own and may reverse here. */
const REVERSIBLE_SOURCES = new Set(['MANUAL', 'CASH_RECEIPT', 'CASH_PAYMENT', 'CASH_BANK']);
const panel =
  'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900/40';
const errorBox =
  'flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300';

/** Rows per page while an export walks the register (not the grid's 25). */
const EXPORT_PAGE_SIZE = 500;
/** A whole-ledger file belongs in a report; stop and say so past this. */
const EXPORT_ROW_CAP = 5000;

/** The scope a shared link arrived with (empty on a fresh visit). */
const urlScope = () =>
  readReportFilterUrl(typeof window === 'undefined' ? '' : window.location.search);
export const DayBookRegister: React.FC<DayBookRegisterProps> = ({
  currentUser,
  sseRefreshKey = 0,
  dateMode,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, companyProfile } = useBootstrapData();
  const tabActive = useAnyTabActive(['day-book']);
  const { confirm: confirmDialog, alert: alertDialog, prompt: promptDialog } = useDialog();
  // The tenant's seeded months are what the preset picker offers, and the
  // header's fiscal year is the window a fresh visit opens on.
  const calendarScope = useAccountingCalendarScope();
  const fiscalYearScope = useFiscalYearScope();
  const allowed = isOperationAllowed('gl-view', currentUser?.role);
  const canReverse = isOperationAllowed('gl-reverse', currentUser?.role);
  const canDelete = isOperationAllowed('gl-delete', currentUser?.role);
  const canSeeAll = hasGlobalBranchScope(currentUser);
  const scopedBranches = useMemo(
    () => getScopedBranches(currentUser, branches).filter((branch) => branch.active),
    [branches, currentUser]
  );

  const branchOptions = useMemo<SearchSelectOption[]>(() => {
    const options: SearchSelectOption[] = canSeeAll
      ? [{ value: 'ALL', label: 'All branches' }]
      : [];
    for (const branch of scopedBranches) {
      options.push({ value: branch.id, label: `${branch.code} · ${branch.name}` });
    }
    return options;
  }, [canSeeAll, scopedBranches]);

  // The voucher families the books actually hold, labelled the same way the
  // Type column labels them, so the filter and the rows cannot disagree.
  const sourceTypeOptions = useMemo<SearchSelectOption[]>(
    () => [
      { value: 'ALL', label: 'All vouchers' },
      ...JOURNAL_SOURCE_TYPES.map((value) => ({ value, label: sourceLabel(value) })),
    ],
    []
  );

  const initialBranch = () => {
    if (canSeeAll) return scopedBranches[0]?.id || 'ALL';
    if (currentUser?.branchId && currentUser.branchId !== 'ALL') return currentUser.branchId;
    return scopedBranches[0]?.id || '';
  };

  /**
   * A link written by hand usually names the branch the way the operator says
   * it ("KTM"), while the register keys on the id. Accept either, and ignore an
   * unknown one so the screen keeps its own default instead of an empty read.
   */
  const branchFromUrl = (value: string) => {
    if (!value) return '';
    if (canSeeAll && value.trim().toUpperCase() === 'ALL') return 'ALL';
    return resolveBranchParam(value, scopedBranches);
  };

  // A shared link reopens on the scope it was read for; a fresh visit keeps the
  // screen's own defaults. Draft edits (a date being picked, text being typed)
  // never reach the URL — only what this register actually applied.
  const [branchId, setBranchId] = useState(() => branchFromUrl(urlScope().branchId) || initialBranch());
  const [searchTerm, setSearchTerm] = useState(() => urlScope().query);
  const [fromDate, setFromDate] = useState(() => urlScope().fromDate);
  const [toDate, setToDate] = useState(() => urlScope().toDate);
  // A BS preset is a selection of its own: when one is applied it IS the
  // period, because the resolver refuses a request that names both.
  const [selection, setSelection] = useState<PeriodSelection | null>(null);
  const [sourceType, setSourceType] = useState(() => urlScope().sourceType);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [reversalTarget, setReversalTarget] = useState<AccountingJournal | null>(null);
  const [reversalDate, setReversalDate] = useState(localTodayAD());
  const [reversalReason, setReversalReason] = useState('');
  const [reversalError, setReversalError] = useState('');
  const [reversing, setReversing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (branchId && branchOptions.some((option) => option.value === branchId)) return;
    setBranchId(branchOptions[0]?.value || '');
  }, [branchId, branchOptions]);

  // The day book is a period read: the shared resolver refuses a request with
  // no period at all instead of defaulting one, so a fresh visit opens on the
  // header fiscal year rather than sending an empty range and showing a refusal.
  useEffect(() => {
    if (fromDate || toDate || selection) return;
    setFromDate(fiscalYearScope.defaultFrom);
    setToDate(fiscalYearScope.defaultTo);
  }, [fromDate, toDate, selection, fiscalYearScope.defaultFrom, fiscalYearScope.defaultTo]);

  // The register reads nothing until it has a period: a request with one date
  // end, or with none, is a read of every voucher and the server refuses it.
  // The header fiscal year fills both ends in the same render it resolves.
  const periodReady = Boolean(selection) || Boolean(fromDate && toDate);

  // The applied window: a BS month, quarter or fiscal year as its one canonical
  // selector, a plain AD range as `from`/`to`. The server resolves it before its
  // SQL runs and names the window it read.
  const periodParams = (): AccountingJournalListQuery =>
    (selection
      ? periodSelectionParams(selection)
      : {
          ...(fromDate ? { from: fromDate } : {}),
          ...(toDate ? { to: toDate } : {}),
        }) as AccountingJournalListQuery;
  // A stable identity for the pager's reset key: the selection object itself is
  // new on every render, the period it describes is not.
  const periodKey = selection ? JSON.stringify(periodSelectionParams(selection)) : `${fromDate}|${toDate}`;

  // The applied scope is the link: branch, period, voucher family and the
  // committed search. `replaceState`, so filtering never fills the Back stack.
  useEffect(() => {
    syncReportFilterUrl({ branchId, fromDate, toDate, sourceType, query: searchTerm });
  }, [branchId, fromDate, toDate, sourceType, searchTerm]);

  const fetchJournalsPage = useCallback(async (cursor: string | null) => {
    const result = await api.getAccountingJournals({
      branchId: branchId === 'ALL' ? undefined : branchId,
      ...(selection
        ? (periodSelectionParams(selection) as AccountingJournalListQuery)
        : {
            ...(fromDate ? { from: fromDate } : {}),
            ...(toDate ? { to: toDate } : {}),
          }),
      query: searchTerm || undefined,
      sourceType: sourceType || undefined,
      cursor,
      limit: 25,
    });
    return {
      items: result.items || result.data || [],
      nextCursor: result.nextCursor ?? null,
      hasMore: Boolean(result.hasMore),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, fromDate, searchTerm, sourceType, toDate, selection]);

  const journalPager = useKeysetPager({
    fetchPage: fetchJournalsPage,
    resetKey: [branchId, periodKey, searchTerm, sourceType, sseRefreshKey].join('\u0000'),
    active: tabActive,
    enabled: allowed && Boolean(branchId) && periodReady,
  });
  const rows = journalPager.rows;
  const loading = journalPager.loading;
  const error = journalPager.error;

  const clearFilters = () => {
    setSearchTerm('');
    // Clearing the period means the fiscal-year window, not an empty range the
    // server would refuse.
    setSelection(null);
    setFromDate(fiscalYearScope.defaultFrom);
    setToDate(fiscalYearScope.defaultTo);
    setSourceType('');
  };

  const openReversal = (journal: AccountingJournal) => {
    setReversalTarget(journal);
    setReversalDate(localTodayAD());
    setReversalReason('');
    setReversalError('');
    setNotice('');
  };

  const submitReversal = async () => {
    if (!reversalTarget) return;
    if (!canReverse) {
      setReversalError('You do not have permission to reverse vouchers.');
      return;
    }
    if (!reversalDate) {
      setReversalError('Choose the reversal date.');
      return;
    }
    if (!reversalReason.trim()) {
      setReversalError('Enter the reason for reversing this voucher.');
      return;
    }
    setReversing(true);
    setReversalError('');
    try {
      const reversal = await api.reverseAccountingJournal(reversalTarget.id, {
        journalDateAD: reversalDate,
        reason: reversalReason.trim(),
      });
      setNotice(`${reversalTarget.journalNo} reversed by ${reversal.journalNo}.`);
      setReversalTarget(null);
      journalPager.reload();
    } catch (err: any) {
      setReversalError(err?.message || 'The voucher could not be reversed.');
    } finally {
      setReversing(false);
    }
  };

  const deleteVoucher = async (journal: AccountingJournal) => {
    if (!canDelete || deletingId) return;
    const reason = await promptDialog(
      `Type a reason to delete voucher ${journal.journalNo}. This permanently removes the posted journal, its lines and subledger rows and saves a copy in the deletion archive. Use reversal when the audit trail must stay in the ledger.`,
      {
        title: 'Delete accounting voucher',
        placeholder: 'Reason for deletion (required)',
        confirmLabel: 'Delete voucher',
      }
    );
    if (reason === null) return;
    const trimmed = reason.trim();
    if (trimmed.length < 3) {
      await alertDialog('Type a reason of at least 3 characters to delete this voucher.');
      return;
    }
    setDeletingId(journal.id);
    setNotice('');
    try {
      await api.deleteAccountingJournal(journal.id, trimmed);
      setNotice(`${journal.journalNo} deleted and saved in the deletion archive.`);
      journalPager.reload();
    } catch (err: any) {
      await alertDialog(`Failed to delete voucher: ${err?.message || 'Database error'}`);
    } finally {
      setDeletingId(null);
    }
  };

  /**
   * Export every voucher the filters match — not just the pages on screen.
   *
   * The grid reads 25 rows at a time, so exporting `rows` silently produced a
   * file of the first page that looked like the whole day. This walks the same
   * keyset read with a large page size (so the file cannot disagree with the
   * grid's filter) and stops at a hard cap: a whole-ledger export belongs in a
   * report, and an unbounded walk would hold the browser. The card's footnote
   * says which of the two happened.
   */
  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setExportNote('');
    try {
      const collected: AccountingJournal[] = [];
      let cursor: string | null = null;
      let capped = false;
      for (;;) {
        const page = await api.getAccountingJournals({
          branchId: branchId === 'ALL' ? undefined : branchId,
          ...periodParams(),
          query: searchTerm || undefined,
          sourceType: sourceType || undefined,
          cursor,
          limit: EXPORT_PAGE_SIZE,
        });
        const items = page.items || page.data || [];
        collected.push(...items);
        cursor = page.nextCursor ?? null;
        if (!cursor || !page.hasMore) break;
        if (collected.length >= EXPORT_ROW_CAP) {
          capped = true;
          break;
        }
      }
      const exported = collected.slice(0, EXPORT_ROW_CAP);
      exportToCSV(
        'Day_Book',
        exported.map((journal) => ({
          DateAD: journal.journalDateAD,
          DateBS: journal.journalDateBS || '',
          Voucher: journal.journalNo,
          Type: sourceLabel(journal.sourceType),
          Party: journal.party || '',
          SourceDocument: journal.memo || '',
          Debit: journal.totalDebit,
          Credit: journal.totalCredit,
          Branch: journal.branchName || journal.branchId || '',
          Status: journalStatus(journal),
        })),
        [
          { key: 'DateAD', label: 'Date (AD)' },
          { key: 'DateBS', label: 'Date (BS)' },
          { key: 'Voucher', label: 'Voucher' },
          { key: 'Type', label: 'Type' },
          { key: 'Party', label: 'Party' },
          { key: 'SourceDocument', label: 'Source document' },
          { key: 'Debit', label: 'Debit' },
          { key: 'Credit', label: 'Credit' },
          { key: 'Branch', label: 'Branch' },
          { key: 'Status', label: 'Status' },
        ],
        companyProfile
      );
      setExportNote(
        capped
          ? `export stopped at ${EXPORT_ROW_CAP} vouchers — narrow the period or search to export the rest`
          : `exported ${exported.length} voucher${exported.length === 1 ? '' : 's'}`
      );
    } catch (err: any) {
      setExportNote(err?.message ? `export failed — ${err.message}` : 'export failed');
    } finally {
      setExporting(false);
    }
  };

  if (!allowed) {
    return (
      <div className="space-y-2">
        <PageHeader
          title="Day Book"
          description="Every posted voucher of the period, with the party and the source document behind it."
          icon={<ClipboardList className="h-5 w-5 text-indigo-500" />}
        />
        <div className={errorBox}>
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>You do not have permission to view accounting ledgers.</span>
        </div>
      </div>
    );
  }

  const filterActive = Boolean(searchTerm || fromDate || toDate || sourceType || selection);

  return (
    <div className="printable-document space-y-2">
      <PageHeader
        title="Day Book"
        description="Every posted voucher of the period in one stream — journals, cash/bank and contra entries — with the party and source document behind each one. Open its lines, export or print the day, and reverse an eligible manual voucher with a contra entry."
        icon={<ClipboardList className="h-5 w-5 text-indigo-500" />}
        actions={
          <>
            <button
              type="button"
              onClick={() => {
                void handleExport();
              }}
              disabled={rows.length === 0 || exporting}
              title="Export every voucher matching these filters — the whole register, not just the rows on screen"
              className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {exporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" />
              ) : (
                <Download className="h-3.5 w-3.5 text-slate-400" />
              )}
              {exporting ? 'Exporting…' : 'CSV'}
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              disabled={rows.length === 0}
              className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Printer className="h-3.5 w-3.5 text-slate-400" /> Print
            </button>
            <button type="button" onClick={() => { invalidateReportCache(); journalPager.reload(); }} disabled={loading} className={btnGhost}>
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </>
        }
      />

      {error && (
        <div className={errorBox} role="alert">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-950/30 dark:text-emerald-300"
        >
          <span>{notice}</span>
        </div>
      )}

      <FilterCard
        className="print:hidden"
        searchPlaceholder="Voucher no., party or source reference"
        searchValue={searchTerm}
        onSearchApply={setSearchTerm}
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
                placeholder="Search branches…"
                ariaLabel="Day Book branch"
                emptyLabel="No branch matches this search."
                inputClassName="h-8 text-xs font-semibold"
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
              label="Period"
              startAriaLabel="Day book from"
              endAriaLabel="Day book to"
              requireEnd={false}
              mode={dateMode}
            />
            <div className="w-full sm:w-52">
              <span className={filterLabelClass}>Document type</span>
              <SearchSelect
                value={sourceType || 'ALL'}
                options={sourceTypeOptions}
                onChange={(next) => {
                  if (!next) return;
                  setSourceType(next === 'ALL' ? '' : next);
                }}
                allowClear={false}
                placeholder="Search voucher types…"
                ariaLabel="Day Book document type"
                emptyLabel="No voucher type matches this search."
                inputClassName="h-8 text-xs font-semibold"
              />
            </div>
          </>
        }
        footnote={
          <span>
            {rows.length} voucher{rows.length === 1 ? '' : 's'} loaded
            {loading ? ' · loading…' : ''}
            {sourceType ? ` · ${sourceLabel(sourceType)}` : ''}
            {exportNote ? ` · ${exportNote}` : ''}
          </span>
        }
      />

      <section className={panel}>
        {loading && rows.length === 0 ? (
          <p className="px-1 py-6 text-center text-xs text-slate-400">Loading vouchers…</p>
        ) : rows.length === 0 ? (
          <p className="px-1 py-6 text-center text-xs text-slate-400">
            {filterActive
              ? 'No voucher matches these filters.'
              : 'No vouchers posted in this branch yet.'}
          </p>
        ) : (
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="print-table w-full text-left text-xs">
              <thead className="text-[10px] uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-2 py-1.5">Date</th>
                  <th className="px-2 py-1.5">Voucher No.</th>
                  <th className="px-2 py-1.5">Type</th>
                  <th className="px-2 py-1.5">Party / source document</th>
                  <th className="px-2 py-1.5 text-right">Debit</th>
                  <th className="px-2 py-1.5 text-right">Credit</th>
                  <th className="px-2 py-1.5">Status</th>
                  <th className="px-2 py-1.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {rows.map((journal) => {
                  const reversalNo = journal.reversalJournalNo;
                  const status = journalStatus(journal);
                  const eligible =
                    canReverse &&
                    !journal.reversalOfId &&
                    !reversalNo &&
                    journal.status === 'POSTED' &&
                    REVERSIBLE_SOURCES.has(journal.sourceType);
                  return (
                    <tr key={journal.id}>
                      <td className="whitespace-nowrap px-2 py-2 text-slate-500">
                        {journal.journalDateAD}
                        <span className="block text-[10px] text-slate-400">{journal.journalDateBS}</span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 font-mono font-semibold text-slate-700 dark:text-slate-200">
                        {journal.journalNo}
                        {journal.reversalOfNo && (
                          <span className="block font-sans text-[10px] font-normal text-slate-400">
                            of {journal.reversalOfNo}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-slate-500">{sourceLabel(journal.sourceType)}</td>
                      <td className="max-w-[280px] px-2 py-2">
                        <span
                          className="block truncate font-medium text-slate-700 dark:text-slate-200"
                          title={journal.party || ''}
                        >
                          {journal.party || '—'}
                        </span>
                        <span
                          className="block truncate text-[10px] text-slate-400 dark:text-slate-500"
                          title={journal.memo || ''}
                        >
                          {journal.memo || 'No source document'}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
                        {formatMoney(journal.totalDebit)}
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
                        {formatMoney(journal.totalCredit)}
                      </td>
                      <td className="whitespace-nowrap px-2 py-2">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${statusBadgeClass(status)}`}
                          title={reversalNo ? `Reversed by ${reversalNo}` : undefined}
                        >
                          {status}
                        </span>
                        {reversalNo && (
                          <span className="mt-0.5 block font-mono text-[10px] text-slate-400">{reversalNo}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-right print:hidden">
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDetailId(journal.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            title="View voucher lines and any linked reversal"
                          >
                            <Eye className="h-3.5 w-3.5" /> View
                          </button>
                          {canReverse && (
                            <button
                              type="button"
                              onClick={() => openReversal(journal)}
                              disabled={!eligible}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:text-slate-300 dark:border-rose-500/30 dark:text-rose-300 dark:hover:bg-rose-950/30 dark:disabled:border-slate-800 dark:disabled:text-slate-600"
                              title={
                                eligible
                                  ? 'Reverse this voucher with a contra entry'
                                  : 'This voucher is not eligible for reversal'
                              }
                            >
                              <Undo2 className="h-3.5 w-3.5" /> Reverse
                            </button>
                          )}
                          {canDelete && (
                            <button
                              type="button"
                              onClick={() => void deleteVoucher(journal)}
                              disabled={deletingId === journal.id}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-rose-500/30 dark:text-rose-300 dark:hover:bg-rose-950/30"
                              title="Delete this posted voucher permanently (requires Delete Posted Accounting Journals permission)"
                            >
                              {deletingId === journal.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <KeysetLoadMore
          loaded={rows.length}
          hasMore={journalPager.hasMore}
          loadingMore={journalPager.loadingMore}
          onLoadMore={journalPager.loadMore}
          scopeError={journalPager.scopeError ? journalPager.error : ''}
          className="mt-3 print:hidden"
        />
      </section>

      {detailId && <VoucherDetailDialog journalId={detailId} onClose={() => setDetailId(null)} />}

      {reversalTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">Reverse voucher</h3>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  {reversalTarget.journalNo} · {formatMoney(reversalTarget.totalDebit)} ·{' '}
                  {reversalTarget.journalDateAD}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReversalTarget(null)}
                disabled={reversing}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-40 dark:hover:bg-slate-800"
                aria-label="Close reversal dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-[11px] text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              A contra voucher will be posted for the same amount with debits and credits swapped. The original
              stays posted and auditable; this action cannot be undone.
            </p>
            <label className={labelClass} htmlFor="day-book-reversal-date">
              Reversal date
            </label>
            <input
              id="day-book-reversal-date"
              type="date"
              value={reversalDate}
              onChange={(event) => setReversalDate(event.target.value)}
              className={inputClass}
            />
            <label className={`${labelClass} mt-3`} htmlFor="day-book-reversal-reason">
              Reason
            </label>
            <textarea
              id="day-book-reversal-reason"
              value={reversalReason}
              onChange={(event) => setReversalReason(event.target.value)}
              className={`${inputClass} min-h-[80px]`}
              placeholder="Why is this voucher being reversed?"
            />
            {reversalError && <div className={`${errorBox} mt-3`}>{reversalError}</div>}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className={btnGhost}
                onClick={() => setReversalTarget(null)}
                disabled={reversing}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void submitReversal()}
                disabled={reversing}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {reversing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
                {reversing ? 'Reversing…' : 'Post reversal'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default DayBookRegister;
