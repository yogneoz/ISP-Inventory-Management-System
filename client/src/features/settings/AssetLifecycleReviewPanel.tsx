/**
 * Asset Lifecycle Review — the Phase 4 staged-event queue, embedded in the
 * Workflow page.
 *
 * Server authority is the contract: the list, its total and its badge counts
 * are already filtered by the caller's grants and branch scope. This panel
 * additionally hides what the caller cannot act on (buttons disabled with the
 * reason shown) so a row is never presented as actionable when it is not.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Barcode,
  CheckCircle2,
  Clock,
  MapPin,
  PackageCheck,
  RefreshCw,
  Search,
  ShieldCheck,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react';
import type { User } from '../../types';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { getAllowedBranches, hasGlobalBranchScope } from '../../utils/permissions';
import { useBootstrapData } from '../../contexts/AppProviders';
import { TablePagination } from '../../components/common/TablePagination';
import { ModalPanel } from '../../components/common/ModalPanel';
import {
  applyAssetReviewEvent,
  getAssetCustody,
  getAssetCustodyBySerial,
  getAssetReviewQueue,
  rejectAssetReviewEvent,
  type AssetCustody,
  type AssetReviewQueueCounts,
  type AssetReviewQueuePage,
  type AssetReviewQueueRow,
} from '../../services/api/inventory';

interface AssetLifecycleReviewPanelProps {
  currentUser?: User | null;
  dateMode: 'BS' | 'AD';
  canReviewLifecycle: boolean;
  canApproveCapitalization: boolean;
  /** Register counter from App's SSE handler; any change re-reads the queue. */
  sseRefreshKey?: number;
  onCountsChange?: (counts: AssetReviewQueueCounts) => void;
}

const EVENT_TYPES = ['INSTALL', 'SWAP_OUT', 'SWAP_IN', 'RETURN', 'CAPITALIZE'] as const;
const STATUSES = ['PENDING_REVIEW', 'APPLIED', 'REJECTED'] as const;

const EVENT_LABEL: Record<string, string> = {
  INSTALL: 'Install at customer',
  SWAP_OUT: 'Swap out (defective unit)',
  SWAP_IN: 'Swap in (replacement unit)',
  RETURN: 'Return to shelf',
  CAPITALIZE: 'Capitalise acquisition',
  TRANSFER: 'Transfer',
  WRITE_OFF: 'Write off',
  REINSTALL: 'Reinstall',
};

const KIND_STYLE: Record<string, string> = {
  LIFECYCLE: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800',
  CAPITALIZATION: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
};

const STATUS_STYLE: Record<string, string> = {
  PENDING_REVIEW: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
  APPLIED: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
  REJECTED: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
};

function kindLabel(kind: string): string {
  return kind === 'CAPITALIZATION' ? 'CAPITALIZATION' : 'CUSTODY';
}

function actorLabel(row: AssetReviewQueueRow): string {
  const source = row.source ? ` · ${row.source}` : '';
  return `${row.requested_by || 'unknown'}${source}`;
}

/**
 * The decision pair a caller cannot use, shown on the queue card whose grant is
 * missing. The server already withholds that kind's rows, so this is where a
 * single-grant reviewer meets the gate: a real disabled control with the reason
 * next to it, instead of a row that looks actionable and then 403s.
 */
const DisabledDecision: React.FC<{ label: string }> = ({ label }) => (
  <div className="mt-2 flex items-center gap-1.5" role="group" aria-label={label}>
    <button
      type="button"
      disabled
      className="px-2 py-1 rounded-lg bg-slate-200 text-slate-600 text-[10px] font-extrabold cursor-not-allowed dark:bg-slate-800 dark:text-slate-300"
    >
      Apply
    </button>
    <button
      type="button"
      disabled
      className="px-2 py-1 rounded-lg border border-slate-300 text-slate-600 text-[10px] font-extrabold cursor-not-allowed dark:border-slate-700 dark:text-slate-300"
    >
      Reject
    </button>
  </div>
);

