import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Product } from '../../types';
import type { StockValuationRow } from '../../services/api/inventory';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR, formatNPRInteger } from '../../utils/nprFormat';
import {
  Coins,
  TrendingUp,
  Download,
  AlertTriangle,
  ArrowUpRight
} from 'lucide-react';
import { useClientPagination, TablePagination } from '../../components/common/TablePagination';
import { KpiStrip } from '../../components/common/KpiStrip';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { periodSelectionParams } from '../../utils/periodSelection';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import { linkButton } from '../../components/common/styleConstants';
import { api } from '../../services/api';
import { useBootstrapData } from '../../contexts/AppProviders';

interface StockValuationProps {
  selectedBranchId: string;
  /** Global calendar mode from the header toggle (BS Nepali picker / AD native picker). */
  dateMode?: 'BS' | 'AD';
}

/** One product row of the itemized table, valued over the resolved window. */
interface ItemizedRow {
  prod: Product;
  openingQty: number;
  receivedQty: number;
  deliveredQty: number;
  damagedQty: number;
  closingQty: number;
  closingDamagedQty: number;
  costValuation: number;
  retailValuation: number;
  potentialMargin: number;
  marginPercent: number;
  damagedLoss: number;
  isLow: boolean;
  isOutOfStock: boolean;
}

/**
 * Stock valuation as of ONE resolved period window.
 *
 * The window is resolved on the server (`GET /api/stock-valuation/register`,
 * `resolveStatementWindow(..., 'TRIAL_BALANCE')`), which also computes each
 * product/branch pair's opening and closing quantity from the authoritative
 * stock baseline minus later movements — so a BS month, quarter or fiscal year
 * moves the FIGURES, not just a client-side "latest movement day" filter
 * (docs/dual-date-reporting-plan.md §8). The screen values those quantities at
 * the product's cost and selling price and never reads a stock array.
 */
