import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStockOperationsCtx } from './StockOperationsContext';
import {
  ConsumableIssueItem,
  StockOperation,
} from '../../../types';
import { KeysetPagerFooter } from '../../../components/common/KeysetPagerFooter';
import { useKeysetPager } from '../../../hooks/useKeysetPager';
import { useKeysetPageView } from '../../../hooks/useKeysetPageView';
import { DateField } from '../../../components/DateField';
import { PeriodRangeField, usePeriodRangeFilter } from '../../../components/common/PeriodRangeField';
import { useFiscalYearScope } from '../../../hooks/useFiscalYearScope';
import { FilterCard } from '../../../components/common/FilterCard';
import { RegisterLoadError } from '../../../components/common/RegisterLoadError';
import { formatNPR } from '../../../utils/nprFormat';
import { sumStatusCounts } from '../../../utils/statusCounts';
import { exportToCSV } from '../../../utils/exportUtils';
import { isOperationAllowed } from '../../../utils/permissions';
import { api } from '../../../services/api';
import {
  ChevronDown,
  ChevronRight,
  ClipboardList,
  RotateCcw,
  Download,
} from 'lucide-react';

/**
 * ConsumablesRegisterPanel - tab panel extracted VERBATIM from StockOperations.tsx
 * (StockOperations decomposition: commit 1 moved the JSX verbatim; commit 2
 * relocated this panel's state, effects and handlers here as well). The
 * panel renders the exact conditional block the host used to render inline;
 * everything it does not own comes from the StockOperations context.
 */