export const AssetLifecycleReviewPanel: React.FC<AssetLifecycleReviewPanelProps> = ({
  currentUser,
  dateMode,
  canReviewLifecycle,
  canApproveCapitalization,
  sseRefreshKey,
  onCountsChange,
}) => {
  const { branches } = useBootstrapData();

  const [status, setStatus] = useState<string>('PENDING_REVIEW');
  const [reviewKind, setReviewKind] = useState<'ALL' | 'LIFECYCLE' | 'CAPITALIZATION'>('ALL');
  const [eventType, setEventType] = useState<string>('ALL');
  const [branchId, setBranchId] = useState<string>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(15);

  const [data, setData] = useState<AssetReviewQueuePage | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** Rows whose CAPITALIZATION apply answered the expected 409. */
  const [notApplied, setNotApplied] = useState<Record<string, string>>({});

  const [applyTarget, setApplyTarget] = useState<AssetReviewQueueRow | null>(null);
  const [custody, setCustody] = useState<AssetCustody | null>(null);
  const [custodyLoading, setCustodyLoading] = useState(false);
  const [custodyError, setCustodyError] = useState<string | null>(null);
  const [applyNote, setApplyNote] = useState('');
  const [applyError, setApplyError] = useState<string | null>(null);

  const [rejectTarget, setRejectTarget] = useState<AssetReviewQueueRow | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);

  const [busyId, setBusyId] = useState<string | null>(null);

  const globalScope = hasGlobalBranchScope(currentUser);
  const branchOptions = useMemo(() => getAllowedBranches(currentUser, branches), [currentUser, branches]);
  const branchName = useMemo(
    () => branches.find((b) => b.id === currentUser?.branchId)?.name || currentUser?.branchId || 'All branches',
    [branches, currentUser?.branchId]
  );

  // A branch filter select is offered only to HQ/all-scope accounts; a branch
  // account is already pinned server-side, and its own branch is shown instead.
  useEffect(() => {
    if (!globalScope) setBranchId('ALL');
  }, [globalScope]);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await getAssetReviewQueue({
        status,
        kind: reviewKind,
        eventType: eventType as any,
        branchId: globalScope ? branchId : 'ALL',
        search,
        page,
        pageSize,
      });
      setData(result);
      onCountsChange?.(result.counts);
    } catch (error: any) {
      setLoadError(error?.message || 'The asset review queue could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [status, reviewKind, eventType, branchId, search, page, pageSize, globalScope, sseRefreshKey, onCountsChange]);

  useEffect(() => {
    void load();
  }, [load]);

  // Any filter change restarts at page 1, so a filter never lands on a page
  // that no longer exists.
  useEffect(() => {
    setPage(1);
  }, [status, reviewKind, eventType, branchId, search, pageSize]);

  const rows = data?.rows || [];
  const total = data?.total || 0;
  const count = data?.counts;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(total, page * pageSize);

  const openApply = async (row: AssetReviewQueueRow) => {
    setApplyTarget(row);
    setApplyNote('');
    setApplyError(null);
    setCustody(null);
    setCustodyError(null);
    if (!row.asset_id && !row.device_serial) return;
    setCustodyLoading(true);
    try {
      const record = row.asset_id
        ? await getAssetCustody(row.asset_id)
        : await getAssetCustodyBySerial(String(row.device_serial));
      setCustody(record);
    } catch (error: any) {
      setCustodyError(error?.message || 'The custody record could not be loaded.');
    } finally {
      setCustodyLoading(false);
    }
  };

  const confirmApply = async () => {
    if (!applyTarget) return;
    const target = applyTarget;
    setBusyId(target.id);
    setApplyError(null);
    try {
      await applyAssetReviewEvent(target.id, applyNote.trim() || undefined);
      setNotApplied((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      setApplyTarget(null);
      setNotice(
        `Applied ${EVENT_LABEL[target.event_type] || target.event_type} for ${
          target.device_serial || target.asset_tag_number || target.asset_id || 'the unit'
        }.`
      );
      await load();
    } catch (error: any) {
      // The one expected refusal: a CAPITALIZATION event has no ledger path in
      // Phase 4. It is not a failure to retry — the row stays pending and the
      // reason is shown on the row, never as a generic error toast.
      if (target.review_kind === 'CAPITALIZATION' && error?.status === 409) {
        setNotApplied((prev) => ({
          ...prev,
          [target.id]: error?.message || 'Capitalisation is not applied from this queue.',
        }));
        setApplyTarget(null);
        setNotice(null);
        await load();
      } else {
        setApplyError(error?.message || 'The event could not be applied.');
      }
    } finally {
      setBusyId(null);
    }
  };

  const confirmReject = async (event?: React.FormEvent) => {
    if (event) event.preventDefault();
    if (!rejectTarget) return;
    const reason = rejectReason.trim();
    if (reason.length < 5) {
      setRejectError('A rejection needs a reason of at least 5 characters.');
      return;
    }
    const target = rejectTarget;
    setBusyId(target.id);
    setRejectError(null);
    try {
      await rejectAssetReviewEvent(target.id, reason);
      setRejectTarget(null);
      setRejectReason('');
      setNotice(`Rejected ${EVENT_LABEL[target.event_type] || target.event_type} for ${target.device_serial || target.asset_id}.`);
      await load();
    } catch (error: any) {
      setRejectError(error?.message || 'The event could not be rejected.');
    } finally {
      setBusyId(null);
    }
  };

  const canActOn = (row: AssetReviewQueueRow) =>
    row.review_kind === 'CAPITALIZATION' ? canApproveCapitalization : canReviewLifecycle;

  const disabledHint = (row: AssetReviewQueueRow) =>
    row.review_kind === 'CAPITALIZATION'
      ? 'Needs the finance capitalisation grant'
      : 'Needs the store asset-review grant';

  return (
    <div className="space-y-4">
      {notice && (
        <div className="p-3 rounded-xl bg-emerald-600 text-white font-bold text-xs flex items-center justify-between shadow-lg">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{notice}</span>
          </div>
          <button type="button" onClick={() => setNotice(null)} className="p-1 rounded-lg hover:bg-white/20 cursor-pointer">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Actionable pending counts: the same server-filtered numbers the badge uses. */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="p-3.5 rounded-xl border bg-amber-50/60 border-amber-200/80 dark:bg-slate-800/40 dark:border-slate-700">
          <div className="flex items-center justify-between text-xs font-bold text-amber-700 dark:text-amber-400">
            <span>Pending you can action</span>
            <Clock className="h-4 w-4" />
          </div>
          <div className="text-xl font-black text-amber-900 dark:text-amber-200 mt-1">{count?.total ?? 0}</div>
          <div className="text-[10px] font-medium text-amber-700/80 dark:text-amber-400/80">
            {globalScope ? 'All branches in your scope' : branchName}
          </div>
        </div>
        <div className="p-3.5 rounded-xl border bg-indigo-50/60 border-indigo-200/80 dark:bg-slate-800/40 dark:border-slate-700">
          <div className="flex items-center justify-between text-xs font-bold text-indigo-700 dark:text-indigo-300">
            <span>Custody events</span>
            <PackageCheck className="h-4 w-4" />
          </div>
          <div className="text-xl font-black text-indigo-900 dark:text-indigo-200 mt-1">{count?.lifecycle ?? 0}</div>
          <div className="text-[10px] font-medium text-indigo-700/80 dark:text-indigo-300/80">
            {canReviewLifecycle ? 'Apply or reject with assets-review' : 'Needs assets-review'}
          </div>
          {!canReviewLifecycle && <DisabledDecision label="Custody decisions need assets-review" />}
        </div>
        <div className="p-3.5 rounded-xl border bg-emerald-50/60 border-emerald-200/80 dark:bg-slate-800/40 dark:border-slate-700">
          <div className="flex items-center justify-between text-xs font-bold text-emerald-700 dark:text-emerald-300">
            <span>Capitalisations</span>
            <ShieldCheck className="h-4 w-4" />
          </div>
          <div className="text-xl font-black text-emerald-900 dark:text-emerald-200 mt-1">{count?.capitalization ?? 0}</div>
          <div className="text-[10px] font-medium text-emerald-700/80 dark:text-emerald-300/80">
            {canApproveCapitalization ? 'Apply or reject with the finance grant' : 'Needs assets-capitalize-approve'}
          </div>
          {!canApproveCapitalization && (
            <DisabledDecision label="Capitalisation decisions need assets-capitalize-approve" />
          )}
        </div>
      </div>

      {/* Filters: status, review kind, event type, branch and search. */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
            Status
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="ml-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-bold text-slate-800 dark:text-slate-100"
            >
              <option value="ALL">All statuses</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s === 'PENDING_REVIEW' ? 'Pending review' : s === 'APPLIED' ? 'Applied' : 'Rejected'}
                </option>
              ))}
            </select>
          </label>

          <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
            Kind
            <select
              value={reviewKind}
              onChange={(e) => setReviewKind(e.target.value as any)}
              className="ml-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-bold text-slate-800 dark:text-slate-100"
            >
              <option value="ALL">All kinds</option>
              {canReviewLifecycle && <option value="LIFECYCLE">Custody (LIFECYCLE)</option>}
              {canApproveCapitalization && <option value="CAPITALIZATION">Capitalisation</option>}
            </select>
          </label>

          <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
            Event
            <select
              value={eventType}
              onChange={(e) => setEventType(e.target.value)}
              className="ml-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-bold text-slate-800 dark:text-slate-100"
            >
              <option value="ALL">All events</option>
              {EVENT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>

          <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
            Branch
            {globalScope ? (
              <select
                value={branchId}
                onChange={(e) => setBranchId(e.target.value)}
                className="ml-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-bold text-slate-800 dark:text-slate-100"
              >
                <option value="ALL">All branches</option>
                {branchOptions.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="ml-1.5 text-[11px] font-bold text-slate-700 dark:text-slate-200">{branchName}</span>
            )}
          </label>

          <div className="relative flex-1 min-w-[180px]">
            <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Serial, tag, asset, requester, customer"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-2 py-1.5 text-[11px] text-slate-800 dark:text-slate-100"
            />
          </div>

          <button
            type="button"
            onClick={() => void load()}
            className="ml-auto px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white dark:border-slate-700 dark:bg-[#0f1218] text-[11px] font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {loadError && (
          <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-bold flex items-center gap-1.5 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300">
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>{loadError}</span>
          </div>
        )}
      </div>

      <div className="bg-white dark:bg-[#0f1218] overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
        <table className="w-full text-left border-collapse">
          <thead className="bg-slate-100/80 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300">
            <tr>
              <th className="px-2.5 py-2 text-[11px] font-extrabold">Event</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold">Serial / Asset</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold">Target custody</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold">Occurred on (AD / BS)</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold">Requester</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold">Branch</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold text-center">Status</th>
              <th className="px-2.5 py-2 text-[11px] font-extrabold text-center">Decision</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
            {loading && rows.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-8 text-center text-xs font-semibold text-slate-500">
                  <RefreshCw className="h-4 w-4 animate-spin inline mr-2" />
                  Loading staged asset events…
                </td>
              </tr>
            )}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-8 text-center text-xs font-semibold text-slate-500">
                  No staged asset events match these filters.
                </td>
              </tr>
            )}

            {rows.map((row) => {
              const allowed = canActOn(row);
              const pending = row.status === 'PENDING_REVIEW';
              const notAppliedReason = notApplied[row.id];
              return (
                <tr key={row.id} className="align-top hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="px-2.5 py-2">
                    <div className="flex items-center gap-1.5 font-extrabold text-[11px] text-slate-900 dark:text-slate-100">
                      <PackageCheck className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                      <span>{row.event_type}</span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{EVENT_LABEL[row.event_type] || row.event_type}</div>
                    <span
                      className={`mt-1 inline-flex px-1.5 py-0.5 rounded border text-[10px] font-extrabold ${KIND_STYLE[row.review_kind] || KIND_STYLE.LIFECYCLE}`}
                    >
                      {kindLabel(row.review_kind)}
                    </span>
                  </td>

                  <td className="px-2.5 py-2">
                    <div className="flex items-center gap-1 font-mono font-bold text-[11px] text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      <Barcode className="h-3 w-3 text-slate-400" />
                      <span>{row.device_serial || '—'}</span>
                    </div>
                    <div className="text-[10px] text-slate-600 dark:text-slate-400 mt-0.5">
                      {row.asset_tag_number || row.asset_id || 'No asset row'}
                    </div>
                    {row.asset_name && <div className="text-[10px] text-slate-500 dark:text-slate-400">{row.asset_name}</div>}
                    {row.work_order_no && (
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">WO {row.work_order_no}</div>
                    )}
                  </td>

                  <td className="px-2.5 py-2">
                    <div className="flex items-start gap-1 text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                      <MapPin className="h-3 w-3 mt-0.5 text-slate-400 shrink-0" />
                      <span>{row.to_location_label || row.customer_display_name || '—'}</span>
                    </div>
                    <div className="flex items-center gap-1 text-[10px] text-slate-500 mt-0.5">
                      {row.from_location_label || row.from_location_kind || '—'}
                      <ArrowRight className="h-2.5 w-2.5" />
                      <span>{row.to_location_kind || '—'}</span>
                    </div>
                  </td>

                  <td className="px-2.5 py-2">
                    <div className="text-[11px] font-bold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                      {dateMode === 'BS'
                        ? formatDualDate(row.occurred_on_ad, 'BS')
                        : row.occurred_on_ad}
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 mt-0.5 whitespace-nowrap">
                      AD {row.occurred_on_ad} · BS {row.occurred_on_bs || '—'}
                    </div>
                  </td>

                  <td className="px-2.5 py-2">
                    <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                      <UserCheck className="h-3 w-3 text-slate-400" />
                      <span className="truncate max-w-[160px]">{actorLabel(row)}</span>
                    </div>
                    {row.source_ref && (
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono truncate max-w-[160px]">{row.source_ref}</div>
                    )}
                  </td>

                  <td className="px-2.5 py-2 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    {row.branch_name || row.branch_id}
                  </td>

                  <td className="px-2.5 py-2 text-center">
                    <span
                      className={`inline-flex px-1.5 py-0.5 rounded border text-[10px] font-extrabold ${STATUS_STYLE[row.status] || ''}`}
                    >
                      {row.status === 'PENDING_REVIEW' ? 'PENDING' : row.status}
                    </span>
                    {row.status !== 'PENDING_REVIEW' && row.reviewed_by && (
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-1">by {row.reviewed_by}</div>
                    )}
                    {row.rejection_reason && (
                      <div className="text-[10px] text-rose-600 dark:text-rose-400 mt-1 max-w-[140px] mx-auto">
                        {row.rejection_reason}
                      </div>
                    )}
                  </td>

                  <td className="px-2.5 py-2">
                    {!pending ? (
                      <div className="text-center text-[10px] font-bold text-slate-500 dark:text-slate-400">
                        {row.applied_at ? `Applied ${String(row.applied_at).slice(0, 10)}` : 'Closed'}
                      </div>
                    ) : allowed ? (
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyId === row.id}
                            onClick={() => void openApply(row)}
                            className="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-extrabold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3 w-3" />
                            <span>Apply</span>
                          </button>
                          <button
                            type="button"
                            disabled={busyId === row.id}
                            onClick={() => {
                              setRejectTarget(row);
                              setRejectReason('');
                              setRejectError(null);
                            }}
                            className="px-2 py-1 rounded-lg border border-rose-300 text-rose-700 hover:bg-rose-50 text-[10px] font-extrabold flex items-center gap-1 cursor-pointer disabled:opacity-50 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/40"
                          >
                            <XCircle className="h-3 w-3" />
                            <span>Reject</span>
                          </button>
                        </div>
                        {notAppliedReason && (
                          <div className="mt-1 max-w-[190px] text-[10px] font-bold text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 rounded px-1.5 py-1">
                            Not applied from this queue: {notAppliedReason}
                          </div>
                        )}
                        {row.last_error && !notAppliedReason && (
                          <div className="mt-1 max-w-[190px] text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                            Last refusal: {row.last_error}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex items-center gap-1.5 opacity-50">
                          <span className="px-2 py-1 rounded-lg bg-slate-200 text-slate-500 text-[10px] font-extrabold dark:bg-slate-800 dark:text-slate-400">
                            Apply
                          </span>
                          <span className="px-2 py-1 rounded-lg border border-slate-300 text-slate-500 text-[10px] font-extrabold dark:border-slate-700 dark:text-slate-400">
                            Reject
                          </span>
                        </div>
                        <div className="text-[10px] font-bold text-slate-500 dark:text-slate-400 text-center max-w-[150px]">
                          {disabledHint(row)}
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <TablePagination
        page={page}
        pageCount={pageCount}
        totalItems={total}
        rangeStart={rangeStart}
        rangeEnd={rangeEnd}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        className="mt-1"
      />

      {/* Apply: custody is loaded for verification before the decision commits. */}
      {applyTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <ModalPanel
            label={`Apply ${applyTarget.event_type} for ${applyTarget.device_serial || applyTarget.asset_id || 'the unit'}`}
            onClose={() => setApplyTarget(null)}
            className="bg-white dark:bg-slate-900 rounded-3xl max-w-2xl w-full border border-slate-200 dark:border-slate-800 shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center gap-2.5 text-emerald-600 font-extrabold text-base pb-2 border-b border-slate-200 dark:border-slate-800">
              <PackageCheck className="h-6 w-6" />
              <span>
                Verify custody before applying {applyTarget.event_type}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 space-y-1">
                <div className="font-extrabold text-slate-900 dark:text-slate-100">{applyTarget.device_serial || 'No serial'}</div>
                <div className="text-slate-600 dark:text-slate-400">
                  Asset: {applyTarget.asset_tag_number || applyTarget.asset_id || '—'}
                </div>
                <div className="text-slate-600 dark:text-slate-400">Target: {applyTarget.to_location_label || applyTarget.to_location_kind || '—'}</div>
                <div className="text-slate-600 dark:text-slate-400">
                  Occurred: AD {applyTarget.occurred_on_ad} · BS {applyTarget.occurred_on_bs}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 space-y-1">
                <div className="font-extrabold text-slate-900 dark:text-slate-100 flex items-center gap-1">
                  <ShieldCheck className="h-3.5 w-3.5 text-indigo-500" />
                  Current custody (v_serial_custody)
                </div>
                {custodyLoading && <div className="text-slate-500">Loading the custody register…</div>}
                {custodyError && (
                  <div className="text-amber-700 dark:text-amber-400 font-semibold">{custodyError}</div>
                )}
                {custody && (
                  <>
                    <div className="text-slate-600 dark:text-slate-400">
                      Status: <strong>{custody.serial_status || custody.status || '—'}</strong>
                    </div>
                    <div className="text-slate-600 dark:text-slate-400">
                      Held at: <strong>{custody.location_name || custody.location_kind || '—'}</strong>
                    </div>
                    <div className="text-slate-600 dark:text-slate-400">
                      Customer: <strong>{custody.customer_name || custody.assigned_customer_name || '—'}</strong>
                    </div>
                    <div className="text-slate-600 dark:text-slate-400">
                      Installed: <strong>{custody.installed_date_ad || '—'}</strong>
                      {custody.installed_date_bs ? ` (BS ${custody.installed_date_bs})` : ''}
                    </div>
                    <div className="text-slate-600 dark:text-slate-400">
                      Warranty — vendor {custody.vendor_warranty_expiry_ad || '—'} · seller{' '}
                      {custody.seller_warranty_expiry_ad || '—'}
                    </div>
                  </>
                )}
              </div>
            </div>

            {custody?.timeline && custody.timeline.length > 0 && (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
                <div className="px-3 py-1.5 bg-slate-100 dark:bg-slate-800 text-[10px] font-extrabold text-slate-600 dark:text-slate-300">
                  Recent lifecycle timeline
                </div>
                <ul className="divide-y divide-slate-100 dark:divide-slate-800 max-h-40 overflow-y-auto">
                  {custody.timeline.slice(0, 8).map((entry) => (
                    <li key={entry.id} className="px-3 py-1.5 text-[10px] flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-700 dark:text-slate-200">{entry.event_type}</span>
                      <span className="text-slate-500">{entry.status}</span>
                      <span className="font-mono text-slate-500 dark:text-slate-400">
                        {entry.occurred_on_ad}
                        {entry.occurred_on_bs ? ` / ${entry.occurred_on_bs}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300">
              Review note (optional)
              <textarea
                rows={2}
                value={applyNote}
                onChange={(e) => setApplyNote(e.target.value)}
                placeholder="Why this event is being applied…"
                className="mt-1 w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-slate-800 dark:text-slate-100"
              />
            </label>

            {applyError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-bold flex items-center gap-1.5 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>{applyError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setApplyTarget(null)}
                disabled={busyId === applyTarget.id}
                className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                Keep pending
              </button>
              <button
                type="button"
                onClick={() => void confirmApply()}
                disabled={busyId === applyTarget.id || custodyLoading}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-md shadow-emerald-600/20 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {busyId === applyTarget.id ? (
                  <>
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    <span>Applying…</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Confirm & Apply</span>
                  </>
                )}
              </button>
            </div>
          </ModalPanel>
        </div>
      )}

      {/* Reject: the reason is mandatory and matches the server's 5-char floor. */}
      {rejectTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <ModalPanel
            label={`Reject ${rejectTarget.event_type} for ${rejectTarget.device_serial || rejectTarget.asset_id || 'the unit'}`}
            onClose={() => setRejectTarget(null)}
            className="bg-white dark:bg-slate-900 rounded-3xl max-w-lg w-full border border-slate-200 dark:border-slate-800 shadow-2xl p-6 space-y-4"
          >
            <div className="flex items-center gap-2.5 text-rose-600 font-extrabold text-base pb-2 border-b border-slate-200 dark:border-slate-800">
              <XCircle className="h-6 w-6" />
              <span>Reject staged event</span>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 text-[11px] space-y-1">
              <div className="font-bold text-slate-900 dark:text-slate-100">
                {rejectTarget.event_type} · {rejectTarget.device_serial || rejectTarget.asset_id}
              </div>
              <div className="text-slate-600 dark:text-slate-400">
                {rejectTarget.branch_name || rejectTarget.branch_id} · {rejectTarget.occurred_on_ad} (AD) /{' '}
                {rejectTarget.occurred_on_bs} (BS)
              </div>
              <div className="text-slate-600 dark:text-slate-400">Requested by {rejectTarget.requested_by}</div>
            </div>

            <form onSubmit={confirmReject} className="space-y-3">
              <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-300">
                Rejection reason (required, at least 5 characters)
                <textarea
                  rows={3}
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="e.g. Serial does not match the work order; re-stage with the correct unit."
                  className="mt-1 w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-slate-800 dark:text-slate-100"
                />
              </label>
              {rejectReason.trim().length > 0 && rejectReason.trim().length < 5 && (
                <div className="text-[10px] font-bold text-amber-700 dark:text-amber-400">
                  {5 - rejectReason.trim().length} more character(s) needed.
                </div>
              )}
              {rejectError && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-bold dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300">
                  {rejectError}
                </div>
              )}
              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setRejectTarget(null)}
                  disabled={busyId === rejectTarget.id}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                >
                  Keep pending
                </button>
                <button
                  type="submit"
                  disabled={busyId === rejectTarget.id || rejectReason.trim().length < 5}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold shadow-md shadow-rose-600/20 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {busyId === rejectTarget.id ? (
                    <>
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      <span>Rejecting…</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-3.5 w-3.5" />
                      <span>Confirm Reject</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}
    </div>
  );
};
