import React, { useEffect, useRef, useState } from 'react';
import { Asset, Branch, FixedAssetTotals, User } from '../../types';
import { api } from '../../services/api';
import { ensureBSDayForAD, formatDualDate, BS_SEEDING_MENU_PATH } from '../../utils/nepaliCalendar';
import { DateField } from '../../components/DateField';
import { exportToCSV } from '../../utils/exportUtils';
import { isOperationAllowed } from '../../utils/permissions';
import { calculateFixedAssetValues } from '../../utils/depreciation';
import {
  Landmark,
  Plus,
  Search,
  X,
  MapPin,
  Building,
  Layers,
  Info,
  Download,
} from 'lucide-react';
import { useKeysetPager } from '../../hooks/useKeysetPager';
import { KeysetLoadMore } from '../../components/common/KeysetLoadMore';
import { PageHeader } from '../../components/common/PageHeader';
import { RegisterLoadError } from '../../components/common/RegisterLoadError';
import { useDialog } from '../../components/common/DialogProvider';
import { ModalPanel } from '../../components/common/ModalPanel';
import { businessDateAD } from '../../../../shared/businessDate';
import { warrantyEndFieldError, warrantyEndFor } from '../../utils/warrantyCapture';
import { getRowActivationProps, ROW_FOCUS_CLASS } from '../../utils/interactiveRow';
import type { RecordRoute } from '../../routes/appPaths';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useDeferredKey } from '../../components/common/KeepMounted';

const ZERO_TOTALS: FixedAssetTotals = { acquisitionCost: 0, accumulatedDepreciation: 0, netBookValue: 0 };

interface FixedAssetRegisterProps {
  /**
   * ASSET-1: the register pages through GET /api/fixed-assets/page and reads
   * its KPI totals from /overview, so the host no longer passes the whole
   * fixed-asset table. Asset events bump this token.
   */
  refreshToken?: number;
  selectedBranchId: string;
  asOfDateAD?: string;
  dateMode: 'BS' | 'AD';
  autoOpenModal?: boolean;
  currentUser?: User | null;
  onCreateAsset: (
    asset: Omit<Asset, 'id' | 'netBookValue' | 'accumulatedDepreciation'> & {
      /** WTY-4: exact supplier warranty expiry captured with the asset. */
      supplierWarrantyEndDateAD?: string;
      /** WTY-5: false declares "no supplier warranty" for this asset. */
      supplierWarrantyCovered?: boolean;
    }
  ) => Promise<void>;
  onUpdateAssetStatus: (id: string, status: Asset['status']) => Promise<void>;
  /** `/inventory/assets/new` or `/:tagNumber`, when the URL names one. */
  recordRoute?: RecordRoute | null;
  onRecordRouteChange?: (record: RecordRoute | null) => void;
}

