import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MapPin, UserCheck, Building, Download, Undo2 } from 'lucide-react';
import { Asset, Branch, LocationRecord, User } from '../../types';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import { filterControlClass, filterLabelClass } from '../../components/common/styleConstants';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { useKeysetPager } from '../../hooks/useKeysetPager';
import { KeysetLoadMore } from '../../components/common/KeysetLoadMore';
import { RegisterLoadError } from '../../components/common/RegisterLoadError';
import { formatNPR } from '../../utils/nprFormat';
import { exportToCSV } from '../../utils/exportUtils';
import { getAllowedBranches, isOperationAllowed } from '../../utils/permissions';
import { useDialog } from '../../components/common/DialogProvider';
import { api } from '../../services/api';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useDeferredKey } from '../../components/common/KeepMounted';

interface AssetDeploymentsProps {
  /** ASSET-1: rows page through GET /api/fixed-assets/page?assigned=1. */
  refreshToken?: number;
  currentUser?: User | null;
  dateMode: 'BS' | 'AD';
  /** Marks the asset unassigned (back to ACTIVE stock) — same payload as StockOperations' unassign flow. */
  onUnassignAsset: (id: string, updates: Partial<Asset>) => Promise<void>;
}

/**
 * ASSET DEPLOYMENTS — operational register of every assigned fixed asset
 * (POP/network-site deployments AND customer rental CPEs).
 *
 * Exists separately from the finance Fixed Asset Register (depreciation/NBV
 * view) and from Serial Log (serialized devices only): assets WITHOUT serials
 * are invisible there, but fully tracked here once assigned.
 */