export const StockValuation: React.FC<StockValuationProps> = ({
  selectedBranchId,
  dateMode = 'BS',
}) => {
  const { branches, products } = useBootstrapData();
  const [activeBranchId, setActiveBranchId] = useState<string>(selectedBranchId);
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [stockStatusFilter, setStockStatusFilter] = useState<'ALL' | 'LOW' | 'NORMAL' | 'OUT_OF_STOCK'>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);

  // The header fiscal year opens the register; BsPeriodPicker replaces it with
  // one canonical BS month/quarter/year; a typed range clears the preset.
  const period = useRegisterPeriodFilter();
  const windowParams = period.selection
    ? periodSelectionParams(period.selection)
    : { from: period.from || undefined, to: period.to || undefined };
  const hasPeriod = Boolean(period.selection || (period.from && period.to));

  const [pairs, setPairs] = useState<StockValuationRow[]>([]);
  const [windowLabel, setWindowLabel] = useState<string>('');
  const [capped, setCapped] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const [subView, setSubView] = useState<'ITEMIZED' | 'CATEGORY' | 'BRANCH'>('ITEMIZED');

  React.useEffect(() => {
    setActiveBranchId(selectedBranchId);
  }, [selectedBranchId]);

  const selectionKey = period.selection ? JSON.stringify(period.selection) : '';

  // Nothing is read until both window bounds exist.
  useEffect(() => {
    if (period.scopePending || !hasPeriod) {
      setPairs([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    api.getStockValuationRegister({
      ...windowParams,
      branchId: activeBranchId !== 'ALL' ? activeBranchId : undefined,
    })
      .then((payload) => {
        if (cancelled) return;
        setPairs(Array.isArray(payload?.rows) ? payload.rows : []);
        setCapped(Boolean(payload?.capped));
        setWindowLabel(String((payload?.window as any)?.label || ''));
      })
      .catch((err: any) => {
        if (cancelled) return;
        setPairs([]);
        setCapped(false);
        setError(err?.message || 'The stock valuation could not be read.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // windowParams is derived from the period, so the period keys are the deps.
  }, [activeBranchId, period.from, period.to, selectionKey, period.scopePending, hasPeriod, retryKey]);

  const productById = useMemo(() => {
    const map = new Map<string, Product>();
    products.forEach((prod) => map.set(prod.id, prod));
    return map;
  }, [products]);

  const pairsByProduct = useMemo(() => {
    const map = new Map<string, StockValuationRow[]>();
    pairs.forEach((row) => {
      const list = map.get(row.productId);
      if (list) list.push(row);
      else map.set(row.productId, [row]);
    });
    return map;
  }, [pairs]);

  const visibleBranches = useMemo(
    () => (activeBranchId === 'ALL' ? branches : branches.filter((b) => b.id === activeBranchId)),
    [activeBranchId, branches]
  );

  const categories = useMemo(
    () => Array.from(new Set(products.map((p) => p.category))).filter(Boolean),
    [products]
  );

  // Itemized valuation: one row per product the window touched or still holds.
  const itemizedValuationData = useMemo<ItemizedRow[]>(() => {
    const rows: ItemizedRow[] = [];
    pairsByProduct.forEach((pairRows, productId) => {
      const prod = productById.get(productId);
      if (!prod) return;
      const totals = pairRows.reduce(
        (acc, row) => ({
          openingQty: acc.openingQty + Number(row.openingQty || 0),
          receivedQty: acc.receivedQty + Number(row.receivedQty || 0),
          deliveredQty: acc.deliveredQty + Number(row.deliveredQty || 0),
          damagedQty: acc.damagedQty + Number(row.damagedQty || 0),
          closingQty: acc.closingQty + Number(row.closingQty || 0),
          closingDamagedQty: acc.closingDamagedQty + Number(row.closingDamagedQty || 0),
        }),
        { openingQty: 0, receivedQty: 0, deliveredQty: 0, damagedQty: 0, closingQty: 0, closingDamagedQty: 0 }
      );
      const costValuation = totals.closingQty * Number(prod.costPrice || 0);
      const retailValuation = totals.closingQty * Number(prod.sellingPrice || 0);
      const potentialMargin = retailValuation - costValuation;
      const threshold = Number(prod.minReorderLevel ?? 0);
      rows.push({
        prod,
        ...totals,
        costValuation,
        retailValuation,
        potentialMargin,
        marginPercent: retailValuation > 0 ? (potentialMargin / retailValuation) * 100 : 0,
        damagedLoss: totals.closingDamagedQty * Number(prod.costPrice || 0),
        isOutOfStock: totals.closingQty <= 0,
        isLow: totals.closingQty > 0 && threshold > 0 && totals.closingQty <= threshold,
      });
    });
    return rows;
  }, [pairsByProduct, productById]);

  // Filtered Itemized Data. Kept as a function of the term so the export can
  // apply the live FilterCard draft while the table keeps the applied search.
  const filterItemized = (searchTerm: string) => itemizedValuationData.filter(({ prod, isLow, isOutOfStock }) => {
    if (selectedCategory !== 'ALL' && prod.category !== selectedCategory) return false;
    if (stockStatusFilter === 'LOW' && !isLow) return false;
    if (stockStatusFilter === 'OUT_OF_STOCK' && !isOutOfStock) return false;
    if (stockStatusFilter === 'NORMAL' && (isLow || isOutOfStock)) return false;

    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase().trim();
      const matchName = (prod?.name || '').toLowerCase().includes(q);
      const matchSKU = (prod?.sku || '').toLowerCase().includes(q);
      const matchBarcode = prod.barcode ? (prod?.barcode || '').toLowerCase().includes(q) : false;
      const matchCat = (prod?.category || '').toLowerCase().includes(q);
      if (!matchName && !matchSKU && !matchBarcode && !matchCat) return false;
    }
    return true;
  });
  const filteredItemized = filterItemized(searchQuery);

  // Overall KPI Aggregations across visible scope
  const grandTotalUnits = filteredItemized.reduce((sum, i) => sum + i.closingQty, 0);
  const grandCostValuation = filteredItemized.reduce((sum, i) => sum + i.costValuation, 0);
  const grandRetailValuation = filteredItemized.reduce((sum, i) => sum + i.retailValuation, 0);
  const grandPotentialMargin = grandRetailValuation - grandCostValuation;
  const grandMarginPercent = grandRetailValuation > 0 ? (grandPotentialMargin / grandRetailValuation) * 100 : 0;
  const grandDamagedLoss = filteredItemized.reduce((sum, i) => sum + i.damagedLoss, 0);

  const itemizedPagination = useClientPagination(filteredItemized, 20, [
    selectedCategory,
    stockStatusFilter,
    searchQuery,
    period.from,
    period.to,
    selectionKey,
  ]);

  // Category Breakdown Data
  const categoryBreakdown = categories.map((cat) => {
    const catItems = itemizedValuationData.filter(({ prod }) => prod.category === cat);
    const catSkus = catItems.length;
    const catUnits = catItems.reduce((sum, i) => sum + i.closingQty, 0);
    const catCostVal = catItems.reduce((sum, i) => sum + i.costValuation, 0);
    const catRetailVal = catItems.reduce((sum, i) => sum + i.retailValuation, 0);
    const catMargin = catRetailVal - catCostVal;
    const catSharePercent = grandCostValuation > 0 ? (catCostVal / grandCostValuation) * 100 : 0;

    return {
      category: cat,
      skusCount: catSkus,
      totalUnits: catUnits,
      costValuation: catCostVal,
      retailValuation: catRetailVal,
      margin: catMargin,
      sharePercent: catSharePercent,
    };
  });

  // Branch Breakdown Data — the same pairs, grouped by the branch that holds them.
  const branchBreakdown = visibleBranches.map((b) => {
    let bUnits = 0;
    let bDamaged = 0;
    let bCostVal = 0;
    let bRetailVal = 0;

    pairs.forEach((row) => {
      if (row.branchId !== b.id) return;
      const prod = productById.get(row.productId);
      if (!prod) return;
      bUnits += Number(row.closingQty || 0);
      bDamaged += Number(row.closingDamagedQty || 0);
      bCostVal += Number(row.closingQty || 0) * Number(prod.costPrice || 0);
      bRetailVal += Number(row.closingQty || 0) * Number(prod.sellingPrice || 0);
    });

    return {
      branch: b,
      totalUnits: bUnits,
      damagedUnits: bDamaged,
      costValuation: bCostVal,
      retailValuation: bRetailVal,
      margin: bRetailVal - bCostVal,
    };
  });

  // Export CSV Handler — the same window and the same filtered rows as the table.
  const exportValuationCSV = () => {
    const columns = [
      { key: 'sku', label: 'SKU Code', formatter: (_: any, row: any) => row.prod.sku },
      { key: 'name', label: 'Product Name', formatter: (_: any, row: any) => row.prod.name },
      { key: 'category', label: 'Category', formatter: (_: any, row: any) => row.prod.category },
      { key: 'unit', label: 'Unit', formatter: (_: any, row: any) => row.prod.unit },
      { key: 'costPrice', label: 'Cost Price', formatter: (_: any, row: any) => row.prod.costPrice },
      { key: 'sellingPrice', label: 'Selling Price', formatter: (_: any, row: any) => row.prod.sellingPrice },
      { key: 'openingQty', label: 'Opening Units' },
      { key: 'receivedQty', label: 'Received in Window' },
      { key: 'deliveredQty', label: 'Delivered in Window' },
      { key: 'damagedQty', label: 'Damaged in Window' },
      { key: 'closingQty', label: 'Closing On Hand Units' },
      { key: 'costValuation', label: 'Total Cost Valuation' },
      { key: 'retailValuation', label: 'Total Retail Valuation' },
      { key: 'potentialMargin', label: 'Potential Gross Margin' },
      { key: 'marginPercent', label: 'Margin %', formatter: (val: number) => `${val.toFixed(1)}%` },
      { key: 'closingDamagedQty', label: 'Damaged Units On Hand' },
      { key: 'damagedLoss', label: 'Damaged Stock Loss Value' },
      { key: 'window', label: 'Window', formatter: () => windowLabel },
    ];
    exportToCSV(
      'Stock_Valuation_Report',
      filterItemized(searchDraftRef.current ?? searchQuery),
      columns
    );
  };

  return (
    <div className="space-y-3">
      {/* Header — shared PageHeader (single h2 per screen rule) */}
      <PageHeader
        title="Stock Valuation & Profit Margin Analysis"
        description="Stock value at cost price, estimated retail value, gross profit potential and category shares, valued as of the resolved period window."
        icon={<Coins className="h-5 w-5 text-emerald-500" />}
        actions={
          <button
            onClick={exportValuationCSV}
            className="flex items-center gap-2 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-500 shadow-md shadow-emerald-950/30 transition-all cursor-pointer"
          >
            <Download className="h-4 w-4 text-white" />
            <span>Export Stock Valuation CSV</span>
          </button>
        }
      />

      {/* Financial figures — one inline bar; every figure opens the itemized
          sub-view where the margin columns live. */}
      <KpiStrip
        items={[
          {
            label: 'Total Inventory Cost Value',
            icon: <Coins className="h-3.5 w-3.5" />,
            tone: 'text-indigo-500 dark:text-indigo-400',
            value: formatNPRInteger(grandCostValuation),
            hint: `At purchase cost across ${(grandTotalUnits ?? 0).toLocaleString('en-IN')} units`,
            onClick: () => setSubView('ITEMIZED'),
            title: 'Show itemized stock table',
          },
          {
            label: 'Estimated Retail Value',
            icon: <TrendingUp className="h-3.5 w-3.5" />,
            tone: 'text-sky-500 dark:text-sky-400',
            value: formatNPRInteger(grandRetailValuation),
            hint: 'At selling price market value',
            onClick: () => setSubView('ITEMIZED'),
            title: 'Show itemized stock table',
          },
          {
            label: 'Potential Gross Profit',
            icon: <ArrowUpRight className="h-3.5 w-3.5" />,
            tone: 'text-emerald-500 dark:text-emerald-400',
            value: formatNPRInteger(grandPotentialMargin),
            hint: `${grandMarginPercent.toFixed(1)}% average margin`,
            onClick: () => setSubView('ITEMIZED'),
            title: 'Show itemized stock table',
          },
          {
            label: 'Damaged Stock Loss Value',
            icon: <AlertTriangle className="h-3.5 w-3.5" />,
            tone: 'text-rose-500 dark:text-rose-400',
            value: formatNPRInteger(grandDamagedLoss),
            hint: 'Damaged stock on hand at cost',
            onClick: () => setSubView('ITEMIZED'),
            title: 'Show itemized stock table',
          },
        ]}
      />

      {/* Controls & Sub-view Switcher — view tabs on their own row, with the
          shared search/filter card below, so the bar never balloons in height
          on narrower desktops (1366x768) where the side-by-side layout forced
          the filter fields to wrap and double the row height. */}
      <div className={`p-3 rounded-2xl border flex flex-col items-stretch gap-3 bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
        {/* View Switcher Buttons */}
        <div className={`p-1 rounded-xl border flex items-center gap-1 self-start bg-slate-100 border-slate-200 dark:bg-slate-900 dark:border-slate-800`}>
          <button
            onClick={() => setSubView('ITEMIZED')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${subView === 'ITEMIZED' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
          >
            Itemized Stock
          </button>
          <button
            onClick={() => setSubView('CATEGORY')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${subView === 'CATEGORY' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
          >
            Category Share
          </button>
          <button
            onClick={() => setSubView('BRANCH')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${subView === 'BRANCH' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
          >
            Branch Matrix
          </button>
        </div>

        {/* Search & Filter Card — shared inline card */}
        <div className="w-full">
          <FilterCard
            searchPlaceholder="Scan Barcode or Search & Enter Product Name / SKU:"
            searchValue={searchQuery}
            onSearchApply={setSearchQuery}
            onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
            hasActiveFilters={
              Boolean(searchQuery) || activeBranchId !== 'ALL' || selectedCategory !== 'ALL' ||
              stockStatusFilter !== 'ALL' || !period.isDefault
            }
            onClearAll={() => {
              setSearchQuery('');
              setActiveBranchId('ALL');
              setSelectedCategory('ALL');
              setStockStatusFilter('ALL');
              period.clearToFiscalYear();
            }}
            rightChildren={
              <>
                <BsPeriodPicker
                  enabled={period.dualDateEnabled}
                  months={period.bsMonths}
                  fiscalYear={period.bsFiscalYear}
                  selection={period.pickerSelection}
                  onSelect={period.selectBsPeriod}
                />
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Branch Location</label>
                  <select
                    value={activeBranchId}
                    onChange={(e) => setActiveBranchId(e.target.value)}
                    className={`h-8 w-40 rounded-xl border px-3 text-xs font-medium cursor-pointer bg-white border-slate-300 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-white`}
                  >
                    <option value="ALL">All Branch Locations</option>
                    {branches.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Category</label>
                  <select
                    value={selectedCategory}
                    onChange={(e) => setSelectedCategory(e.target.value)}
                    className={`h-8 w-40 rounded-xl border px-3 text-xs font-medium cursor-pointer bg-white border-slate-300 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-white`}
                  >
                    <option value="ALL">All Categories</option>
                    {categories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Stock Status</label>
                  <select
                    value={stockStatusFilter}
                    onChange={(e) => setStockStatusFilter(e.target.value as any)}
                    className={`h-8 w-36 rounded-xl border px-3 text-xs font-medium cursor-pointer bg-white border-slate-300 text-slate-800 dark:bg-slate-900 dark:border-slate-800 dark:text-white`}
                  >
                    <option value="ALL">All</option>
                    <option value="LOW">Low Stock</option>
                    <option value="NORMAL">Normal</option>
                    <option value="OUT_OF_STOCK">Out of Stock</option>
                  </select>
                </div>
                <div className="min-w-fit">
                  <PeriodRangeField
                    mode={dateMode}
                    label="Valuation"
                    startAriaLabel="Valuation from"
                    endAriaLabel="Valuation to"
                    requireEnd={false}
                    from={period.draft.from}
                    to={period.draft.to}
                    onChange={(next) => {
                      period.setFrom(next.from);
                      period.setTo(next.to);
                    }}
                    onApply={period.apply}
                    pending={period.pending}
                  />
                </div>
              </>
            }
          />
        </div>
      </div>

      {(windowLabel || loading || error || capped) && (
        <div className={`rounded-xl border px-3 py-2 text-[11px] font-medium ${error
          ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/10 dark:text-rose-300 dark:border-rose-500/30'
          : 'bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800'}`}>
          {error ? (
            <span>
              {error}{' '}
              <button
                onClick={() => setRetryKey((key) => key + 1)}
                className={`${linkButton} font-bold hover:underline cursor-pointer`}
              >
                Retry
              </button>
            </span>
          ) : (
            <span>
              {loading ? 'Reading the window…' : `Window: ${windowLabel || 'not resolved'}`}
              {capped ? ' — capped at the largest valuation the server returns in one read.' : ''}
            </span>
          )}
        </div>
      )}

      {/* SUBVIEW 1: Itemized Stock Table */}
      {subView === 'ITEMIZED' && (
        <div className={`rounded-2xl border shadow-lg overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto max-h-[calc(100vh-20rem)] overflow-y-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className={`sticky top-0 z-20 font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800`}>
                <tr>
                  <th className="px-2.5 py-1.5">Product Name & SKU</th>
                  <th className="px-2.5 py-1.5 text-center">Category</th>
                  <th className="px-2.5 py-1.5 text-center">Opening</th>
                  <th className="px-2.5 py-1.5 text-center">Received</th>
                  <th className="px-2.5 py-1.5 text-center">Delivered</th>
                  <th className="px-2.5 py-1.5 text-center">Damaged</th>
                  <th className="px-2.5 py-1.5 text-center">Closing On Hand</th>
                  <th className="px-2.5 py-1.5 text-right">Cost Valuation (NPR)</th>
                  <th className="px-2.5 py-1.5 text-right">Retail Valuation</th>
                  <th className="px-2.5 py-1.5 text-right">Potential Margin</th>
                  <th className="px-2.5 py-1.5 text-center">Damaged Loss</th>
                </tr>
              </thead>
              <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
                {filteredItemized.length === 0 ? (
                  <tr>
                    <td colSpan={11} className={`p-8 text-center text-slate-500 dark:text-slate-400`}>
                      {loading
                        ? 'Reading the valuation for this window…'
                        : 'No stock valuation records match criteria for this window.'}
                    </td>
                  </tr>
                ) : (
                  itemizedPagination.pagedItems.map(({ prod, openingQty, receivedQty, deliveredQty, damagedQty, closingQty, costValuation, retailValuation, potentialMargin, marginPercent, damagedLoss }) => (
                    <tr key={prod.id} className="hover:bg-slate-200 dark:hover:bg-slate-800/40">
                      <td className="p-2.5">
                        <div className={`font-bold text-slate-900 dark:text-white`}>{prod.name}</div>
                        <div className={`text-[10px] font-mono text-indigo-500 dark:text-indigo-400`}>SKU: {prod.sku}</div>
                      </td>

                      <td className="p-2.5 text-center">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-800`}>
                          {prod.category}
                        </span>
                      </td>

                      <td className={`p-2.5 text-center font-mono text-slate-600 dark:text-slate-400`}>{openingQty}</td>
                      <td className={`p-2.5 text-center font-mono text-emerald-600 dark:text-emerald-400`}>{receivedQty}</td>
                      <td className={`p-2.5 text-center font-mono text-amber-600 dark:text-amber-400`}>{deliveredQty}</td>
                      <td className={`p-2.5 text-center font-mono text-rose-500 dark:text-rose-400`}>{damagedQty}</td>

                      <td className={`p-2.5 text-center font-mono font-bold text-slate-900 dark:text-white`}>
                        {closingQty} <span className={`text-[10px] font-normal text-slate-400 dark:text-slate-500`}>{prod.unit}</span>
                      </td>

                      <td className={`p-2.5 text-right font-mono font-bold text-indigo-600 dark:text-indigo-400`}>
                        {formatNPR(costValuation)}
                      </td>

                      <td className={`p-2.5 text-right font-mono font-bold text-sky-600 dark:text-sky-400`}>
                        {formatNPR(retailValuation)}
                      </td>

                      <td className="p-2.5 text-right font-mono">
                        <div className={`font-bold text-emerald-500 dark:text-emerald-400`}>
                          +{formatNPR(potentialMargin)}
                        </div>
                        <div className={`text-[10px] font-semibold text-slate-400 dark:text-slate-500`}>
                          {marginPercent.toFixed(1)}% margin
                        </div>
                      </td>

                      <td className={`p-2.5 text-center font-mono font-bold text-rose-500 dark:text-rose-400`}>
                        {formatNPR(damagedLoss)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <TablePagination
            page={itemizedPagination.page}
            pageCount={itemizedPagination.pageCount}
            totalItems={itemizedPagination.totalItems}
            rangeStart={itemizedPagination.rangeStart}
            rangeEnd={itemizedPagination.rangeEnd}
            pageSize={itemizedPagination.pageSize}
            onPageChange={itemizedPagination.setPage}
            onPageSizeChange={itemizedPagination.setPageSize}
            className="mt-1"
          />
        </div>
      )}

      {/* SUBVIEW 2: Category Share Table */}
      {subView === 'CATEGORY' && (
        <div className={`rounded-2xl border shadow-lg overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className={`font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800`}>
                <tr>
                  <th className="px-2.5 py-1.5">Category</th>
                  <th className="px-2.5 py-1.5 text-center">SKUs</th>
                  <th className="px-2.5 py-1.5 text-center">Closing Units</th>
                  <th className="px-2.5 py-1.5 text-right">Cost Valuation</th>
                  <th className="px-2.5 py-1.5 text-right">Retail Valuation</th>
                  <th className="px-2.5 py-1.5 text-right">Potential Margin</th>
                  <th className="px-2.5 py-1.5 text-right">Share of Cost Value</th>
                </tr>
              </thead>
              <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
                {categoryBreakdown.map((catRow) => (
                  <tr key={catRow.category} className="hover:bg-slate-200 dark:hover:bg-slate-800/40">
                    <td className={`p-2.5 font-bold text-slate-900 dark:text-white`}>
                      {catRow.category}
                    </td>
                    <td className={`p-2.5 text-center font-mono text-slate-700 dark:text-slate-300`}>{catRow.skusCount} SKUs</td>
                    <td className={`p-2.5 text-center font-mono font-bold text-slate-900 dark:text-white`}>{(catRow.totalUnits ?? 0).toLocaleString('en-IN')} Pcs</td>
                    <td className={`p-2.5 text-right font-mono font-bold text-indigo-500 dark:text-indigo-400`}>
                      {formatNPR(catRow.costValuation)}
                    </td>
                    <td className={`p-2.5 text-right font-mono font-bold text-sky-500 dark:text-sky-400`}>
                      {formatNPR(catRow.retailValuation)}
                    </td>
                    <td className={`p-2.5 text-right font-mono font-bold text-emerald-500 dark:text-emerald-400`}>
                      +{formatNPR(catRow.margin)}
                    </td>
                    <td className="p-2.5 text-right font-mono">
                      <div className="flex items-center justify-end gap-2">
                        <div className={`w-16 rounded-full h-2 overflow-hidden bg-slate-200 dark:bg-slate-800`}>
                          <div
                            className={`h-full rounded-full bg-indigo-500 dark:bg-indigo-400`}
                            style={{ width: `${Math.min(100, catRow.sharePercent)}%` }}
                          />
                        </div>
                        <span className={`font-bold text-slate-900 dark:text-white`}>{catRow.sharePercent.toFixed(1)}%</span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SUBVIEW 3: Branch Matrix Table */}
      {subView === 'BRANCH' && (
        <div className={`rounded-2xl border shadow-lg overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className={`font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800`}>
                <tr>
                  <th className="px-2.5 py-1.5">Branch Location</th>
                  <th className="px-2.5 py-1.5 text-center">Closing Units</th>
                  <th className="px-2.5 py-1.5 text-center">Damaged Units</th>
                  <th className="px-2.5 py-1.5 text-right">Cost Valuation</th>
                  <th className="px-2.5 py-1.5 text-right">Retail Valuation</th>
                  <th className="px-2.5 py-1.5 text-right">Profit Potential</th>
                </tr>
              </thead>
              <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
                {branchBreakdown.map((bRow) => (
                  <tr key={bRow.branch.id} className="hover:bg-slate-200 dark:hover:bg-slate-800/40">
                    <td className="p-2.5">
                      <div className={`font-bold text-slate-900 dark:text-white`}>
                        {bRow.branch.name}
                      </div>
                      <div className={`text-[10px] font-mono text-slate-400 dark:text-slate-500`}>
                        Code: {bRow.branch.code} {bRow.branch.isHeadquarters ? '• Central HQ' : ''}
                      </div>
                    </td>
                    <td className={`p-2.5 text-center font-mono font-bold text-slate-900 dark:text-white`}>{(bRow.totalUnits ?? 0).toLocaleString('en-IN')} Pcs</td>
                    <td className={`p-2.5 text-center font-mono font-bold text-rose-500 dark:text-rose-400`}>
                      {bRow.damagedUnits} Pcs
                    </td>
                    <td className={`p-2.5 text-right font-mono font-bold text-indigo-500 dark:text-indigo-400`}>
                      {formatNPR(bRow.costValuation)}
                    </td>
                    <td className={`p-2.5 text-right font-mono font-bold text-sky-500 dark:text-sky-400`}>
                      {formatNPR(bRow.retailValuation)}
                    </td>
                    <td className={`p-2.5 text-right font-mono font-bold text-emerald-500 dark:text-emerald-400`}>
                      +{formatNPR(bRow.margin)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