export const ConsumablesRegisterPanel: React.FC = () => {
  const { activeTab, branches, consumableOperations, currentUser, dateMode, onReverseConsumableIssue, promptDialog, selectedBranchId, showToast, sseRefreshKey } = useStockOperationsCtx();

  const [consumableRegisterQuery, setConsumableRegisterQuery] = useState('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  // The header owns the branch scope: this register opens on it (the
  // consolidated ALL view included) and follows it when it changes. Seeding the
  // first branch would narrow an "All Branches" header without saying so.
  const [consumableRegisterBranch, setConsumableRegisterBranch] = useState(selectedBranchId || 'ALL');
  const lastHeaderConsumableBranch = useRef(selectedBranchId || 'ALL');
  useEffect(() => {
    const next = selectedBranchId || 'ALL';
    if (lastHeaderConsumableBranch.current === next) return;
    lastHeaderConsumableBranch.current = next;
    setConsumableRegisterBranch(next);
  }, [selectedBranchId]);
  const [consumableRegisterStatus, setConsumableRegisterStatus] = useState('ALL');
  // One issue-date field: the register reads the applied range only, so a date
  // edit changes nothing until Query applies it.
  //
  // The range opens on the header fiscal year's window rather than on nothing.
  // The server refuses a large-table read that carries neither a branch nor a
  // bounded range (SCOPE_REQUIRED), and an "All Branches" header names no
  // branch -- so an empty initial range made this register's first load a 400
  // and the screen an error card. Seeding the year is what makes the first
  // request servable; switching the header year moves the window, the same way
  // the other registers follow it.
  const fiscalYear = useFiscalYearScope();
  const issueRange = usePeriodRangeFilter({
    from: fiscalYear.defaultFrom,
    to: fiscalYear.defaultTo,
  });
  const { applyNow: applyIssueRange } = issueRange;
  // The header resolves its year a render or two after this tab mounts: the
  // id arrives before the fiscal-year list does, so the panel can see a
  // chosen year whose window is still empty. Follow the WINDOW, not the id --
  // adopt the first real one, and move with it when the header year changes,
  // as long as the operator has not typed a range of their own.
  const seededIssueWindow = useRef({ from: fiscalYear.defaultFrom, to: fiscalYear.defaultTo });
  useEffect(() => {
    const next = { from: fiscalYear.defaultFrom, to: fiscalYear.defaultTo };
    const last = seededIssueWindow.current;
    if (next.from === last.from && next.to === last.to) return;
    const untouched =
      (issueRange.from === '' && issueRange.to === '') ||
      (issueRange.from === last.from && issueRange.to === last.to);
    seededIssueWindow.current = next;
    if (!next.from || !next.to || !untouched) return;
    applyIssueRange(next);
  }, [fiscalYear.defaultFrom, fiscalYear.defaultTo, issueRange.from, issueRange.to, applyIssueRange]);
  const consumableRegisterDateFrom = issueRange.from;
  const consumableRegisterDateTo = issueRange.to;
  // No request until the APPLIED range is bounded: half a window is not a
  // scope, and the server refuses that read (SCOPE_REQUIRED). The applied
  // range -- not the header window -- is what the fetch sends, so gating on it
  // closes the commit where the header window has just resolved but the seeded
  // range has not landed in state yet. The register shows its loading count for
  // the few frames this takes instead of an error card.
  const issueScopeReady = Boolean(consumableRegisterDateFrom && consumableRegisterDateTo);
  const [consumableRegisterExpandedId, setConsumableRegisterExpandedId] = useState<string | null>(null);

  // Reverse a logged consumable issue (guarded by 'consumable-issue-reverse').
  // Returns the issued units to branch stock and marks the record CANCELLED.
  const handleReverseConsumableIssue = async (op: StockOperation) => {
    const reason = await promptDialog(
      `You are about to reverse consumable issue ${op.referenceNumber}.\n\n` +
        `● Items: ${(op.items || []).length} line item(s)\n` +
        `● Valuation: ${formatNPR(op.totalValue)}\n` +
        `● Branch: ${op.branchId}\n` +
        `● Technician: ${op.technicianName || 'N/A'}\n\n` +
        `Reversing returns the units to available branch stock and marks this record CANCELLED. ` +
        `This action is irreversible and is logged to the audit trail under your credentials.`,
      {
        title: 'Reverse Consumable Issue — Safeguard',
        confirmLabel: 'Reverse & Return Stock',
        cancelLabel: 'Keep Record',
        placeholder: 'Required: reason for reversal (audit trail)',
      }
    );
    if (reason === null) return;
    if (!reason.trim()) {
      showToast('Reversal aborted — a reason is required as a safeguard.');
      return;
    }
    try {
      if (onReverseConsumableIssue) {
        await onReverseConsumableIssue(op.id, reason.trim());
      } else {
        await api.reverseConsumableIssue(op.id, reason.trim(), currentUser);
      }
      showToast(`Consumable issue ${op.referenceNumber} reversed. Units returned to available stock.`);
      consumablePager.refresh();
    } catch (err: any) {
      showToast(`Reversal failed: ${err.message || 'Unknown error'}`);
    }
  };


  // Consumables Register: client-side fallback filter (search + branch +
  // status + dates). Used only when the paged server fetch fails, so the
  // register degrades to the previous prop-fed behavior instead of breaking.
  const filterConsumableRegisterOps = useCallback((ops: StockOperation[]) => {
    const q = consumableRegisterQuery.trim().toLowerCase();
    return ops.filter((op) => {
      if (consumableRegisterBranch !== 'ALL' && op.branchId !== consumableRegisterBranch) return false;
      if (consumableRegisterStatus !== 'ALL' && (op.status || 'LOGGED') !== consumableRegisterStatus) return false;
      // AD date range (inclusive): an op matches when dateAD falls between
      // the bounds; a bound left empty is open-ended.
      if (consumableRegisterDateFrom && (op.dateAD || '') < consumableRegisterDateFrom) return false;
      if (consumableRegisterDateTo && (op.dateAD || '') > consumableRegisterDateTo) return false;
      if (!q) return true;
      const items = (op.items || []) as ConsumableIssueItem[];
      const haystack = [
        op.referenceNumber,
        op.technicianName,
        op.workOrderRef,
        op.reason,
        ...items.map((i) => i.productName),
        ...items.map((i) => i.sku),
        ...items.map((i) => i.usedAtLocationName),
        ...items.map((i) => i.usedAtCustomerName),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [consumableRegisterQuery, consumableRegisterBranch, consumableRegisterStatus, consumableRegisterDateFrom, consumableRegisterDateTo]);

  const consumableRegisterFallbackOps = useMemo(
    () => filterConsumableRegisterOps(consumableOperations),
    [filterConsumableRegisterOps, consumableOperations]
  );

  // Cursor-paged read: each Load more advances the signed nextCursor, so a
  // concurrently logged issue cannot shift the rows already on screen.
  const fetchConsumablePage = useCallback(async (cursor: string | null) => {
    const envelope = await api.getStockOperations({
      type: 'CONSUMABLE_ISSUE',
      branchId: consumableRegisterBranch !== 'ALL' ? consumableRegisterBranch : undefined,
      status: consumableRegisterStatus,
      query: consumableRegisterQuery.trim() || undefined,
      dateFromAD: consumableRegisterDateFrom || undefined,
      dateToAD: consumableRegisterDateTo || undefined,
      cursor,
      limit: 20,
    }) as { data?: StockOperation[]; items?: StockOperation[]; nextCursor?: string | null; hasMore?: boolean; statusCounts?: Record<string, number> };
    return {
      items: envelope.items || envelope.data || [],
      nextCursor: envelope.nextCursor ?? null,
      hasMore: Boolean(envelope.hasMore),
      meta: { statusCounts: envelope.statusCounts || {} },
    };
  }, [consumableRegisterBranch, consumableRegisterStatus, consumableRegisterQuery, consumableRegisterDateFrom, consumableRegisterDateTo]);

  // Typeahead preview: one bounded read of the register's own filters, so an
  // issue can be found as the operator types without re-walking the pages.
  const fetchConsumablePreview = useCallback(async (query: string) => {
    const envelope = (await api.getStockOperations({
      type: 'CONSUMABLE_ISSUE',
      branchId: consumableRegisterBranch !== 'ALL' ? consumableRegisterBranch : undefined,
      status: consumableRegisterStatus,
      query,
      dateFromAD: consumableRegisterDateFrom || undefined,
      dateToAD: consumableRegisterDateTo || undefined,
      limit: 5,
    })) as { data?: StockOperation[]; items?: StockOperation[] };
    return (envelope.items ?? envelope.data ?? []).map((op) => ({
      id: op.id,
      label: op.referenceNumber,
      detail: [op.technicianName, op.workOrderRef, op.productName, op.branchName || op.branchId]
        .filter(Boolean)
        .join(' · '),
      meta: op.dateAD,
    }));
  }, [consumableRegisterBranch, consumableRegisterStatus, consumableRegisterDateFrom, consumableRegisterDateTo]);

  const consumablePager = useKeysetPager({
    fetchPage: fetchConsumablePage,
    enabled: issueScopeReady,
    resetKey: [
      consumableRegisterBranch,
      consumableRegisterStatus,
      consumableRegisterQuery,
      consumableRegisterDateFrom,
      consumableRegisterDateTo,
    ].join('\u0000'),
    // An SSE tick is the same query: it must not drop the reader to page 1.
    refreshKey: sseRefreshKey ?? 0,
  });
  // The record chip is the filtered total of the CURRENT query: the per-status
  // counts the server computed with the same filter fragment as this page. They
  // ride on the pager's `meta`, which is cleared the moment the filter changes,
  // so a previous filter's total can never stand in for this one.
  const consumableRegisterTotal = sumStatusCounts(consumablePager.meta?.statusCounts);
  // Numbered view over the cursor walk (the SerialLogRegister pattern): the
  // table renders one cursor page, and pages already fetched stay numbered so
  // going back costs no request. Forward is one cursor page at a time.
  const consumableView = useKeysetPageView(consumablePager);
  const consumableRegisterLoading = consumablePager.loading;
  const consumableRegisterError = consumablePager.error;

  // A failed fallback keeps the previous props alive, but a SCOPE_REQUIRED
  // refusal must stay visible rather than being masked by that stale copy.
  // The fallback is a client-filtered props array, not cursor pages, so it is
  // shown whole and gets no numbered footer.
  const consumableRegisterOps = consumableRegisterError && !consumablePager.scopeError
    ? consumableRegisterFallbackOps
    : consumableView.pageRows;
  const consumableRegisterCount = consumableRegisterError && !consumablePager.scopeError
    ? consumableRegisterFallbackOps.length
    : consumableRegisterTotal;

  return (
    <>
      {activeTab === 'CONSUMABLES_REGISTER' && (
        <div className="rounded-2xl border p-4 shadow-sm bg-white border-slate-200 text-slate-900 dark:bg-[#0f1218] dark:border-slate-800 dark:text-white">
          {/* Slim count chip instead of a serif banner header (the tab bar already
              names this register). */}
          <div className="flex items-center justify-end pb-2 mb-3 border-b border-slate-200 dark:border-slate-800">
            <span className="px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
              {consumableRegisterLoading ? '…' : consumableRegisterCount} Record(s)
            </span>
          </div>

          {/* Toolbar: shared inline FilterCard (search + branch/status/dates) */}
          <div className="mb-2">
            <FilterCard
              searchPlaceholder="Search reference, technician, work order, product, POP location or customer..."
              searchValue={consumableRegisterQuery}
              onSearchApply={setConsumableRegisterQuery}
              onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
              fetchPreview={fetchConsumablePreview}
              hasActiveFilters={
                Boolean(consumableRegisterQuery) || consumableRegisterBranch !== (selectedBranchId || 'ALL') || consumableRegisterStatus !== 'ALL' ||
                Boolean(consumableRegisterDateFrom) || Boolean(consumableRegisterDateTo)
              }
              onClearAll={() => {
                setConsumableRegisterQuery('');
                setConsumableRegisterBranch(selectedBranchId || 'ALL');
                setConsumableRegisterStatus('ALL');
                // Clearing the filters must not clear the period: an unbounded
                // read is a 400 (SCOPE_REQUIRED) under an ALL-branch header, so
                // this returns to the header year's window.
                applyIssueRange({
                  from: seededIssueWindow.current.from,
                  to: seededIssueWindow.current.to,
                });
              }}
              filterChildren={
                <>
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Branch</label>
                    <select
                      value={consumableRegisterBranch}
                      onChange={(e) => setConsumableRegisterBranch(e.target.value)}
                      className={`h-8 w-44 rounded-xl border px-3 text-xs font-semibold bg-white border-slate-300 dark:bg-slate-900 dark:border-slate-800 dark:text-white cursor-pointer`}
                    >
                      <option value="ALL">All Branches</option>
                      {branches.map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Status</label>
                    <select
                      value={consumableRegisterStatus}
                      onChange={(e) => setConsumableRegisterStatus(e.target.value)}
                      className={`h-8 w-36 rounded-xl border px-3 text-xs font-semibold bg-white border-slate-300 dark:bg-slate-900 dark:border-slate-800 dark:text-white cursor-pointer`}
                    >
                      <option value="ALL">All Statuses</option>
                      <option value="LOGGED">Logged</option>
                      <option value="CANCELLED">Reversed</option>
                    </select>
                  </div>
                  <div className="min-w-fit">
                    <PeriodRangeField
                      mode={dateMode}
                      label="Issue date"
                      startAriaLabel="Issue date from"
                      endAriaLabel="Issue date to"
                      requireEnd={false}
                      from={issueRange.draft.from}
                      to={issueRange.draft.to}
                      onChange={(next) => {
                        issueRange.setFrom(next.from);
                        issueRange.setTo(next.to);
                      }}
                      onApply={issueRange.apply}
                      pending={issueRange.pending}
                    />
                  </div>
                </>
              }
              rightChildren={
                <button
                  type="button"
                  disabled={Boolean(consumableRegisterError)}
                  title={
                    consumableRegisterError
                      ? 'Export is disabled until the register loads — a partial file would misstate the filtered set'
                      : 'Export every filtered register row to CSV'
                  }
                  onClick={async () => {
                    // Export every filtered row, not just the current page.
                    if (consumableRegisterError) {
                      showToast('Cannot export while the register is in an error state. Retry the page load first.');
                      return;
                    }
                    let exportOps: StockOperation[];
                    try {
                      const envelope = await api.getStockOperations({
                        type: 'CONSUMABLE_ISSUE',
                        branchId: consumableRegisterBranch !== 'ALL' ? consumableRegisterBranch : undefined,
                        status: consumableRegisterStatus,
                        query: (searchDraftRef.current ?? consumableRegisterQuery).trim() || undefined,
                        dateFromAD: consumableRegisterDateFrom || undefined,
                        dateToAD: consumableRegisterDateTo || undefined,
                        all: true,
                      }) as { data: StockOperation[] };
                      exportOps = envelope.data || [];
                    } catch (err: any) {
                      // Abort instead of silently exporting the visible page
                      // as if it were the whole filtered set.
                      showToast(`Export failed: ${err?.message || 'the full register could not be loaded'}. No file was written.`);
                      return;
                    }
                    exportToCSV(
                  'Consumables_Issue_Register',
                  exportOps.map((op) => ({
                    referenceNumber: op.referenceNumber,
                    dateAD: op.dateAD,
                    dateBS: op.dateBS,
                    branchId: op.branchId,
                    technician: op.technicianName || '',
                    workOrder: op.workOrderRef || '',
                    itemCount: (op.items || []).length,
                    totalValue: op.totalValue,
                    status: op.status || 'LOGGED',
                    reason: op.reason,
                  })),
                  [
                    { key: 'referenceNumber', label: 'Reference #' },
                    { key: 'dateAD', label: 'Date (AD)' },
                    { key: 'dateBS', label: 'Date (BS)' },
                    { key: 'branchId', label: 'Branch' },
                    { key: 'technician', label: 'Field Technician' },
                    { key: 'workOrder', label: 'Work Order' },
                    { key: 'itemCount', label: 'Line Items' },
                    { key: 'totalValue', label: 'Total Value (NPR)' },
                    { key: 'status', label: 'Status' },
                    { key: 'reason', label: 'Remarks / Reason' },
                  ]
                  );
                  }}
                className={`h-8 px-3 rounded-xl border text-xs font-bold bg-white border-slate-300 text-slate-600 hover:bg-slate-100 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 flex items-center gap-1.5 ${consumableRegisterError ? 'cursor-not-allowed opacity-40' : 'cursor-pointer'}`}
              >
                <Download className="h-4 w-4" />
                <span>Export CSV</span>
              </button>
              }
            />
          </div>

          {consumableRegisterError && (
            <div className="mb-3">
              <RegisterLoadError
                subject="this page of consumable issues"
                message={consumableRegisterError}
                hasCachedRows={consumableRegisterOps.length > 0}
                loading={consumableRegisterLoading}
                onRetry={consumablePager.reload}
              />
            </div>
          )}

          {consumableRegisterOps.length === 0 ? (
            <div className="p-8 rounded-xl border border-dashed border-slate-300 dark:border-slate-800 text-center text-slate-400">
              <ClipboardList className="h-8 w-8 mx-auto mb-2 text-slate-300 dark:text-slate-700" />
              <p>
                {consumableRegisterError
                  ? 'Consumable issue records could not be loaded. Use Retry above.'
                  : 'No consumable issue records match the current filters.'}
              </p>
            </div>
          ) : (
            <div className="bg-white dark:bg-[#0f1218] overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className={`font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800`}>
                  <tr>
                    <th className="px-2.5 py-2 w-8"></th>
                    <th className="px-2.5 py-2">Date</th>
                    <th className="px-2.5 py-2">Reference #</th>
                    <th className="px-2.5 py-2">Product(s) / Used Location / Customer</th>
                    <th className="px-2.5 py-2 text-center">Quantity</th>
                    <th className="px-2.5 py-2">Field Technician</th>
                    <th className="px-2.5 py-2">Remarks</th>
                    <th className="px-2.5 py-2 text-right">Value (NPR)</th>
                    <th className="px-2.5 py-2 text-center">Status</th>
                    <th className="px-2.5 py-2 text-center">Action</th>
                  </tr>
                </thead>
                <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
                  {consumableRegisterOps.map((op) => {
                    const items = (op.items || []) as ConsumableIssueItem[];
                    const isReversed = op.status === 'CANCELLED';
                    const canReverseHere =
                      isOperationAllowed('consumable-issue-reverse', currentUser?.role) &&
                      !isReversed &&
                      !op.id.startsWith('syn-');
                    const isExpanded = consumableRegisterExpandedId === op.id;

                    return (
                      <React.Fragment key={op.id}>
                        <tr className={`hover:bg-slate-200 dark:hover:bg-slate-800/40 ${isReversed ? 'opacity-60' : ''}`}>
                          <td className="p-2.5 text-center">
                            <button
                              type="button"
                              onClick={() => setConsumableRegisterExpandedId(isExpanded ? null : op.id)}
                              className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                              title={isExpanded ? 'Collapse line items' : 'Expand line items'}
                            >
                              {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                            </button>
                          </td>
                          <td className="p-2.5 font-mono text-slate-400 text-[11px] whitespace-nowrap">
                            {dateMode === 'BS' ? op.dateBS : op.dateAD}
                          </td>
                          <td className="p-2.5 font-mono font-bold text-amber-600 dark:text-amber-400 whitespace-nowrap">{op.referenceNumber}</td>
                          <td className="p-2.5 font-medium text-slate-900 dark:text-white">
                            {items.length === 1
                              ? items[0].productName
                              : `${items.length} line items — ${items[0]?.productName || 'Multiple'}${items.length > 1 ? ' + more' : ''}`}
                          </td>
                          <td className="p-2.5 text-center font-mono font-bold text-rose-600 dark:text-rose-400">
                            -{items.reduce((s, i) => s + (Number(i.quantity) || 0), 0)}
                          </td>
                          <td className="p-2.5 font-medium text-slate-700 dark:text-slate-300">{op.technicianName || 'N/A'}</td>
                          <td className="p-2.5 text-slate-500 dark:text-slate-400 max-w-[220px] truncate" title={op.reason}>{op.workOrderRef || op.reason}</td>
                          <td className="p-2.5 text-right font-mono font-bold text-slate-900 dark:text-white">{formatNPR(op.totalValue)}</td>
                          <td className="p-2.5 text-center">
                            {isReversed ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400" title={`Reversed by ${op.reversedBy || '—'}: ${op.reversalReason || ''}`}>
                                Reversed
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
                                Logged
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 text-center">
                            {canReverseHere ? (
                              <button
                                type="button"
                                onClick={() => handleReverseConsumableIssue(op)}
                                className="px-2.5 py-1 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 font-bold text-[10px] cursor-pointer flex items-center gap-1 mx-auto"
                                title="Reverse this consumable issue — return units to branch stock"
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>Reverse</span>
                              </button>
                            ) : (
                              <span className="text-[10px] text-slate-400">—</span>
                            )}
                          </td>
                        </tr>

                        {/* Expanded per-line detail: product / used-at / remarks */}
                        {isExpanded && (
                          <tr className="bg-slate-50 dark:bg-slate-900/60">
                            <td colSpan={10} className="px-6 py-3">
                              <div className="space-y-1.5">
                                {items.map((item) => (
                                  <div key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] border-b border-dashed border-slate-200 dark:border-slate-800 pb-1.5 last:border-0">
                                    <span className="font-bold text-slate-800 dark:text-slate-200">[{item.sku}] {item.productName}</span>
                                    <span className="font-mono text-slate-500">× {item.quantity} {item.unit || ''}</span>
                                    <span className="font-mono">{formatNPR(item.totalValue)}</span>
                                    {item.usedAtType === 'POP' && item.usedAtLocationName && (
                                      <span className="px-1.5 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 font-semibold">
                                        POP: {item.usedAtLocationName}
                                      </span>
                                    )}
                                    {item.usedAtType === 'CUSTOMER' && item.usedAtCustomerName && (
                                      <span className="px-1.5 py-0.5 rounded-md bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 font-semibold">
                                        Customer: {item.usedAtCustomerName}
                                      </span>
                                    )}
                                    {item.usedAtType === 'FIELD' && (
                                      <span className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 font-semibold">
                                        Field / Work Order
                                      </span>
                                    )}
                                    {item.remarks && <span className="text-slate-400 italic">“{item.remarks}”</span>}
                                  </div>
                                ))}
                                {isReversed && op.reversalReason && (
                                  <p className="text-[11px] text-rose-500 pt-1">
                                    Reversed by {op.reversedBy || '—'} on {op.reversedAtAD || '—'}: {op.reversalReason}
                                  </p>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <KeysetPagerFooter
            view={consumableView}
            totalRows={consumableRegisterTotal || undefined}
            hasMore={consumablePager.hasMore}
            loading={consumablePager.loadingMore}
            scopeError={consumablePager.scopeError ? consumablePager.error : ''}
          />
        </div>
      )}
    </>
  );
};