export const FixedAssetRegister: React.FC<FixedAssetRegisterProps> = ({
  refreshToken: rawRefreshToken = 0,
  selectedBranchId,
  asOfDateAD,
  dateMode,
  autoOpenModal = false,
  currentUser,
  onCreateAsset,
  onUpdateAssetStatus,
  recordRoute = null,
  onRecordRouteChange,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches } = useBootstrapData();
  const refreshToken = useDeferredKey('fixed-assets', rawRefreshToken);
  const { alert: alertDialog } = useDialog();
  const canManageAssets = isOperationAllowed('assets-manage', currentUser?.role);
  const [search, setSearch] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(autoOpenModal);
  const [bsError, setBsError] = useState<string | null>(null);
  const [selectedAssetDetail, setSelectedAssetDetail] = useState<Asset | null>(null);
  const recordRouteChangeRef = useRef(onRecordRouteChange);
  recordRouteChangeRef.current = onRecordRouteChange;

  // Server-paged register (ASSET-1). The page and the KPI totals answer the
  // same branch + search scope; the totals are formula sums over the whole
  // filtered set, not just the rows on this page.
  const [totals, setTotals] = useState<FixedAssetTotals>(ZERO_TOTALS);
  const [retryToken, setRetryToken] = useState(0);
  const overviewSeq = useRef(0);

  // Form state
  const [tagNumber, setTagNumber] = useState(`AST-${Math.floor(1000 + Math.random() * 9000)}`);
  const [name, setName] = useState('');
  const [category, setCategory] = useState<Asset['category']>('IT Equipment');
  const [branchId, setBranchId] = useState(branches[0]?.id || '');
  const [acquisitionCost, setAcquisitionCost] = useState(50000);
  const [depreciationMethod, setDepreciationMethod] = useState<Asset['depreciationMethod']>(
    'STRAIGHT_LINE'
  );
  const [depreciationRatePercent, setDepreciationRatePercent] = useState(15);
  // The business day is the one every other receipt stamps
  // (Asia/Kathmandu): a UTC date would open the form on yesterday's day for
  // the first 5h45 of the local morning.
  const [acquisitionDateAD, setAcquisitionDateAD] = useState(() => businessDateAD());
  // WTY-4: the supplier expiry is captured with the asset. It follows the
  // acquisition date only until the operator edits it.
  const [supplierWarrantyEndDateAD, setSupplierWarrantyEndDateAD] = useState(() =>
    warrantyEndFor(businessDateAD(), 12)
  );
  const [warrantyTouched, setWarrantyTouched] = useState(false);
  // WTY-5: the asset may carry no supplier warranty at all; the switch makes
  // that a declaration instead of an empty field the server would refill.
  const [supplierWarrantyCovered, setSupplierWarrantyCovered] = useState(true);

  const handleAcquisitionDateChange = (value: string) => {
    setAcquisitionDateAD(value);
    if (supplierWarrantyCovered && !warrantyTouched) {
      setSupplierWarrantyEndDateAD(warrantyEndFor(value, 12));
    }
  };

  const pager = useKeysetPager<Asset, { totalItems?: number }>({
    fetchPage: (cursor) =>
      api.getFixedAssetCursorPage(
        { branchId: selectedBranchId, query: search || undefined },
        cursor,
        15
      ),
    resetKey: [selectedBranchId, search, asOfDateAD, refreshToken, retryToken].join('|'),
  });
  const { rows, loading, error: loadError, scopeError, loadingMore, hasMore, loadMore } = pager;

  useEffect(() => {
    const seq = ++overviewSeq.current;
    api.getFixedAssetOverview({ branchId: selectedBranchId, query: search || undefined, asOf: asOfDateAD })
      .then((overview) => {
        if (seq === overviewSeq.current) setTotals(overview?.totals ?? ZERO_TOTALS);
      })
      .catch(() => {
        // The register's own error state owns the failure surface.
      });
  }, [selectedBranchId, search, asOfDateAD, refreshToken, retryToken]);

  const openCreateModal = () => {
    setTagNumber(`AST-${Math.floor(1000 + Math.random() * 9000)}`);
    setName('');
    setSupplierWarrantyEndDateAD(warrantyEndFor(acquisitionDateAD, 12));
    setWarrantyTouched(false);
    setSupplierWarrantyCovered(true);
    setBsError(null);
    setIsModalOpen(true);
    recordRouteChangeRef.current?.({ kind: 'create' });
  };
  const closeCreateModal = () => {
    setIsModalOpen(false);
    recordRouteChangeRef.current?.(null);
  };
  const openAssetDetail = (asset: Asset) => {
    setSelectedAssetDetail(asset);
    recordRouteChangeRef.current?.({ kind: 'detail', id: asset.tagNumber || asset.id });
  };
  const closeAssetDetail = () => {
    setSelectedAssetDetail(null);
    recordRouteChangeRef.current?.(null);
  };

  // URL-owned overlays: `/inventory/assets/new` opens the register form and
  // `/:tagNumber` reopens the asset card even when it is not on this page.
  const recordKind = recordRoute?.kind === 'create' ? 'create' : recordRoute?.kind === 'detail' ? 'detail' : '';
  const recordId = recordRoute?.kind === 'detail' ? recordRoute.id : '';
  useEffect(() => {
    if (!recordKind) {
      setSelectedAssetDetail(null);
      if (!autoOpenModal) setIsModalOpen(false);
      return;
    }
    if (recordKind === 'create' && !isModalOpen) openCreateModal();
  }, [recordKind]);

  useEffect(() => {
    if (recordKind !== 'detail') return;
    const wanted = recordId.toLowerCase();
    const matches = (asset: Asset) =>
      asset.tagNumber?.toLowerCase() === wanted || asset.id?.toLowerCase() === wanted;
    const inPage = rows.find(matches);
    if (inPage) {
      setSelectedAssetDetail(inPage);
      return;
    }

    let cancelled = false;
    void (async () => {
      const branchId = selectedBranchId !== 'ALL' ? selectedBranchId : undefined;
      try {
        let asset: Asset;
        try {
          asset = await api.lookupFixedAsset({ tagNumber: recordId }, branchId);
        } catch {
          asset = await api.lookupFixedAsset({ id: recordId }, branchId);
        }
        if (cancelled) return;
        setSelectedAssetDetail(asset);
      } catch {
        if (cancelled) return;
        setSelectedAssetDetail(null);
        recordRouteChangeRef.current?.(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [recordKind, recordId, rows, selectedBranchId]);

  const totalCost = totals.acquisitionCost;
  const totalAccumDep = totals.accumulatedDepreciation;
  const totalNBV = totals.netBookValue;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    // BS dates are mandatory: resolve from the synced seeded calendar and
    // block the save when it has no exact record for the acquisition date.
    const acquisitionDateBS = ensureBSDayForAD(acquisitionDateAD);
    if (!acquisitionDateBS) {
      setBsError(`BS date is not available for ${acquisitionDateAD}. Please contact your system administrator for BS month seeding — ${BS_SEEDING_MENU_PATH}.`);
      return;
    }
    const warrantyError = warrantyEndFieldError(
      acquisitionDateAD,
      supplierWarrantyEndDateAD,
      'Supplier warranty expiry',
      supplierWarrantyCovered
    );
    if (warrantyError) {
      setBsError(warrantyError);
      return;
    }
    setBsError(null);

    await onCreateAsset({
      tagNumber,
      name,
      category,
      branchId,
      acquisitionDateAD,
      acquisitionDateBS,
      purchaseInvoiceDateAD: acquisitionDateAD,
      purchaseInvoiceDateBS: acquisitionDateBS,
      capitalizationDateAD: acquisitionDateAD,
      placedInServiceDateAD: acquisitionDateAD,
      supplierWarrantyEndDateAD: supplierWarrantyCovered ? supplierWarrantyEndDateAD || undefined : undefined,
      supplierWarrantyCovered,
      acquisitionCost: Number(acquisitionCost),
      depreciationMethod,
      depreciationRatePercent: Number(depreciationRatePercent),
      status: 'ACTIVE',
    });

    setIsModalOpen(false);
    recordRouteChangeRef.current?.(null);
  };

  const selectedBranchObj = branches.find((b) => b.id === selectedAssetDetail?.branchId);

  const handleExportCSV = async () => {
    // The report is the whole filtered set, fetched with the bounded `all=1`
    // read — never just the rows of the page on screen.
    let exportRows: typeof rows;
    let truncated = false;
    try {
      const exported = await api.getFixedAssetExport({ branchId: selectedBranchId, query: search || undefined });
      exportRows = exported.data;
      truncated = Boolean(exported.truncated);
    } catch (err: any) {
      // A failed full read writes no file: exporting the visible page would look
      // like the whole register and ship one page of it.
      await alertDialog(
        `Export failed: ${err?.message || 'the full register could not be loaded'}. No file was written.`
      );
      return;
    }
    // ASSET-1: a capped export is reported, never silently cut at 20,000 rows.
    if (truncated) {
      await alertDialog(
        'The export was capped at 20,000 rows. Narrow the branch or search filters before exporting the rest.'
      );
    }
    exportToCSV('Inventory_Fixed_Asset_Register', exportRows, [
      { key: 'tagNumber', label: 'Tag Number' },
      { key: 'name', label: 'Asset Title' },
      { key: 'category', label: 'Category' },
      { key: 'branchId', label: 'Branch ID', formatter: (val) => branches.find((b) => b.id === val)?.name || val },
      { key: 'acquisitionDateAD', label: 'Acquisition Date (AD)' },
      { key: 'acquisitionDateBS', label: 'Acquisition Date (BS)' },
      { key: 'acquisitionCost', label: 'Gross Cost (NPR)' },
      { key: 'depreciationMethod', label: 'Dep. Method' },
      { key: 'depreciationRatePercent', label: 'Dep. Rate %' },
      { key: 'accumulatedDepreciation', label: 'Accumulated Dep. (NPR)' },
      { key: 'netBookValue', label: 'Net Book Value (NPR)' },
      { key: 'status', label: 'Status' },
    ]);
  };

  return (
    <div className="space-y-3">
      {/* Header & Stats — shared PageHeader (single h2 per screen rule) */}
      <PageHeader
        title="Fixed Asset Register & Depreciation Ledger"
        description="Click any asset row to view branch allocation, physical location, and quantity details."
        icon={<Landmark className="h-5 w-5 text-blue-600 dark:text-blue-400" />}
        actions={
          <>
            <button
              type="button"
              onClick={handleExportCSV}
              title="Export Assets to CSV"
              className="flex items-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold shadow-xs transition-all cursor-pointer border-slate-300 bg-white hover:bg-slate-200 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300"
            >
              <Download className="h-4 w-4 text-slate-500 dark:text-slate-400" />
              <span className="hidden sm:inline">Export CSV</span>
            </button>

            {canManageAssets && (
              <button
                type="button"
                onClick={openCreateModal}
                className="flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 shadow-md shadow-blue-600/20 transition-all cursor-pointer"
              >
                <Plus className="h-4 w-4" />
                <span>Register Fixed Asset</span>
              </button>
            )}
          </>
        }
      />

      {/* Asset Valuation Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className={`rounded-2xl p-4 border shadow-xs bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
          <div className={`text-xs font-semibold text-slate-500 dark:text-slate-400`}>Gross Asset Cost</div>
          <div className={`text-lg font-mono font-bold mt-1 text-slate-900 dark:text-white`}>
            {(totalCost ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
        </div>
        <div className={`rounded-2xl p-4 border shadow-xs bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
          <div className={`text-xs font-semibold text-slate-500 dark:text-slate-400`}>Accumulated Depreciation</div>
          <div className={`text-lg font-mono font-bold text-rose-600 dark:text-rose-400 mt-1`}>
            {(totalAccumDep ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
        </div>
        <div className={`rounded-2xl p-4 border shadow-xs bg-emerald-50/30 border-emerald-200 dark:bg-slate-900 dark:border-slate-800`}>
          <div className={`text-xs font-semibold text-emerald-800 dark:text-emerald-400`}>Net Book Value (NBV)</div>
          <div className={`text-lg font-mono font-extrabold mt-1 text-emerald-700 dark:text-emerald-400`}>
            {(totalNBV ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
        </div>
      </div>

      {/* Search control */}
      <div className={`p-3 rounded-2xl border shadow-xs flex items-center max-w-md bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
        <Search className="h-4 w-4 text-slate-400 mr-2" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Scan Barcode or Search & Enter Product Name / SKU:"
          className="w-full text-xs text-slate-800 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 bg-transparent focus:outline-none"
        />
      </div>

      {loadError && !scopeError && (
        <RegisterLoadError
          subject="the fixed-asset register"
          message={loadError}
          hasCachedRows={rows.length > 0}
          loading={loading}
          onRetry={() => setRetryToken((n) => n + 1)}
        />
      )}

      {/* Table */}
      <div className={`rounded-2xl border shadow-xs overflow-hidden bg-white border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
        <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-100/90 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 font-bold text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
              <tr>
                <th className="px-2.5 py-1.5">Tag #</th>
                <th className="px-2.5 py-1.5">Asset Name</th>
                <th className="px-2.5 py-1.5">Category</th>
                <th className="px-2.5 py-1.5">Branch Used In</th>
                <th className="px-2.5 py-1.5">Acquired Date</th>
                <th className="px-2.5 py-1.5 text-right">Cost (NPR)</th>
                <th className="px-2.5 py-1.5 text-right">Method & Rate</th>
                <th className="px-2.5 py-1.5 text-right">Accum. Depr. (NPR)</th>
                <th className="px-2.5 py-1.5 text-right">Net Book Value (NPR)</th>
                <th className="px-2.5 py-1.5 text-center">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-8 text-center text-slate-500 dark:text-slate-400 text-xs">
                    {loading ? 'Loading fixed assets…' : 'No fixed assets registered for this branch.'}
                  </td>
                </tr>
              ) : (
                rows.map((asset) => {
                  const branch = branches.find((b) => b.id === asset.branchId);
                  const financials = calculateFixedAssetValues({ ...asset, acquisitionDateAD: asset.placedInServiceDateAD || asset.acquisitionDateAD, asOfDateAD });
                  return (
                    <tr
                      key={asset.id}
                      {...getRowActivationProps(
                        () => openAssetDetail(asset),
                        `${asset.tagNumber} ${asset.name} — open asset details`
                      )}
                      onClick={() => openAssetDetail(asset)}
                      className={`hover:bg-slate-100/80 dark:hover:bg-slate-800/50 transition-colors cursor-pointer group ${ROW_FOCUS_CLASS}`}
                    >
                      <td className={`p-2.5 font-mono font-bold text-blue-600 dark:text-blue-400 group-hover:underline`}>
                        {asset.tagNumber}
                      </td>
                      <td className="p-2.5 font-bold text-slate-900 dark:text-slate-100">{asset.name}</td>
                      <td className="p-2.5">
                        <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                          {asset.category}
                        </span>
                      </td>
                      <td className="p-2.5 text-slate-800 dark:text-slate-200 font-semibold">{branch?.name || asset.branchId}</td>
                      <td className="p-2.5 text-slate-500 dark:text-slate-400 font-mono text-[11px]">
                        {formatDualDate(asset.acquisitionDateAD, dateMode)}
                      </td>
                      <td className="p-2.5 text-right font-mono font-medium text-slate-800 dark:text-slate-200">
                        {(asset.acquisitionCost ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td className="p-2.5 text-right text-slate-500 dark:text-slate-400 font-mono text-[11px]">
                        <span title="Profile as of capitalization">
                          {asset.depreciationMethod === 'STRAIGHT_LINE' ? 'SL' : 'RB'} @ {asset.depreciationRatePercent}%
                          {asset.usefulLifeYears != null ? ` / ${asset.usefulLifeYears}y` : ''}
                          {asset.salvageValuePercent != null ? ` / ${asset.salvageValuePercent}% salvage` : ''}
                        </span>
                        <span className="block text-[10px] uppercase tracking-wide text-slate-400" title="Locked at capitalization; later product changes never rewrite it">
                          Profile as of capitalization
                        </span>
                      </td>
                      <td className="p-2.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400">
                        {(financials.accumulatedDepreciation ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td className="p-2.5 text-center" onClick={(e) => e.stopPropagation()}>
                        <select
                          value={asset.status}
                          onChange={(e) => onUpdateAssetStatus(asset.id, e.target.value as any)}
                          className={`rounded px-2 py-0.5 text-[10px] font-bold uppercase cursor-pointer ${
                            asset.status === 'ACTIVE'
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                              : asset.status === 'MAINTENANCE'
                              ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          <option value="ACTIVE" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-emerald-400 font-bold`}>ACTIVE</option>
                          <option value="MAINTENANCE" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-amber-400 font-bold`}>MAINTENANCE</option>
                          <option value="DISPOSED" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-400 font-bold`}>DISPOSED</option>
                        </select>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <KeysetLoadMore
          loaded={rows.length}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={loadMore}
          scopeError={scopeError ? loadError : ''}
          className="mt-1"
        />
      </div>

      {/* Asset Location & Quantity Details Modal */}
      {selectedAssetDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <ModalPanel
            label="Fixed Asset Branch Allocation & Deployment Details"
            onClose={closeAssetDetail}
            className={`w-full max-w-lg rounded-2xl shadow-2xl border overflow-hidden text-sm bg-white border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200`}
          >
            <div className={`flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/60`}>
              <h3 className={`font-bold text-sm flex items-center gap-2 text-slate-900 dark:text-slate-100`}>
                <Info className={`h-4 w-4 text-blue-600 dark:text-blue-400`} />
                <span>Fixed Asset Branch Allocation & Deployment Details</span>
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={closeAssetDetail}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {(() => {
                const financials = calculateFixedAssetValues({ ...selectedAssetDetail, acquisitionDateAD: selectedAssetDetail.placedInServiceDateAD || selectedAssetDetail.acquisitionDateAD, asOfDateAD });
                return (
                  <>
                    <div className="bg-blue-50 dark:bg-blue-950/40 p-3.5 rounded-xl border border-blue-200 dark:border-blue-900">
                <span className="text-[10px] font-bold text-blue-800 dark:text-blue-300 uppercase tracking-wider">
                  Asset Identification
                </span>
                <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">
                  {selectedAssetDetail.name}
                </div>
                <div className="text-xs font-mono font-bold text-blue-700 dark:text-blue-400 mt-0.5">
                  Tag Number: {selectedAssetDetail.tagNumber}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800">
                  <span className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase flex items-center gap-1">
                    <Building className={`h-3.5 w-3.5 text-blue-600 dark:text-blue-400`} />
                    Branch Used In
                  </span>
                  <div className="text-xs font-bold text-slate-900 dark:text-slate-100 mt-1">
                    {selectedBranchObj?.name || selectedAssetDetail.branchId}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-1">
                    <MapPin className="h-3 w-3 text-slate-400 shrink-0" />
                    {selectedBranchObj?.location || 'Central Facility'}
                  </div>
                </div>

                <div className="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800">
                  <span className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase flex items-center gap-1">
                    <Layers className={`h-3.5 w-3.5 text-blue-600 dark:text-blue-400`} />
                    Quantity Deployed
                  </span>
                  <div className="text-base font-mono font-extrabold text-blue-700 dark:text-blue-400 mt-1">
                    1 Unit (Tracked Asset)
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Category: {selectedAssetDetail.category}
                  </div>
                </div>
              </div>

              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                <div className="flex justify-between text-slate-600 dark:text-slate-400">
                  <span>Party Invoice / Purchase Date:</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100">{selectedAssetDetail.purchaseInvoiceDateAD || selectedAssetDetail.acquisitionDateAD} ({selectedAssetDetail.purchaseInvoiceDateBS || selectedAssetDetail.acquisitionDateBS})</span>
                </div>
                {selectedAssetDetail.invoiceNo && (
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Party Invoice Ref #:</span>
                    <span className={`font-mono font-bold text-indigo-600 dark:text-indigo-400`}>{selectedAssetDetail.invoiceNo}</span>
                  </div>
                )}
                {selectedAssetDetail.supplierName && (
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Supplier / Vendor:</span>
                    <span className="font-semibold text-slate-800 dark:text-slate-200">{selectedAssetDetail.supplierName}</span>
                  </div>
                )}
                <div className="flex justify-between text-slate-600 dark:text-slate-400">
                  <span>Placed in Service Date:</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100">{selectedAssetDetail.placedInServiceDateAD || selectedAssetDetail.acquisitionDateAD}</span>
                </div>
                <div className="flex justify-between text-slate-600 dark:text-slate-400">
                  <span>Gross Acquisition Cost:</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100">{(selectedAssetDetail.acquisitionCost ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                </div>
                <div className={`flex justify-between text-rose-600 dark:text-rose-400`}>
                  <span>Accumulated Depreciation:</span>
                  <span className="font-mono font-bold">{(financials.accumulatedDepreciation ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                </div>
                <div className="flex justify-between text-emerald-700 dark:text-emerald-400 font-bold border-t border-slate-200 dark:border-slate-800 pt-2">
                  <span>Current Net Book Value:</span>
                  <span className="font-mono">{(financials.netBookValue ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                </div>
              </div>

              <div className="pt-2 flex justify-end">
                <button
                  type="button"
                  onClick={closeAssetDetail}
                  className="rounded-xl bg-blue-600 text-white px-4 py-2 text-xs font-bold hover:bg-blue-700 cursor-pointer shadow-xs"
                >
                  Close Window
                </button>
              </div>
                  </>
                );
              })()}
            </div>
          </ModalPanel>
        </div>
      )}

      {/* Asset Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 overflow-y-auto">
          <ModalPanel
            label="Register New Fixed Asset"
            onClose={closeCreateModal}
            className={`w-full max-w-lg rounded-2xl shadow-2xl border overflow-hidden my-8 text-sm bg-white border-slate-200 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-slate-200`}
          >
            <div className={`flex items-center justify-between border-b p-4 border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/60`}>
              <h3 className={`font-bold text-sm text-slate-900 dark:text-slate-100`}>
                Register New Fixed Asset
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={closeCreateModal}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Asset Tag Number
                  </label>
                  <input
                    type="text"
                    required
                    value={tagNumber}
                    onChange={(e) => setTagNumber(e.target.value)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs font-bold border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Category
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as any)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  >
                    <option value="IT Equipment" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>IT Equipment</option>
                    <option value="Furniture" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>Furniture</option>
                    <option value="Machinery" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>Machinery</option>
                    <option value="Vehicles" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>Vehicles</option>
                    <option value="Fixtures" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>Fixtures</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  Asset Description / Title
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Cisco Optical Core Switch Catalyst 9300"
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-xs placeholder-slate-400 border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder-slate-500`}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Location Branch
                  </label>
                  <select
                    value={branchId}
                    onChange={(e) => setBranchId(e.target.value)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  >
                    {branches.map((b) => (
                      <option key={b.id} value={b.id} className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>
                        {b.name} ({b.code})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <DateField
                    label="Acquisition Date"
                    mode={dateMode}
                    value={acquisitionDateAD}
                    onChange={handleAcquisitionDateChange}
                    required
                  />
                </div>
              </div>

              <div>
                <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1 cursor-pointer">
                  <input
                    id="asset-supplier-warranty-covered"
                    type="checkbox"
                    checked={supplierWarrantyCovered}
                    onChange={(e) => {
                      const covered = e.target.checked;
                      setSupplierWarrantyCovered(covered);
                      setSupplierWarrantyEndDateAD(
                        covered ? warrantyEndFor(acquisitionDateAD, 12) : ''
                      );
                      setWarrantyTouched(!covered);
                    }}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  Supplier Warranty Covered
                </label>
                {supplierWarrantyCovered ? (
                  <input
                    id="asset-supplier-warranty-expiry"
                    type="date"
                    value={supplierWarrantyEndDateAD}
                    onChange={(e) => {
                      setSupplierWarrantyEndDateAD(e.target.value);
                      setWarrantyTouched(true);
                    }}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs font-mono border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  />
                ) : (
                  <span className="inline-block rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    No supplier warranty
                  </span>
                )}
                <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
                  {supplierWarrantyCovered
                    ? 'Prefilled from the acquisition date + 12 months; an edited expiry is kept.'
                    : 'No coverage will be recorded for this asset.'}
                </p>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Cost
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    value={acquisitionCost}
                    onChange={(e) => setAcquisitionCost(Number(e.target.value))}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs font-mono font-bold border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Method
                  </label>
                  <select
                    value={depreciationMethod}
                    onChange={(e) => setDepreciationMethod(e.target.value as any)}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  >
                    <option value="STRAIGHT_LINE" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>Straight Line</option>
                    <option value="REDUCING_BALANCE" className={`bg-white text-slate-900 dark:bg-slate-800 dark:text-slate-100`}>Reducing Balance</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                    Dep. Rate %
                  </label>
                  <input
                    type="number"
                    required
                    min={0}
                    max={100}
                    value={depreciationRatePercent}
                    onChange={(e) => setDepreciationRatePercent(Number(e.target.value))}
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs font-mono border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100`}
                  />
                </div>
              </div>

              {bsError && (
                <p role="alert" className="text-xs font-semibold text-red-600 dark:text-red-400">
                  {bsError}
                </p>
              )}

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeCreateModal}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 shadow-md shadow-blue-600/20 cursor-pointer"
                >
                  Save Asset
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}
    </div>
  );
};