export const AssetDeployments: React.FC<AssetDeploymentsProps> = ({
  refreshToken: rawRefreshToken = 0,
  currentUser,
  dateMode,
  onUnassignAsset,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, locations } = useBootstrapData();
  const refreshToken = useDeferredKey('asset-deployments', rawRefreshToken);
  const { alert: alertDialog, confirm: confirmDialog, prompt: promptDialog } = useDialog();
  const [appliedSearch, setAppliedSearch] = useState('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  const [branchFilter, setBranchFilter] = useState('ALL');
  const [locationFilter, setLocationFilter] = useState('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'LOCATION' | 'CUSTOMER'>('ALL');
  // The all-branches read is bounded by the asset's acquisition window, and the
  // page API caps a consolidated read at 400 days, so the window is the same
  // shared register window (default: the header fiscal year) every other
  // register opens on.
  const period = useRegisterPeriodFilter();

  const allowedBranches = useMemo(() => getAllowedBranches(currentUser, branches), [currentUser, branches]);
  // Reversing a deployment is a write (`PATCH /api/assets/:id/status` is gated
  // on `assets-manage`), so the read-only register must not offer it. The
  // auditor gained this register on `assets-view` alone and holds no
  // `assets-manage`.
  const canReverse = isOperationAllowed('assets-manage', currentUser?.role);
  const popLocations = useMemo(
    () => locations.filter((l) => l.type === 'POP_SERVER_ROOM' || l.type === 'FIBER_NETWORK_NODE' || !l.type),
    [locations]
  );

  // Server-paged deployment register (ASSET-1): assigned rows only, filtered by
  // branch, deployment type, POP location and the indexed text search.
  const [retryToken, setRetryToken] = useState(0);

  // "All branches" is not a scope the page API accepts (the national installed
  // base is never read without one), so the all-branch view is scoped by the
  // acquisition window instead of by branch. Without it the request comes back
  // SCOPE_REQUIRED and the board used to render that as "No Asset Deployments
  // Found" over four deployed assets.
  const windowedAllBranches = branchFilter === 'ALL';
  const hasPeriod = Boolean(period.selection || (period.from && period.to));
  const pageParams = {
    branchId: windowedAllBranches ? undefined : branchFilter,
    query: appliedSearch || undefined,
    assigned: true,
    assignedType: typeFilter === 'ALL' ? undefined : typeFilter,
    assignedLocationId: locationFilter === 'ALL' ? undefined : locationFilter,
    acquisitionFrom: windowedAllBranches ? period.from || undefined : undefined,
    acquisitionTo: windowedAllBranches ? period.to || undefined : undefined,
  } as const;

  const pager = useKeysetPager<Asset, { totalItems?: number }>({
    // The page's aggregate travels as `meta`, which the pager clears whenever
    // the query changes.
    fetchPage: (cursor) =>
      api.getFixedAssetCursorPage(pageParams, cursor, 15).then((page) => ({ ...page, meta: page })),
    resetKey: [
      appliedSearch,
      branchFilter,
      locationFilter,
      typeFilter,
      period.selection ? JSON.stringify(period.selection) : '',
      period.from,
      period.to,
      refreshToken,
      retryToken,
    ].join('|'),
    // A consolidated read waits for the shared window; a branch read needs none.
    enabled: windowedAllBranches ? !period.scopePending && hasPeriod : true,
  });
  const { rows, loading, error: loadError, scopeError, loadingMore, hasMore, loadMore } = pager;
  // Deployments for the CURRENT query, from the page's `meta` (cleared on a
  // filter change) — never a previous filter's total.
  const totalItems = Number(pager.meta?.totalItems) || 0;

  /**
   * Reverse a deployment: clears the assignment and — server-side, guarded by
   * the asset's STOCK_OUT ledger row — restores one unit of branch stock,
   * writes a balanced restock ledger row, flips the unit's serial back to
   * IN_STOCK, and closes the rental CPE record for customer deployments.
   */
  const handleReverse = async (asset: Asset) => {
    const isCustomer = asset.assignedType === 'CUSTOMER';
    const reason = await promptDialog(
      `You are about to reverse deployment ${asset.tagNumber}.\n\n` +
        `● Asset: ${asset.name}\n` +
        `● Deployed to: ${isCustomer ? asset.assignedCustomerName || asset.assignedCustomerId : asset.assignedLocationName || asset.assignedLocationId}\n` +
        `● Branch: ${branches.find((b) => b.id === asset.branchId)?.name || asset.branchId}\n` +
        (isCustomer ? `● The rental CPE record for this deployment will be marked COLLECTED.\n` : '') +
        `Reversing clears the assignment and restores the unit to Available Stock. ` +
        `This action is logged to the audit trail under your credentials.`,
      {
        title: 'Reverse Asset Deployment — Safeguard',
        confirmLabel: 'Reverse Deployment',
        cancelLabel: 'Keep Deployment',
        placeholder: 'Required: reason for reversal (audit trail)',
      }
    );
    if (reason === null) return;
    if (!reason.trim()) {
      await confirmDialog('Reversal aborted — a reason is required as a safeguard.');
      return;
    }
    await onUnassignAsset(asset.id, {
      status: 'ACTIVE',
      assignedType: undefined,
      assignedLocationId: undefined,
      assignedLocationName: undefined,
      assignedCustomerId: undefined,
      assignedCustomerName: undefined,
      assignmentDateAD: undefined,
      assignmentDateBS: undefined,
      assignmentNotes: `Reversed: ${reason.trim()}`,
    });
  };

  const handleExport = async () => {
    let exportRows = rows;
    let truncated = false;
    try {
      const exported = await api.getFixedAssetExport({
        ...pageParams,
        query: (searchDraftRef.current ?? appliedSearch) || undefined,
      });
      exportRows = exported.data;
      truncated = Boolean(exported.truncated);
    } catch {
      // Keep the visible page rather than exporting nothing.
    }
    // ASSET-1: a capped export is reported, never silently cut at 20,000 rows.
    if (truncated) {
      await alertDialog(
        'The export was capped at 20,000 rows. Narrow the branch, type or search filters before exporting the rest.'
      );
    }
    exportToCSV({
      filename: 'Asset_Deployments',
      reportTitle: 'Asset Deployments (assigned fixed assets & rental CPEs)',
      branchName: branchFilter === 'ALL' ? 'All Branches' : branches.find((b) => b.id === branchFilter)?.name || branchFilter,
      generatedBy: currentUser?.name ? `${currentUser.name} (${currentUser.role})` : currentUser?.email || 'System User',
      data: exportRows.map((a) => ({
        tagNumber: a.tagNumber,
        name: a.name,
        category: a.category,
        deployedTo:
          a.assignedType === 'LOCATION'
            ? a.assignedLocationName || a.assignedLocationId || ''
            : a.assignedCustomerName || a.assignedCustomerId || '',
        deploymentType: a.assignedType === 'LOCATION' ? 'POP / Network Site' : 'Customer Site',
        branchName: branches.find((b) => b.id === a.branchId)?.name || a.branchId,
        assignedDateAD: a.assignmentDateAD || '',
        assignedDateBS: a.assignmentDateBS || '',
        notes: a.assignmentNotes || '',
        netBookValue: a.netBookValue,
      })),
      columns: [
        { key: 'tagNumber', label: 'Asset Tag' },
        { key: 'name', label: 'Asset Name' },
        { key: 'category', label: 'Category' },
        { key: 'deployedTo', label: 'Deployed To' },
        { key: 'deploymentType', label: 'Deployment Type' },
        { key: 'branchName', label: 'Branch' },
        { key: 'assignedDateAD', label: 'Assigned Date (AD)' },
        { key: 'assignedDateBS', label: 'Assigned Date (BS)' },
        { key: 'notes', label: 'Notes' },
        { key: 'netBookValue', label: 'NBV (NPR)' },
      ],
    });
  };

  return (
    <div className="space-y-3">
      <PageHeader
        title="Asset Deployments"
        description="Every assigned fixed asset — POP / network-site deployments and customer rental CPEs — including items without device serials (not visible in the Serial Log)."
        icon={<MapPin className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />}
        actions={
          <span className="px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-200 border border-indigo-200 dark:border-indigo-800">
            {totalItems.toLocaleString('en-IN')} Deployment{totalItems === 1 ? '' : 's'}
          </span>
        }
      />

      {/* Filters */}
      <FilterCard
        searchPlaceholder="Search asset tag, name, customer, location, or notes..."
        searchValue={appliedSearch}
        onSearchApply={setAppliedSearch}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        hasActiveFilters={
          Boolean(appliedSearch) || branchFilter !== 'ALL' || locationFilter !== 'ALL' || typeFilter !== 'ALL' ||
          !period.isDefault
        }
        onClearAll={() => {
          setAppliedSearch('');
          setBranchFilter('ALL');
          setLocationFilter('ALL');
          setTypeFilter('ALL');
          period.clearToFiscalYear();
        }}
        filterChildren={
          <>
            <div className="w-40">
              <label className={filterLabelClass}>Branch</label>
              <select
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
                className={`${filterControlClass} cursor-pointer`}
              >
                <option value="ALL">All Branches</option>
                {allowedBranches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
                ))}
              </select>
            </div>

            <div className="w-40">
              <label className={filterLabelClass}>POP location</label>
              <select
                value={locationFilter}
                onChange={(e) => setLocationFilter(e.target.value)}
                className={`${filterControlClass} cursor-pointer`}
              >
                <option value="ALL">All POP Locations</option>
                {popLocations.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </div>

            <div className="w-36">
              <label className={filterLabelClass}>Type</label>
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as 'ALL' | 'LOCATION' | 'CUSTOMER')}
                className={`${filterControlClass} cursor-pointer`}
              >
                <option value="ALL">All Types</option>
                <option value="LOCATION">POP / Network Site</option>
                <option value="CUSTOMER">Customer Site</option>
              </select>
            </div>
            <div role="group" aria-label="Asset acquired date range" className="flex items-end gap-2">
              <div className="min-w-fit">
                <PeriodRangeField
                  mode={dateMode}
                  label="Asset acquired"
                  startAriaLabel="Asset acquired from"
                  endAriaLabel="Asset acquired to"
                  requireEnd={false}
                  from={period.draft.from}
                  to={period.draft.to}
                  onChange={(next) => {
                    period.setFrom(next.from);
                    period.setTo(next.to);
                  }}
                  onApply={period.applyPeriod}
                  pending={period.pending}
                />
              </div>
              <div className="min-w-fit">
                <BsPeriodPicker
                  enabled={period.dualDateEnabled}
                  months={period.bsMonths}
                  fiscalYear={period.bsFiscalYear}
                  selection={period.pickerSelection}
                  onSelect={period.selectBsPeriod}
                />
              </div>
            </div>
          </>
        }
        footnote={
          <span>
            {loading
              ? 'Loading deployments…'
              : `Showing ${rows.length} loaded deployment${rows.length === 1 ? '' : 's'}${totalItems ? ` of ${totalItems.toLocaleString('en-IN')}` : ''}.`}
            {windowedAllBranches && period.from && period.to
              ? ` Window: ${period.from}..${period.to} — the all-branches read is limited to assets acquired inside it.`
              : ''}
          </span>
        }
        rightChildren={
          <button
            onClick={handleExport}
            className="h-8 px-3 rounded-lg border border-slate-300 bg-white dark:border-slate-700 dark:bg-[#0f1218] text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer flex items-center gap-1.5"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export CSV</span>
          </button>
        }
      />

      {loadError && !scopeError && (
        <RegisterLoadError
          subject="the asset deployments"
          message={loadError}
          hasCachedRows={rows.length > 0}
          loading={loading}
          onRetry={() => setRetryToken((n) => n + 1)}
        />
      )}

      {/* Table */}
      {scopeError ? (
        <div className="p-8 rounded-2xl border border-dashed text-center bg-white border-amber-300 text-slate-500 dark:bg-[#0f1218] dark:border-amber-900 dark:text-slate-400">
          <Building className="h-9 w-9 mx-auto mb-2 text-amber-300 dark:text-amber-800" />
          <h3 className="font-bold text-xs text-slate-800 dark:text-slate-200">Choose a branch to read the deployments</h3>
          <p className="text-[11px] text-slate-400 max-w-md mx-auto mt-0.5">
            {loadError || 'This register needs a branch, a bounded date range or one customer before it reads the installed base.'}
          </p>
        </div>
      ) : rows.length === 0 ? (
        <div className="p-8 rounded-2xl border border-dashed text-center bg-white border-slate-300 text-slate-500 dark:bg-[#0f1218] dark:border-slate-800 dark:text-slate-400">
          <Building className="h-9 w-9 mx-auto mb-2 text-slate-300 dark:text-slate-700" />
          <h3 className="font-bold text-xs text-slate-800 dark:text-slate-200">No Asset Deployments Found</h3>
          <p className="text-[11px] text-slate-400 max-w-md mx-auto mt-0.5">
            {loading
              ? 'Loading asset deployments…'
              : 'No assigned assets match the current filters. Deployed assets appear here the moment they are assigned from the Assign Fixed Asset form.'}
          </p>
        </div>
      ) : (
        <div className="rounded-2xl border overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800">
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800">
                <tr>
                  <th className="px-2.5 py-2">Asset Tag</th>
                  <th className="px-2.5 py-2">Asset</th>
                  <th className="px-2.5 py-2">Category</th>
                  <th className="px-2.5 py-2">Deployed To</th>
                  <th className="px-2.5 py-2">Type</th>
                  <th className="px-2.5 py-2">Branch</th>
                  <th className="px-2.5 py-2">Assigned ({dateMode})</th>
                  <th className="px-2.5 py-2 text-right">NBV (NPR)</th>
                  {canReverse && <th className="px-2.5 py-2 text-center">Action</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {rows.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-200/60 dark:hover:bg-slate-800/40">
                    <td className="p-2.5 font-mono font-bold text-indigo-600 dark:text-indigo-400">{a.tagNumber}</td>
                    <td className="p-2.5 font-bold text-slate-900 dark:text-white">
                      {a.name}
                      {a.assignmentNotes && (
                        <div className="text-[10px] text-slate-400 italic font-normal truncate max-w-[220px]">{a.assignmentNotes}</div>
                      )}
                    </td>
                    <td className="p-2.5 text-slate-500">{a.category}</td>
                    <td className="p-2.5 font-semibold text-slate-800 dark:text-slate-200">
                      <span className="flex items-center gap-1.5">
                        {a.assignedType === 'LOCATION' ? (
                          <MapPin className="h-3 w-3 text-indigo-500 shrink-0" />
                        ) : (
                          <UserCheck className="h-3 w-3 text-purple-500 shrink-0" />
                        )}
                        <span className="truncate max-w-[220px]">
                          {a.assignedType === 'LOCATION'
                            ? a.assignedLocationName || a.assignedLocationId
                            : a.assignedCustomerName || a.assignedCustomerId}
                        </span>
                      </span>
                    </td>
                    <td className="p-2.5">
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                        a.assignedType === 'LOCATION'
                          ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/30'
                          : 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30'
                      }`}>
                        {a.assignedType === 'LOCATION' ? 'POP / Node' : 'Customer'}
                      </span>
                    </td>
                    <td className="p-2.5 text-slate-500">{branches.find((b) => b.id === a.branchId)?.name || a.branchId}</td>
                    <td className="p-2.5 font-mono text-slate-400 text-[11px]">
                      {dateMode === 'BS' ? a.assignmentDateBS || '—' : a.assignmentDateAD || '—'}
                    </td>
                    <td className="p-2.5 text-right font-mono font-bold text-slate-900 dark:text-white">{formatNPR(a.netBookValue)}</td>
                    {canReverse && (
                      <td className="p-2.5 text-center">
                        <button
                          onClick={() => handleReverse(a)}
                          className="text-rose-600 dark:text-rose-400 hover:underline font-bold cursor-pointer text-[11px] inline-flex items-center gap-1"
                        >
                          <Undo2 className="h-3 w-3" />
                          Reverse
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <KeysetLoadMore
            loaded={rows.length}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
            scopeError={scopeError ? loadError : ''}
          />
        </div>
      )}
    </div>
  );
};

export default AssetDeployments;
