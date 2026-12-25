import React, { useEffect, useRef, useState } from 'react';
import { Asset, Branch, CompanyProfile, FixedAssetGroup, FixedAssetTotals, User } from '../../types';
import { api } from '../../services/api';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { exportToCSV } from '../../utils/exportUtils';
import { calculateFixedAssetValues } from '../../utils/depreciation';
import { formatNPRPrecise } from '../../utils/nprFormat';
import { DocumentLetterhead } from '../../components/common/DocumentLetterhead';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import {
  Calculator,
  CheckCircle2,
  Download,
  Printer,
  TrendingDown,
  Landmark,
  ChevronDown,
  ChevronRight,
  Calendar,
  Layers,
  FileText,
  X,
} from 'lucide-react';
import { KpiStrip } from '../../components/common/KpiStrip';
import { useKeysetPager } from '../../hooks/useKeysetPager';
import { KeysetLoadMore } from '../../components/common/KeysetLoadMore';
import { RegisterLoadError } from '../../components/common/RegisterLoadError';
import { useDialog } from '../../components/common/DialogProvider';
import { ModalPanel } from '../../components/common/ModalPanel';
import { isOperationAllowed } from '../../utils/permissions';
import { getRowActivationProps, ROW_FOCUS_CLASS } from '../../utils/interactiveRow';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useDeferredKey } from '../../components/common/KeepMounted';

const ZERO_TOTALS: FixedAssetTotals = { acquisitionCost: 0, accumulatedDepreciation: 0, netBookValue: 0 };

interface DepreciationRegisterProps {
  /** ASSET-1: grouped summary + overview from the server; date-wise view paged. */
  refreshToken?: number;
  selectedBranchId: string;
  asOfDateAD?: string;
  dateMode: 'BS' | 'AD';
  currentUser?: User | null;
}

export const DepreciationRegister: React.FC<DepreciationRegisterProps> = ({
  refreshToken: rawRefreshToken = 0,
  selectedBranchId,
  asOfDateAD,
  dateMode,
  currentUser = null,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, companyProfile } = useBootstrapData();
  const refreshToken = useDeferredKey('depreciation-register', rawRefreshToken);
  const { alert: alertDialog, confirm: confirmDialog } = useDialog();
  const canPostDepreciation = isOperationAllowed('fin-depreciation-post', currentUser?.role);
  const [activeTab, setActiveTab] = useState<'SUMMARY' | 'DATE_WISE'>('SUMMARY');
  const [searchQuery, setSearchQuery] = useState('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  // Server reads (ASSET-1). The summary groups and the KPI totals come from
  // /overview; the date-wise tab reads a signed cursor page.
  const [groups, setGroups] = useState<FixedAssetGroup[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [totals, setTotals] = useState<FixedAssetTotals>(ZERO_TOTALS);
  const [overviewTotal, setOverviewTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [groupLots, setGroupLots] = useState<Record<string, Asset[]>>({});
  const [groupLoading, setGroupLoading] = useState<Record<string, boolean>>({});
  const [postOpen, setPostOpen] = useState(false);
  const [postBranchId, setPostBranchId] = useState('');
  const [postPeriod, setPostPeriod] = useState('');
  const [postBusy, setPostBusy] = useState(false);
  const [postError, setPostError] = useState('');
  const requestSeq = useRef(0);

  const scopedParams = {
    branchId: selectedBranchId,
    query: searchQuery || undefined,
    category: categoryFilter === 'ALL' ? undefined : categoryFilter,
  } as const;

  const pager = useKeysetPager<Asset, { totalItems?: number }>({
    // The page's aggregate travels as `meta`, which the pager clears whenever
    // the query changes.
    fetchPage: (cursor) =>
      api.getFixedAssetCursorPage(scopedParams, cursor, 15).then((page) => ({ ...page, meta: page })),
    resetKey: [selectedBranchId, searchQuery, categoryFilter, asOfDateAD, activeTab, refreshToken, retryToken].join('|'),
    enabled: activeTab === 'DATE_WISE',
  });
  const { rows, scopeError, loadingMore, hasMore, loadMore } = pager;
  // Lots for the CURRENT query, from the page's `meta` (cleared on a filter
  // change) — never a previous filter's total.
  const totalItems = Number(pager.meta?.totalItems) || 0;
  const registerError = loadError || pager.error;
  const registerLoading = loading || pager.loading;

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setLoadError('');
    api
      .getFixedAssetOverview({ ...scopedParams, asOf: asOfDateAD, groupBy: 'master', categories: true })
      .then((overview) => {
        if (seq !== requestSeq.current) return;
        setGroups(overview?.groups ?? []);
        setCategories(overview?.categories ?? []);
        setTotals(overview?.totals ?? ZERO_TOTALS);
        setOverviewTotal(Number(overview?.total) || 0);
        setLoading(false);
      })
      .catch((err) => {
        if (seq !== requestSeq.current) return;
        setLoadError(err?.message || 'Could not load the depreciation register.');
        setLoading(false);
      });
  }, [selectedBranchId, searchQuery, categoryFilter, asOfDateAD, refreshToken, retryToken]);

  const toggleGroupExpand = (group: FixedAssetGroup) => {
    const willExpand = !expandedGroups[group.key];
    setExpandedGroups((prev) => ({ ...prev, [group.key]: willExpand }));
    // The group's purchase lots are fetched lazily, bounded, instead of being
    // carried with the whole table.
    if (!willExpand || groupLots[group.key] || groupLoading[group.key]) return;
    setGroupLoading((prev) => ({ ...prev, [group.key]: true }));
    api
      .getFixedAssetPage({ ...scopedParams, query: group.masterName, category: group.category }, 1, 200)
      .then((result) => setGroupLots((prev) => ({ ...prev, [group.key]: result.data })))
      .catch(() => setGroupLots((prev) => ({ ...prev, [group.key]: [] })))
      .finally(() => setGroupLoading((prev) => ({ ...prev, [group.key]: false })));
  };

  const totalCost = totals.acquisitionCost;
  const totalAccumDep = totals.accumulatedDepreciation;
  const totalNBV = totals.netBookValue;

  const handleExportCSV = async () => {
    if (activeTab === 'SUMMARY') {
      // Refetch the summary for the live draft: the table keeps the debounced
      // search, but the file must reflect the text typed before Export.
      let exportGroups: typeof groups;
      try {
        const overview = await api.getFixedAssetOverview({
          ...scopedParams,
          query: (searchDraftRef.current ?? searchQuery) || undefined,
          asOf: asOfDateAD,
          groupBy: 'master',
          categories: true,
        });
        exportGroups = overview?.groups ?? [];
      } catch (err: any) {
        // A failed full read writes no file: the groups on screen came from an
        // earlier read, not from this export's filters.
        await alertDialog(
          `Export failed: ${err?.message || 'the full report could not be loaded'}. No file was written.`
        );
        return;
      }
      const data = exportGroups.map((g) => ({
        AssetTitle: g.masterName,
        Category: g.category,
        PurchaseLotsCount: g.lotCount,
        Method: g.depreciationMethod === 'STRAIGHT_LINE' ? 'Straight Line' : 'Declining Balance / WDV',
        RatePercent: `${g.depreciationRatePercent ?? 0}%`,
        GrossAcquisitionCost: g.totals.acquisitionCost,
        AccumulatedDepreciation: g.totals.accumulatedDepreciation,
        NetBookValue: g.totals.netBookValue,
      }));

      exportToCSV('Fixed_Asset_Summary_Depreciation_Register', data, [
        { key: 'AssetTitle', label: 'Master Asset Title' },
        { key: 'Category', label: 'Category' },
        { key: 'PurchaseLotsCount', label: 'Purchase Lots' },
        { key: 'Method', label: 'Depreciation Method' },
        { key: 'RatePercent', label: 'Annual Rate' },
        { key: 'GrossAcquisitionCost', label: 'Gross Cost' },
        { key: 'AccumulatedDepreciation', label: 'Accumulated Depreciation' },
        { key: 'NetBookValue', label: 'Net Book Value' },
      ], companyProfile);
    } else {
      let exportRows: typeof rows;
      let truncated = false;
      try {
        const exported = await api.getFixedAssetExport({
          ...scopedParams,
          query: (searchDraftRef.current ?? searchQuery) || undefined,
          sort: 'invoiceDate',
        });
        exportRows = exported.data;
        truncated = Boolean(exported.truncated);
      } catch (err: any) {
        // A failed full read writes no file, for the same reason as above.
        await alertDialog(
          `Export failed: ${err?.message || 'the full register could not be loaded'}. No file was written.`
        );
        return;
      }
      // ASSET-1: a capped export is reported, never silently cut at 20,000 rows.
      if (truncated) {
        await alertDialog(
          'The export was capped at 20,000 rows. Narrow the branch, category or search filters before exporting the rest.'
        );
      }
      const data = exportRows.map((a) => {
        const bObj = branches.find((b) => b.id === a.branchId);
        return {
          PartyInvoiceDateAD: a.purchaseInvoiceDateAD || a.acquisitionDateAD,
          PartyInvoiceDateBS: a.purchaseInvoiceDateBS || a.acquisitionDateBS,
          InvoiceNumber: a.invoiceNo || 'N/A',
          Supplier: a.supplierName || 'N/A',
          TagNumber: a.tagNumber,
          AssetTitle: a.name,
          Category: a.category,
          Branch: bObj?.name || 'Central Headquarter',
          AcquisitionCost: a.acquisitionCost,
          Method: a.depreciationMethod === 'STRAIGHT_LINE' ? 'Straight Line' : 'Declining Balance / WDV',
          RatePercent: `${a.depreciationRatePercent}%`,
          AccumulatedDepreciation: calculateFixedAssetValues({
            ...a,
            acquisitionDateAD: a.placedInServiceDateAD || a.acquisitionDateAD,
            asOfDateAD,
          }).accumulatedDepreciation,
          NetBookValue: calculateFixedAssetValues({
            ...a,
            acquisitionDateAD: a.placedInServiceDateAD || a.acquisitionDateAD,
            asOfDateAD,
          }).netBookValue,
        };
      });

      exportToCSV('Datewise_Purchase_Depreciation_Register', data, [
        { key: 'PartyInvoiceDateAD', label: 'Invoice Date (AD)' },
        { key: 'PartyInvoiceDateBS', label: 'Invoice Date (BS)' },
        { key: 'InvoiceNumber', label: 'Party Invoice #' },
        { key: 'Supplier', label: 'Supplier / Vendor' },
        { key: 'TagNumber', label: 'Tag Number' },
        { key: 'AssetTitle', label: 'Asset Title' },
        { key: 'Category', label: 'Category' },
        { key: 'AcquisitionCost', label: 'Purchase Cost' },
        { key: 'Method', label: 'Method' },
        { key: 'RatePercent', label: 'Annual Rate' },
        { key: 'AccumulatedDepreciation', label: 'Accumulated Depreciation' },
        { key: 'NetBookValue', label: 'Net Book Value' },
      ]);
    }
  };

  const defaultPostPeriod =
    asOfDateAD && /^\d{4}-\d{2}/.test(asOfDateAD)
      ? asOfDateAD.slice(0, 7)
      : new Date().toISOString().slice(0, 7);

  const openPostDialog = () => {
    setPostBranchId(selectedBranchId !== 'ALL' ? selectedBranchId : branches[0]?.id || '');
    setPostPeriod(defaultPostPeriod);
    setPostError('');
    setPostOpen(true);
  };

  const handlePostDepreciation = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const branchId = postBranchId.trim();
    if (!branchId) {
      setPostError('Choose a branch for the depreciation run.');
      return;
    }
    if (!/^\d{4}-\d{2}$/.test(postPeriod)) {
      setPostError('Choose the period as YYYY-MM.');
      return;
    }
    const branchName = branches.find((branch) => branch.id === branchId)?.name || branchId;
    const confirmed = await confirmDialog(
      `Post depreciation for ${branchName} in ${postPeriod}? This writes one journal entry for each eligible asset.`,
      { title: 'Post depreciation', confirmLabel: 'Post depreciation', cancelLabel: 'Cancel' }
    );
    if (!confirmed) return;
    setPostBusy(true);
    setPostError('');
    try {
      const result = await api.postFixedAssetDepreciation({ branchId, periodKey: postPeriod });
      setPostOpen(false);
      setRetryToken((token) => token + 1);
      await alertDialog(result.message || 'Depreciation was posted.');
    } catch (err: any) {
      setPostError(err?.message || 'Could not post depreciation.');
    } finally {
      setPostBusy(false);
    }
  };

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="printable-document space-y-6">
      {/* Company letterhead — print/export only (hidden on screen) */}
      <DocumentLetterhead
        companyProfile={companyProfile}
        title="Fixed Asset Depreciation Register"
        subtitle="Statutory tax depreciation schedules, lot-level acquisition date calculations, accumulated write-offs, and Net Book Value (NBV)."
      />

      {/* Header — shared PageHeader (single h2 per screen rule). */}
      <PageHeader
        title="Tax Depreciation Schedule"
        description="Statutory tax depreciation schedules, lot-level acquisition date calculations, accumulated write-offs, and Net Book Value (NBV)."
        icon={<Calculator className="h-5 w-5 text-indigo-500" />}
        actions={
          <>
            {canPostDepreciation && (
              <button
                type="button"
                onClick={openPostDialog}
                className="flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-950/70"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>Post Depreciation</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleExportCSV}
              className="flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer border-slate-300 bg-white text-slate-700 hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5 text-slate-400" />
              <span>Export Schedule ({activeTab === 'SUMMARY' ? 'Summary' : 'Datewise'})</span>
            </button>

            <button
              type="button"
              onClick={handlePrint}
              className="flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer border-slate-300 bg-white text-slate-700 hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Printer className="h-3.5 w-3.5 text-slate-400" />
              <span>Print Register</span>
            </button>
          </>
        }
      />

      {/* Sub-menu Navigation Tabs */}
      <div className={`p-1.5 rounded-2xl border flex items-center gap-2 w-fit bg-slate-100 border-slate-200 dark:bg-slate-900/80 dark:border-slate-800`}>
        <button
          onClick={() => setActiveTab('SUMMARY')}
          className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${activeTab === 'SUMMARY' ? 'bg-indigo-600 text-white shadow-md' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
        >
          <Layers className="h-4 w-4" />
          <span>Summary Register (Grouped by Asset)</span>
          <span className={`px-1.5 py-0.2 text-[10px] rounded-full font-mono ${
            activeTab === 'SUMMARY' ? 'bg-indigo-500/40 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
          }`}>
            {groups.length}
          </span>
        </button>

        <button
          onClick={() => setActiveTab('DATE_WISE')}
          className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${activeTab === 'DATE_WISE' ? 'bg-indigo-600 text-white shadow-md' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
        >
          <Calendar className="h-4 w-4" />
          <span>Datewise Purchase Register (Lot Audit Log)</span>
          <span className={`px-1.5 py-0.2 text-[10px] rounded-full font-mono ${
            activeTab === 'DATE_WISE' ? 'bg-indigo-500/40 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
          }`}>
            {totalItems.toLocaleString('en-IN')} Lots
          </span>
        </button>
      </div>
      {/* Filter and Search Bar — shared FilterCard for register consistency. */}
      <FilterCard
        summary={
          <KpiStrip
            items={[
              {
                label: 'GROSS ACQUISITION COST',
                icon: <Landmark className="h-3.5 w-3.5" />,
                tone: 'text-emerald-500 dark:text-emerald-400',
                value: formatNPRPrecise(totalCost),
                hint: `Total capital expenditure across ${overviewTotal} purchase lots`,
              },
              {
                label: 'TOTAL ACCUMULATED DEPRECIATION',
                icon: <TrendingDown className="h-3.5 w-3.5" />,
                tone: 'text-rose-500 dark:text-rose-400',
                value: formatNPRPrecise(totalAccumDep),
                hint: 'Cumulative depreciation write-offs to date',
              },
              {
                label: 'NET BOOK VALUE (NBV)',
                icon: <Calculator className="h-3.5 w-3.5" />,
                tone: 'text-indigo-500 dark:text-indigo-400',
                value: formatNPRPrecise(totalNBV),
                hint: 'Carrying value on corporate balance sheet',
              },
            ]}
          />
        }
        searchPlaceholder="Search Asset Title, Invoice #, Tag #, Supplier..."
        searchValue={searchQuery}
        onSearchApply={setSearchQuery}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        hasActiveFilters={Boolean(searchQuery) || categoryFilter !== 'ALL'}
        onClearAll={() => {
          setSearchQuery('');
          setCategoryFilter('ALL');
        }}
        filterChildren={
          <div>
            <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Category</label>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="h-8 px-3 rounded-xl border text-xs font-semibold focus:outline-none bg-white border-slate-300 text-slate-800 dark:bg-slate-900 dark:border-slate-700 dark:text-white cursor-pointer"
            >
              <option value="ALL" className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100">All Categories</option>
              {categories.map((cat) => (
                <option key={cat} value={cat} className="bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100">
                  {cat}
                </option>
              ))}
            </select>
          </div>
        }
      />

      {registerError && !scopeError && (
        <RegisterLoadError
          subject="the depreciation register"
          message={registerError}
          hasCachedRows={groups.length > 0 || rows.length > 0}
          loading={registerLoading}
          onRetry={() => setRetryToken((n) => n + 1)}
        />
      )}

      {/* Active Register View Table */}
      {activeTab === 'SUMMARY' ? (
        /* SUMMARY REGISTER WITH EXPANDABLE PURCHASE LOT ROWS */
        <div
          className={`rounded-2xl border overflow-hidden bg-white border-slate-200 dark:bg-slate-900/40 dark:border-slate-800`}
        >
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead
                className={`border-b font-bold uppercase tracking-wider text-[10px] bg-slate-50 border-slate-200 text-slate-500 dark:bg-slate-900/80 dark:border-slate-800 dark:text-slate-400`}
              >
                <tr>
                  <th className="w-10 px-2.5 py-1.5 text-center"></th>
                  <th className="px-2.5 py-1.5">Master Fixed Asset Title</th>
                  <th className="px-2.5 py-1.5">Category</th>
                  <th className="px-2.5 py-1.5 text-center">Purchase Lots</th>
                  <th className="px-2.5 py-1.5 text-center">Depr. Method & Rate</th>
                  <th className="px-2.5 py-1.5 text-right">Total Acquisition Cost (NPR)</th>
                  <th className="px-2.5 py-1.5 text-right">Accumulated Depreciation (NPR)</th>
                  <th className="px-2.5 py-1.5 text-right">Net Book Value (NPR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-medium">
                {groups.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                      {loading ? 'Loading depreciation summary…' : 'No fixed assets found matching filter criteria.'}
                    </td>
                  </tr>
                ) : (
                  groups.map((grp) => {
                    const isExpanded = !!expandedGroups[grp.key];
                    return (
                      <React.Fragment key={grp.key}>
                        {/* Parent Summary Row */}
                        <tr
                          {...getRowActivationProps(
                            () => toggleGroupExpand(grp),
                            `${grp.masterName} — show depreciation lots`,
                            isExpanded
                          )}
                          onClick={() => toggleGroupExpand(grp)}
                          className={`cursor-pointer transition-colors ${ROW_FOCUS_CLASS} ${isExpanded ? 'bg-indigo-50/50 dark:bg-indigo-950/30' : 'hover:bg-slate-200 text-slate-800 dark:hover:bg-slate-800/40 dark:text-slate-200'}`}
                        >
                          <td className="px-2.5 py-1.5 text-center">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                toggleGroupExpand(grp);
                              }}
                              aria-label={`Toggle depreciation lots for ${grp.masterName}`}
                              className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-400"
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-4 w-4 text-indigo-500" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </button>
                          </td>
                          <td className="px-2.5 py-1.5">
                            <div className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                              <span>{grp.masterName}</span>
                              <span className="text-[10px] font-normal px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 border border-slate-200 dark:border-slate-700">
                                {grp.lotCount} Lot{grp.lotCount > 1 ? 's' : ''}
                              </span>
                            </div>
                          </td>
                          <td className="px-2.5 py-1.5 text-slate-500">{grp.category}</td>
                          <td className="px-2.5 py-1.5 text-center">
                            <span className={`inline-flex items-center gap-1 font-mono font-bold text-indigo-600 dark:text-indigo-400`}>
                              <Layers className="h-3.5 w-3.5" />
                              {grp.lotCount} Batch{grp.lotCount > 1 ? 'es' : ''}
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5 text-center">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                              {grp.depreciationMethod === 'STRAIGHT_LINE' ? 'Straight Line' : 'Declining / WDV'} ({grp.depreciationRatePercent ?? 15}%)
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5 text-right font-mono font-bold text-slate-900 dark:text-white">
                            {formatNPRPrecise(grp.totals.acquisitionCost)}
                          </td>
                          <td className="px-2.5 py-1.5 text-right font-mono text-rose-500 font-bold">
                            {formatNPRPrecise(grp.totals.accumulatedDepreciation)}
                          </td>
                          <td className={`px-2.5 py-1.5 text-right font-mono font-bold text-emerald-600 dark:text-emerald-400`}>
                            {formatNPRPrecise(grp.totals.netBookValue)}
                          </td>
                        </tr>

                        {/* Expanded Child Purchase Lot Rows */}
                        {isExpanded && (
                          <tr className="bg-slate-50/80 dark:bg-slate-950/80">
                            <td colSpan={8} className="p-2.5 pl-12 border-t border-b border-indigo-200 dark:border-indigo-900/40">
                              <div className="space-y-2">
                                <div className={`text-[11px] font-bold text-indigo-600 dark:text-indigo-400 flex items-center gap-1.5 uppercase tracking-wider`}>
                                  <FileText className="h-3.5 w-3.5" />
                                  <span>Individual Purchase Invoices & Datewise Depreciation Lots ({grp.masterName})</span>
                                </div>
                                {groupLoading[grp.key] && !groupLots[grp.key] && (
                                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Loading purchase lots…</p>
                                )}
                                {(groupLots[grp.key]?.length ?? 0) < grp.lotCount && !groupLoading[grp.key] && (
                                  <p className="text-[10px] text-slate-500 dark:text-slate-400">
                                    Showing {(groupLots[grp.key] || []).length} of {grp.lotCount} purchase lots — use the date-wise register or search to reach the rest.
                                  </p>
                                )}
                                <table className="w-full text-left text-[11px] border rounded-xl overflow-hidden bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800">
                                  <thead className="bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-400 font-bold text-[10px] tracking-wider">
                                    <tr>
                                      <th className="px-2.5 py-1.5">Party Invoice Date (AD / BS)</th>
                                      <th className="px-2.5 py-1.5">Party Invoice Ref #</th>
                                      <th className="px-2.5 py-1.5">Supplier / Vendor</th>
                                      <th className="px-2.5 py-1.5">Tag Number</th>
                                      <th className="px-2.5 py-1.5 text-right">Lot Cost (NPR)</th>
                                      <th className="px-2.5 py-1.5 text-right">Accumulated Depreciation (NPR)</th>
                                      <th className="px-2.5 py-1.5 text-right">Net Book Value (NPR)</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                                    {(groupLots[grp.key] || []).map((lot) => (
                                      <tr key={lot.id} className="hover:bg-indigo-50/30 dark:hover:bg-indigo-950/20">
                                        <td className={`px-2.5 py-1.5 font-bold text-indigo-600 dark:text-indigo-400`}>
                                          {lot.acquisitionDateAD} ({lot.acquisitionDateBS})
                                        </td>
                                        <td className="px-2.5 py-1.5 text-slate-700 dark:text-slate-300 font-semibold">
                                          {lot.invoiceNo || 'DIRECT-ENTRY'}
                                        </td>
                                        <td className="px-2.5 py-1.5 text-slate-600 dark:text-slate-400 font-sans">
                                          {lot.supplierName || 'N/A'}
                                        </td>
                                        <td className="px-2.5 py-1.5 font-bold text-slate-800 dark:text-slate-200">
                                          {lot.tagNumber}
                                        </td>
                                        <td className="px-2.5 py-1.5 text-right font-bold text-slate-900 dark:text-white">
                                          {formatNPRPrecise(lot.acquisitionCost)}
                                        </td>
                                        <td className="px-2.5 py-1.5 text-right text-rose-500 font-semibold">
                                          {formatNPRPrecise(calculateFixedAssetValues({ ...lot, acquisitionDateAD: lot.placedInServiceDateAD || lot.acquisitionDateAD, asOfDateAD }).accumulatedDepreciation)}
                                        </td>
                                        <td className={`px-2.5 py-1.5 text-right text-emerald-600 dark:text-emerald-400 font-extrabold`}>
                                          {formatNPRPrecise(calculateFixedAssetValues({ ...lot, acquisitionDateAD: lot.placedInServiceDateAD || lot.acquisitionDateAD, asOfDateAD }).netBookValue)}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
              <tfoot
                className={`border-t font-bold text-xs bg-slate-100 border-slate-200 text-slate-800 dark:bg-slate-900/80 dark:border-slate-800 dark:text-slate-200`}
              >
                <tr>
                  <td colSpan={5} className="px-2.5 py-1.5 text-right uppercase tracking-wider">
                    Total Fixed Asset Summary Schedule:
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono text-slate-900 dark:text-white">
                    {formatNPRPrecise(totalCost)}
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono text-rose-500">
                    {formatNPRPrecise(totalAccumDep)}
                  </td>
                  <td className={`px-2.5 py-1.5 text-right font-mono text-indigo-600 dark:text-indigo-400`}>
                    {formatNPRPrecise(totalNBV)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : (
        /* DATEWISE PURCHASE REGISTER (DETAILED AUDIT LOG) */
        <div
          className={`rounded-2xl border overflow-hidden bg-white border-slate-200 dark:bg-slate-900/40 dark:border-slate-800`}
        >
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead
                className={`border-b font-bold uppercase tracking-wider text-[10px] bg-slate-50 border-slate-200 text-slate-500 dark:bg-slate-900/80 dark:border-slate-800 dark:text-slate-400`}
              >
                <tr>
                  <th className="px-2.5 py-1.5">Party Invoice Date</th>
                  <th className="px-2.5 py-1.5">Invoice Ref #</th>
                  <th className="px-2.5 py-1.5">Supplier / Vendor</th>
                  <th className="px-2.5 py-1.5">Asset Tag # & Title</th>
                  <th className="px-2.5 py-1.5">Category</th>
                  <th className="px-2.5 py-1.5 text-right">Purchase Cost (NPR)</th>
                  <th className="px-2.5 py-1.5 text-center">Depr. Rate</th>
                  <th className="px-2.5 py-1.5 text-right">Accum. Depr. (NPR)</th>
                  <th className="px-2.5 py-1.5 text-right">Net Book Value (NPR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-medium">
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-3 py-6 text-center text-slate-400">
                      {registerLoading ? 'Loading purchase lots…' : 'No purchase lots found matching filter criteria.'}
                    </td>
                  </tr>
                ) : (
                  rows.map((asset) => (
                    <tr
                      key={asset.id}
                      className={`hover:bg-slate-200 dark:hover:bg-slate-800/40 transition-colors text-slate-800 dark:text-slate-300`}
                    >
                      <td className={`px-2.5 py-1.5 font-mono font-bold text-indigo-600 dark:text-indigo-400`}>
                        <div className="flex items-center gap-1.5">
                          <Calendar className="h-3.5 w-3.5 text-slate-400" />
                          <span>{formatDualDate(asset.acquisitionDateAD, dateMode)}</span>
                        </div>
                        <div className="text-[10px] text-slate-500 font-normal">
                          {asset.acquisitionDateBS}
                        </div>
                      </td>
                      <td className="px-2.5 py-1.5 font-mono font-bold text-slate-800 dark:text-slate-200">
                        {asset.invoiceNo || 'N/A'}
                      </td>
                      <td className="px-2.5 py-1.5 font-semibold text-slate-700 dark:text-slate-300">
                        {asset.supplierName || 'Central Procurement'}
                      </td>
                      <td className="px-2.5 py-1.5">
                        <div className="font-mono text-indigo-500 font-bold text-[11px]">{asset.tagNumber}</div>
                        <div className="font-bold text-slate-900 dark:text-white">{asset.name}</div>
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-500">{asset.category}</td>
                      <td className="px-2.5 py-1.5 text-right font-mono font-bold text-slate-900 dark:text-white">
                        {formatNPRPrecise(asset.acquisitionCost)}
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                          {asset.depreciationRatePercent ?? 15}% ({asset.depreciationMethod === 'STRAIGHT_LINE' ? 'SLM' : 'WDV'})
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono text-rose-500 font-semibold">
                        {formatNPRPrecise(calculateFixedAssetValues({ ...asset, acquisitionDateAD: asset.placedInServiceDateAD || asset.acquisitionDateAD, asOfDateAD }).accumulatedDepreciation)}
                      </td>
                      <td className={`px-2.5 py-1.5 text-right font-mono font-extrabold text-emerald-600 dark:text-emerald-400`}>
                        {(calculateFixedAssetValues({ ...asset, acquisitionDateAD: asset.placedInServiceDateAD || asset.acquisitionDateAD, asOfDateAD }).netBookValue ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              <tfoot
                className={`border-t font-bold text-xs bg-slate-100 border-slate-200 text-slate-800 dark:bg-slate-900/80 dark:border-slate-800 dark:text-slate-200`}
              >
                <tr>
                  <td colSpan={5} className="px-2.5 py-1.5 text-right uppercase tracking-wider">
                    Total Datewise Purchase Lots Schedule:
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono text-slate-900 dark:text-white">
                    {formatNPRPrecise(totalCost)}
                  </td>
                  <td></td>
                  <td className="px-2.5 py-1.5 text-right font-mono text-rose-500">
                    {formatNPRPrecise(totalAccumDep)}
                  </td>
                  <td className={`px-2.5 py-1.5 text-right font-mono text-indigo-600 dark:text-indigo-400`}>
                    {formatNPRPrecise(totalNBV)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <KeysetLoadMore
            loaded={rows.length}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
            scopeError={scopeError ? pager.error : ''}
          />
        </div>
      )}

      {postOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
          onClick={postBusy ? undefined : () => setPostOpen(false)}
        >
          <ModalPanel
            label="Post depreciation"
            onClose={postBusy ? undefined : () => setPostOpen(false)}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-[#0f1218]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">Post Fixed Asset Depreciation</h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setPostOpen(false)}
                disabled={postBusy}
                className="text-slate-500 hover:text-slate-700 disabled:opacity-50 dark:text-slate-400 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handlePostDepreciation} className="space-y-4 p-4">
              <div>
                <label
                  htmlFor="depreciation-post-branch"
                  className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                >
                  Branch
                </label>
                {selectedBranchId === 'ALL' ? (
                  <select
                    id="depreciation-post-branch"
                    value={postBranchId}
                    onChange={(e) => setPostBranchId(e.target.value)}
                    disabled={postBusy}
                    className="h-9 w-full rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                  >
                    <option value="">Choose a branch</option>
                    {branches.map((branch) => (
                      <option key={branch.id} value={branch.id}>
                        {branch.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div
                    id="depreciation-post-branch"
                    className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-200"
                  >
                    {branches.find((branch) => branch.id === selectedBranchId)?.name || selectedBranchId}
                  </div>
                )}
              </div>
              <div>
                <label
                  htmlFor="depreciation-post-period"
                  className="mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                >
                  Period (AD month)
                </label>
                <input
                  id="depreciation-post-period"
                  type="month"
                  value={postPeriod}
                  onChange={(e) => setPostPeriod(e.target.value)}
                  disabled={postBusy}
                  className="h-9 w-full rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                />
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  Posts to the last day of this month. A closed period refuses the run.
                </p>
              </div>
              {postError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-300"
                >
                  {postError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPostOpen(false)}
                  disabled={postBusy}
                  className="rounded-xl border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={postBusy || !postBranchId || !postPeriod}
                  className="rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {postBusy ? 'Posting…' : 'Post depreciation'}
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}
    </div>
  );
};
