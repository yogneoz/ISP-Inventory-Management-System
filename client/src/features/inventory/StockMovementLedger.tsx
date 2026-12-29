import React, { useEffect, useMemo, useRef, useState } from 'react';
import { TransactionLog, Product, Branch, InventoryStock, StockOperation, Shipment, PurchaseOrder, DamageRecord } from '../../types';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';
import { formatDualDate, formatBSDate } from '../../utils/nepaliCalendar';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { useKeysetPager } from '../../hooks/useKeysetPager';
import { useAnyTabActive } from '../../components/common/KeepMounted';
import { periodSelectionParams } from '../../utils/periodSelection';
import {
  BookOpen,
  Download
} from 'lucide-react';
import { useClientPagination, TablePagination } from '../../components/common/TablePagination';
import { KpiStrip } from '../../components/common/KpiStrip';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import { utilityAlert } from '../../components/common/DialogProvider';
import { linkButton } from '../../components/common/styleConstants';
import { api } from '../../services/api';
import { useBootstrapData } from '../../contexts/AppProviders';

interface StockMovementLedgerProps {
  shipments?: Shipment[];
  selectedBranchId: string;
  fiscalYearStartAD?: string;
  fiscalYearEndAD?: string;
  /** Bumped by App on every domain that writes transaction_logs. */
  sseRefreshKey?: number;
  dateMode: 'BS' | 'AD';
}

export const StockMovementLedger: React.FC<StockMovementLedgerProps> = ({
  shipments = [],
  selectedBranchId,
  fiscalYearStartAD,
  fiscalYearEndAD,
  sseRefreshKey = 0,
  dateMode,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, products } = useBootstrapData();
  // O(1) product lookups for log filtering and exports. The old per-row
  // `products.find()` made filtering O(logs x products).
  const productsById = useMemo(() => {
    const map = new Map<string, Product>();
    for (const product of products) map.set(product.id, product);
    return map;
  }, [products]);
  const productsBySku = useMemo(() => {
    const map = new Map<string, Product>();
    for (const product of products) {
      if (product.sku && !map.has(product.sku)) map.set(product.sku, product);
    }
    return map;
  }, [products]);
  const findProductForLog = (productId?: string | null, productSku?: string | null) =>
    (productId ? productsById.get(productId) : undefined) ??
    (productSku ? productsBySku.get(productSku) : undefined);

  const [activeBranchId, setActiveBranchId] = useState<string>(selectedBranchId);

  // The header bar owns the fiscal year. This register opens on that year's
  // window and offers its BS month/quarter presets; ONE resolved window drives
  // the rows, the opening/closing figures and both exports, and the server
  // computes the opening balances for the whole window so paging cannot move
  // them (docs/dual-date-reporting-plan.md §8).
  const period = useRegisterPeriodFilter();
  const windowParams = period.selection
    ? periodSelectionParams(period.selection)
    : { from: period.from || undefined, to: period.to || undefined };
  const hasPeriod = Boolean(period.selection || (period.from && period.to));
  const startDateAD = period.from;
  const endDateAD = period.to;

  const [logsRetryKey, setLogsRetryKey] = useState(0);
  const tabActive = useAnyTabActive(['stock-ledger']);
  const movementPager = useKeysetPager<TransactionLog, {
    opening: Array<{ productId: string | null; branchId: string | null; openingQty: number }>;
    totals: Array<{ productId: string | null; branchId: string | null; receivedQty: number; deliveredQty: number; damagedQty: number }>;
    totalItems: number;
    capped: boolean;
  }>({
    fetchPage: async (cursor) => {
      const page = await api.getStockMovementRegister({
        ...windowParams,
        branchId: activeBranchId !== 'ALL' ? activeBranchId : undefined,
        cursor,
        limit: 200,
      });
      return {
        items: page.items || page.data || [],
        nextCursor: page.nextCursor ?? null,
        hasMore: Boolean(page.hasMore),
        meta: {
          opening: page.opening || [],
          totals: page.totals || [],
          totalItems: Number(page.totalItems ?? 0),
          capped: Boolean(page.capped),
        },
      };
    },
    resetKey: [
      activeBranchId,
      period.selection ? JSON.stringify(period.selection) : '',
      period.from,
      period.to,
      logsRetryKey,
      sseRefreshKey,
    ].join('\u0000'),
    active: tabActive,
    // Nothing is read until both window bounds exist.
    enabled: !period.scopePending && hasPeriod,
  });
  const windowRows = movementPager.rows;
  const logsLoading = movementPager.loading;
  const logsError = movementPager.error || '';
  const logsCapped = Boolean(movementPager.meta?.capped);
  const windowRowTotal = Number(movementPager.meta?.totalItems ?? 0);
  const openingPairs = movementPager.meta?.opening || [];
  const totalsPairs = movementPager.meta?.totals || [];
  // The matrix derives every opening/closing figure from the server's window
  // pairs. Until that read lands, an empty meta would print every product as
  // zero on hand — a false balance, not a loading state — and an export taken
  // then would write that false matrix. Gate rows and the summary export on the
  // settled first page of the window.
  const windowReady = Boolean(movementPager.meta) && !logsLoading && !logsError;
  const windowNotice = logsError
    ? `Could not load the movement window: ${logsError}`
    : 'Reading the movement window…';

  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  const [viewTab, setViewTab] = useState<'SUMMARY_MATRIX' | 'TRANSACTION_LOGS'>('SUMMARY_MATRIX');

  // Keep the ledger branch filter aligned with the global branch context.
  useEffect(() => {
    setActiveBranchId(selectedBranchId);
  }, [selectedBranchId]);

  const categories = Array.from(new Set(products.map((p) => p.category)));

  // Date Presets
  // A preset is an explicit choice, so it applies at once rather than waiting
  // for Query like a typed date does. There is no "all time": the server reads a
  // named period, and a periodless request is the coded 400 EMPTY_WINDOW.
  const applyPreset = (preset: 'THIS_MONTH' | 'LAST_30_DAYS' | 'THIS_YEAR') => {
    const today = new Date();
    const iso = (date: Date) => date.toISOString().split('T')[0];
    if (preset === 'THIS_MONTH') {
      return period.applyNow({
        from: iso(new Date(today.getFullYear(), today.getMonth(), 1)),
        to: iso(today),
      });
    }
    if (preset === 'LAST_30_DAYS') {
      return period.applyNow({
        from: iso(new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000)),
        to: iso(today),
      });
    }
    return period.applyNow({
      from: iso(new Date(today.getFullYear(), 0, 1)),
      to: iso(today),
    });
  };

  // Rows arrive already scoped to the applied window and branch by the server,
  // so only this screen's own category and search filters apply here. Kept as a
  // function of the term so an export can use the live FilterCard draft.
  const filterLogs = (searchTerm: string) => windowRows.filter((log) => {
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase().trim();
      const matchName = (log?.productName || '').toLowerCase().includes(q);
      const matchSku = (log?.productSku || '').toLowerCase().includes(q);
      const matchedProd = findProductForLog(log.productId, log.productSku);
      if (selectedCategory !== 'ALL' && matchedProd?.category !== selectedCategory) return false;
      const matchBarcode = matchedProd?.barcode ? (matchedProd?.barcode || '').toLowerCase().includes(q) : false;
      const matchTx = (log?.transactionNumber || '').toLowerCase().includes(q);
      const matchType = (log?.changeType || '').toLowerCase().includes(q);
      if (!matchName && !matchSku && !matchBarcode && !matchTx && !matchType) return false;
    } else if (selectedCategory !== 'ALL') {
      const matchedProd = findProductForLog(log.productId, log.productSku);
      if (matchedProd?.category !== selectedCategory) return false;
    }
    return true;
  });
  const filteredLogs = filterLogs(searchQuery);

  // Opening balances and the window's own movement totals are the server's
  // figures for the WHOLE window (stock on hand minus every later movement),
  // summed here across the branches in scope. Closing is derived from those
  // three, so the matrix, the KPI strip and the summary export cannot disagree
  // with the rows, and a page boundary cannot move an opening balance.
  const openingByProduct = new Map<string, number>();
  for (const pair of openingPairs) {
    if (!pair.productId) continue;
    openingByProduct.set(pair.productId, (openingByProduct.get(pair.productId) || 0) + Number(pair.openingQty || 0));
  }
  const movementByProduct = new Map<string, { received: number; delivered: number; damaged: number }>();
  for (const pair of totalsPairs) {
    if (!pair.productId) continue;
    const current = movementByProduct.get(pair.productId) || { received: 0, delivered: 0, damaged: 0 };
    current.received += Number(pair.receivedQty || 0);
    current.delivered += Number(pair.deliveredQty || 0);
    current.damaged += Number(pair.damagedQty || 0);
    movementByProduct.set(pair.productId, current);
  }

  const productLedgerMatrix = products.map((prod) => {
    const unitCost = prod.costPrice;
    const openingQty = openingByProduct.get(prod.id) || 0;
    const moved = movementByProduct.get(prod.id) || { received: 0, delivered: 0, damaged: 0 };
    const receivedQty = moved.received;
    const deliveredQty = moved.delivered;
    const damagedQty = moved.damaged;
    const closingQty = openingQty + receivedQty - deliveredQty - damagedQty;

    return {
      prod,
      unitCost,
      openingQty,
      openingValue: openingQty * unitCost,
      receivedQty,
      receivedValue: receivedQty * unitCost,
      deliveredQty,
      deliveredValue: deliveredQty * unitCost,
      damagedQty,
      damagedValue: damagedQty * unitCost,
      closingQty,
      closingValue: closingQty * unitCost,
    };
  });

  // Filter Product Ledger Matrix by Category and Search
  const filterProductLedger = (searchTerm: string) => productLedgerMatrix.filter(({ prod }) => {
    if (selectedCategory !== 'ALL' && prod.category !== selectedCategory) return false;
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase().trim();
      const matchName = (prod?.name || '').toLowerCase().includes(q);
      const matchSku = (prod?.sku || '').toLowerCase().includes(q);
      const matchBarcode = prod.barcode ? (prod?.barcode || '').toLowerCase().includes(q) : false;
      if (!matchName && !matchSku && !matchBarcode) return false;
    }
    return true;
  });
  const filteredProductLedger = filterProductLedger(searchQuery);

  // Quantity Totals for Summary Matrix
  const totalOpeningQty = filteredProductLedger.reduce((sum, p) => sum + p.openingQty, 0);
  const totalReceivedQty = filteredProductLedger.reduce((sum, p) => sum + p.receivedQty, 0);
  const totalDeliveredQty = filteredProductLedger.reduce((sum, p) => sum + p.deliveredQty, 0);
  const totalDamagedQty = filteredProductLedger.reduce((sum, p) => sum + p.damagedQty, 0);
  const totalClosingQty = filteredProductLedger.reduce((sum, p) => sum + p.closingQty, 0);

  // KPI & Financial Summary Card Totals
  const totalOpeningVal = filteredProductLedger.reduce((sum, p) => sum + p.openingValue, 0);
  const totalReceivedVal = filteredProductLedger.reduce((sum, p) => sum + p.receivedValue, 0);
  const totalDeliveredVal = filteredProductLedger.reduce((sum, p) => sum + p.deliveredValue, 0);
  const totalDamagedVal = filteredProductLedger.reduce((sum, p) => sum + p.damagedValue, 0);
  const totalClosingVal = filteredProductLedger.reduce((sum, p) => sum + p.closingValue, 0);

  // Totals for Detailed Transaction Logs
  const totalLogQtyChanged = filteredLogs.reduce((sum, l) => sum + l.quantityChanged, 0);
  const totalLogVal = filteredLogs.reduce((sum, l) => sum + (Math.abs(l.quantityChanged) * l.unitCost), 0);

  const productLedgerPagination = useClientPagination(filteredProductLedger, 20, [
    activeBranchId,
    selectedCategory,
    searchQuery,
  ]);
  const transactionLogsPagination = useClientPagination(filteredLogs, 25, [
    activeBranchId,
    startDateAD,
    endDateAD,
    selectedCategory,
    searchQuery,
  ]);

  // Export Product Ledger CSV with Total Summary Row
  const exportLedgerCSV = () => {
    if (!windowReady) {
      utilityAlert('Export cancelled: the movement window has not finished loading. No file was written.');
      return;
    }
    // A file exported right after typing must reflect the draft, not the search
    // the table had applied a debounce earlier.
    const exportLedger = filterProductLedger(searchDraftRef.current ?? searchQuery);
    const rows = exportLedger.map((r) => ({
      sku: r.prod.sku,
      name: r.prod.name,
      category: r.prod.category,
      unitCost: r.unitCost,
      openingQty: r.openingQty,
      openingValue: r.openingValue,
      receivedQty: r.receivedQty,
      receivedValue: r.receivedValue,
      deliveredQty: r.deliveredQty,
      deliveredValue: r.deliveredValue,
      damagedQty: r.damagedQty,
      damagedValue: r.damagedValue,
      closingQty: r.closingQty,
      closingValue: r.closingValue,
    }));

    // Append Summary Total Row
    rows.push({
      sku: 'TOTAL_SUMMARY',
      name: `Grand Total (${exportLedger.length} SKUs)`,
      category: 'ALL',
      unitCost: 0,
      openingQty: exportLedger.reduce((sum, r) => sum + r.openingQty, 0),
      openingValue: exportLedger.reduce((sum, r) => sum + r.openingValue, 0),
      receivedQty: exportLedger.reduce((sum, r) => sum + r.receivedQty, 0),
      receivedValue: exportLedger.reduce((sum, r) => sum + r.receivedValue, 0),
      deliveredQty: exportLedger.reduce((sum, r) => sum + r.deliveredQty, 0),
      deliveredValue: exportLedger.reduce((sum, r) => sum + r.deliveredValue, 0),
      damagedQty: exportLedger.reduce((sum, r) => sum + r.damagedQty, 0),
      damagedValue: exportLedger.reduce((sum, r) => sum + r.damagedValue, 0),
      closingQty: exportLedger.reduce((sum, r) => sum + r.closingQty, 0),
      closingValue: exportLedger.reduce((sum, r) => sum + r.closingValue, 0),
    });

    const columns = [
      { key: 'sku', label: 'SKU Code' },
      { key: 'name', label: 'Product Name' },
      { key: 'category', label: 'Category' },
      { key: 'unitCost', label: 'Unit Cost Price (NPR)' },
      { key: 'openingQty', label: 'Opening Qty' },
      { key: 'openingValue', label: 'Opening Cost Value (NPR)' },
      { key: 'receivedQty', label: 'Received Qty' },
      { key: 'receivedValue', label: 'Received Value (NPR)' },
      { key: 'deliveredQty', label: 'Delivered Qty' },
      { key: 'deliveredValue', label: 'Delivered Value (NPR)' },
      { key: 'damagedQty', label: 'Damaged Qty' },
      { key: 'damagedValue', label: 'Damaged Loss Value (NPR)' },
      { key: 'closingQty', label: 'Closing Qty' },
      { key: 'closingValue', label: 'Closing Cost Value (NPR)' },
    ];
    exportToCSV({
      filename: 'Stock_Movement_Ledger_Report',
      reportTitle: 'Stock Movement Ledger Summary Matrix',
      branchName: activeBranchId && activeBranchId !== 'ALL' ? branches.find((b) => b.id === activeBranchId)?.name || `Branch ${activeBranchId}` : 'All Branches (Consolidated)',
      data: rows,
      columns,
    });
  };

  // Export Transaction Logs CSV — the WHOLE applied window, read from the
  // server, not just the page on screen.
  const exportLogsCSV = async () => {
    const columns = [
      { key: 'transactionNumber', label: 'Transaction #' },
      { key: 'timestampAD', label: 'Timestamp (AD)' },
      {
        key: 'timestampBS',
        label: 'Timestamp (BS)',
        formatter: (_: any, r: any) => formatBSDate(r.timestampAD || r.timestampBS),
      },
      { key: 'productSku', label: 'SKU' },
      { key: 'productName', label: 'Product Name' },
      {
        key: 'branchId',
        label: 'Branch Location',
        formatter: (val: string) => branches.find((b) => b.id === val)?.name || val,
      },
      { key: 'changeType', label: 'Movement Event Type' },
      { key: 'quantityBefore', label: 'Qty Before' },
      { key: 'quantityChanged', label: 'Qty Changed (+/-)' },
      { key: 'quantityAfter', label: 'Qty After' },
      { key: 'unitCost', label: 'Unit Cost (NPR)' },
      {
        key: 'totalValue',
        label: 'Total Movement Value (NPR)',
        formatter: (_: any, r: any) => String(Math.abs(r.quantityChanged) * r.unitCost),
      },
      { key: 'referenceDocId', label: 'Ref Document ID' },
    ];
    let exportRows: TransactionLog[];
    try {
      const envelope = await api.getStockMovementRegister({
        ...windowParams,
        branchId: activeBranchId !== 'ALL' ? activeBranchId : undefined,
        all: true,
      });
      exportRows = envelope.items || envelope.data || [];
    } catch {
      // A failed full read must write no file: the loaded page would look like
      // the whole window.
      utilityAlert('Export cancelled: the window could not be read. No file was written.');
      return;
    }
    exportToCSV({
      filename: 'Stock_Movement_Logs_Detail',
      reportTitle: 'Stock Movement Event & Transaction Logs Report',
      branchName: activeBranchId && activeBranchId !== 'ALL' ? branches.find((b) => b.id === activeBranchId)?.name || `Branch ${activeBranchId}` : 'All Branches (Consolidated)',
      data: filterLogs(searchDraftRef.current ?? searchQuery) && exportRows.filter((row) => {
        const term = (searchDraftRef.current ?? searchQuery).toLowerCase().trim();
        if (selectedCategory !== 'ALL') {
          const matched = findProductForLog(row.productId, row.productSku);
          if (matched?.category !== selectedCategory) return false;
        }
        if (!term) return true;
        return [row.productName, row.productSku, row.transactionNumber, row.changeType]
          .some((value) => String(value || '').toLowerCase().includes(term));
      }),
      columns,
    });
  };

  return (
    <div className="space-y-3">
      {/* Header — shared PageHeader (single h2 per screen rule) */}
      <PageHeader
        title="Stock Movement Ledger"
        description="Track opening stock balances, inbound receipts, dispatches, damaged stock, and closing valuations."
        icon={<BookOpen className="h-5 w-5 text-indigo-500" />}
        actions={
          viewTab === 'SUMMARY_MATRIX' ? (
            <button
              type="button"
              onClick={exportLedgerCSV}
              disabled={!windowReady}
              title={windowReady ? 'Export the whole settled window matrix' : 'The movement window is still loading'}
              className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-500 shadow-xs transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export Ledger Summary</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={exportLogsCSV}
              disabled={!windowReady}
              title={windowReady ? 'Export every movement inside the resolved window' : 'The movement window is still loading'}
              className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-500 shadow-xs transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export Detailed Logs</span>
            </button>
          )
        }
      />
      {/* Date Filter & Control Bar — shared FilterCard for consistency with
          every other register screen. Presets + subview switcher ride in the
          right-hand slot. */}
      <FilterCard
        summary={
    <KpiStrip
            items={[
              { label: 'Opening Value', value: formatNPR(totalOpeningVal ?? 0), hint: `${totalOpeningQty} Units` },
              {
                label: 'Inbound Received',
                value: `+${formatNPR(totalReceivedVal ?? 0)}`,
                hint: `+${totalReceivedQty} Units`,
                tone: 'text-emerald-500 dark:text-emerald-400',
              },
              {
                label: 'Outbound Delivered',
                value: `-${formatNPR(totalDeliveredVal ?? 0)}`,
                hint: `-${totalDeliveredQty} Units`,
                tone: 'text-sky-500 dark:text-sky-400',
              },
              {
                label: 'Damaged Loss',
                value: `-${formatNPR(totalDamagedVal ?? 0)}`,
                hint: `-${totalDamagedQty} Units`,
                tone: 'text-rose-500 dark:text-rose-400',
              },
              {
                label: 'Closing Value',
                value: formatNPR(totalClosingVal ?? 0),
                hint: `${totalClosingQty} Units`,
                tone: 'text-indigo-500 dark:text-indigo-400',
              },
            ]}
          />
        }
        searchPlaceholder="Search by Product Name, SKU or Barcode..."
        searchValue={searchQuery}
        onSearchApply={setSearchQuery}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        hasActiveFilters={
          Boolean(searchQuery) || activeBranchId !== 'ALL' || selectedCategory !== 'ALL' ||
          !period.isDefault
        }
        onClearAll={() => {
          setSearchQuery('');
          setActiveBranchId('ALL');
          setSelectedCategory('ALL');
          period.clearToFiscalYear();
        }}
        rightChildren={
          <div className="flex items-center gap-1.5 text-[11px]">
            <button onClick={() => applyPreset('THIS_MONTH')} className={`${linkButton} font-semibold hover:underline cursor-pointer text-indigo-500 dark:text-indigo-400`}>
              This Month
            </button>
            <span className="text-slate-400">•</span>
            <button onClick={() => applyPreset('LAST_30_DAYS')} className={`${linkButton} font-semibold hover:underline cursor-pointer text-indigo-500 dark:text-indigo-400`}>
              Last 30 Days
            </button>
            <span className="text-slate-400">•</span>
            <button onClick={() => applyPreset('THIS_YEAR')} className={`${linkButton} font-semibold hover:underline cursor-pointer text-indigo-500 dark:text-indigo-400`}>
              This Year
            </button>
            <span className="text-slate-300 dark:text-slate-700">|</span>
            <div className="flex h-8 items-center gap-1 rounded-lg border p-0.5 bg-slate-100 border-slate-200 dark:bg-slate-900 dark:border-slate-800">
              <button
                onClick={() => setViewTab('SUMMARY_MATRIX')}
                className={`h-full px-2.5 rounded-md text-[11px] font-bold transition-all cursor-pointer ${viewTab === 'SUMMARY_MATRIX' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
              >
                Summary Matrix
              </button>
              <button
                onClick={() => setViewTab('TRANSACTION_LOGS')}
                className={`h-full px-2.5 rounded-md text-[11px] font-bold transition-all cursor-pointer ${viewTab === 'TRANSACTION_LOGS' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'}`}
              >
                Event Logs ({filteredLogs.length})
              </button>
            </div>
          </div>
        }
        filterChildren={
          <>
            <div className="min-w-fit">
              <PeriodRangeField
                mode={dateMode}
                label="Movement date"
                startAriaLabel="Movement date from"
                endAriaLabel="Movement date to"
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
                className="h-8 w-40 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white cursor-pointer"
              >
                <option value="ALL">All Branch Locations</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">Category</label>
              <select
                value={selectedCategory}
                onChange={(e) => setSelectedCategory(e.target.value)}
                className="h-8 w-36 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white cursor-pointer"
              >
                <option value="ALL">All Categories</option>
                {categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>
          </>
        }
        footnote={
          logsError ? (
            <span className="flex flex-wrap items-center gap-2">
              <span>{logsError}</span>
              <button
                type="button"
                onClick={() => setLogsRetryKey((v) => v + 1)}
                className="font-bold text-rose-700 hover:underline dark:text-rose-300 cursor-pointer"
              >
                Retry
              </button>
            </span>
          ) : logsLoading ? (
            <span>Loading the movement window…</span>
          ) : logsCapped ? (
            <span>
              Showing the first page of this window ({windowRowTotal} movement(s) in it). Narrow the range to see fewer rows.
            </span>
          ) : undefined
        }
      />

      {/* VIEW 1: Summary Matrix Table - Maximize height */}
      {viewTab === 'SUMMARY_MATRIX' && (
        <div className={`rounded-xl border shadow-md overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto max-h-[calc(100vh-16rem)] overflow-y-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className={`sticky top-0 z-20 font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800`}>
                <tr>
                  <th className="px-2.5 py-1.5 sticky left-0 z-30 bg-inherit border-r min-w-[180px]">Product SKU & Name</th>
                  <th className="px-2.5 py-1.5 text-center">Unit Cost</th>
                  <th className="px-2.5 py-1.5 text-center border-l bg-slate-500/5">Opening Qty</th>
                  <th className="px-2.5 py-1.5 text-right border-r bg-slate-500/5">Opening Value</th>
                  <th className={`px-2.5 py-1.5 text-center bg-emerald-500/5 text-emerald-600 dark:text-emerald-400`}>Received Qty</th>
                  <th className={`px-2.5 py-1.5 text-right border-r bg-emerald-500/5 text-emerald-600 dark:text-emerald-400`}>Received Value</th>
                  <th className={`px-2.5 py-1.5 text-center bg-sky-500/5 text-sky-600 dark:text-sky-400`}>Delivered Qty</th>
                  <th className={`px-2.5 py-1.5 text-right border-r bg-sky-500/5 text-sky-600 dark:text-sky-400`}>Delivered Value</th>
                  <th className={`px-2.5 py-1.5 text-center bg-rose-500/5 text-rose-500 dark:text-rose-400`}>Damaged Qty</th>
                  <th className={`px-2.5 py-1.5 text-center border-l border-r bg-indigo-500/10 text-indigo-500 dark:text-indigo-400`}>Closing Qty</th>
                  <th className={`px-2.5 py-1.5 text-right bg-indigo-500/10 text-indigo-500 dark:text-indigo-400`}>Closing Value (NPR)</th>
                </tr>
              </thead>
              <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
                {!windowReady ? (
                  <tr>
                    <td colSpan={11} className="p-8 text-center text-slate-500">
                      {windowNotice}
                    </td>
                  </tr>
                ) : filteredProductLedger.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="p-8 text-center text-slate-500">
                      No stock items found in movement ledger.
                    </td>
                  </tr>
                ) : (
                  productLedgerPagination.pagedItems.map(({ prod, unitCost, openingQty, openingValue, receivedQty, receivedValue, deliveredQty, deliveredValue, damagedQty, damagedValue, closingQty, closingValue }) => (
                    <tr key={prod.id} className="group transition-colors hover:bg-slate-200 dark:hover:bg-slate-800/40">
                      <td className={`p-2.5 sticky left-0 z-10 border-r font-medium bg-white dark:bg-[#0f1218] transition-colors group-hover:bg-slate-200 dark:group-hover:bg-slate-800/40`}>
                        <div className={`font-bold text-slate-900 dark:text-white`}>{prod.name}</div>
                        <div className={`text-[10px] font-mono text-indigo-500 dark:text-indigo-400`}>SKU: {prod.sku} • {prod.category}</div>
                      </td>

                      <td className="p-2.5 text-center font-mono text-slate-500">
                        {formatNPR(unitCost ?? 0)}
                      </td>

                      {/* Opening */}
                      <td className="p-2.5 text-center font-mono font-bold border-l bg-slate-500/5">
                        {openingQty} {prod.unit}
                      </td>
                      <td className="p-2.5 text-right font-mono border-r bg-slate-500/5 text-slate-500">
                        {formatNPR(openingValue ?? 0)}
                      </td>

                      {/* Received */}
                      <td className={`p-2.5 text-center font-mono font-bold bg-emerald-500/5 text-emerald-500 dark:text-emerald-400`}>
                        +{receivedQty}
                      </td>
                      <td className={`p-2.5 text-right font-mono border-r bg-emerald-500/5 font-semibold text-emerald-500 dark:text-emerald-400`}>
                        +{formatNPR(receivedValue ?? 0)}
                      </td>

                      {/* Delivered */}
                      <td className={`p-2.5 text-center font-mono font-bold bg-sky-500/5 text-sky-500 dark:text-sky-400`}>
                        -{deliveredQty}
                      </td>
                      <td className={`p-2.5 text-right font-mono border-r bg-sky-500/5 font-semibold text-sky-500 dark:text-sky-400`}>
                        -{formatNPR(deliveredValue ?? 0)}
                      </td>

                      {/* Damaged */}
                      <td className={`p-2.5 text-center font-mono font-bold bg-rose-500/5 text-rose-500 dark:text-rose-400`}>
                        {damagedQty > 0 ? `-${damagedQty}` : '0'}
                      </td>

                      {/* Closing */}
                      <td className={`p-2.5 text-center font-mono font-bold border-l border-r bg-indigo-500/10 text-xs text-indigo-500 dark:text-indigo-400`}>
                        {closingQty} {prod.unit}
                      </td>
                      <td className={`p-2.5 text-right font-mono font-bold bg-indigo-500/10 text-indigo-600 dark:text-indigo-400`}>
                        {formatNPR(closingValue ?? 0)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {/* Grand Total Footer Row */}
              <tfoot className={`sticky bottom-0 z-20 font-bold uppercase text-[10px] tracking-wider border-t bg-slate-100 text-slate-800 border-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:border-slate-800`}>
                <tr>
                  <td className={`p-2.5 sticky left-0 z-30 border-r font-bold bg-slate-100 dark:bg-slate-900`}>
                    Grand Total ({filteredProductLedger.length} SKUs)
                  </td>
                  <td className="p-2.5 text-center font-mono text-slate-400">-</td>
                  <td className="p-2.5 text-center font-mono font-bold border-l bg-slate-500/10">
                    {totalOpeningQty}
                  </td>
                  <td className="p-2.5 text-right font-mono border-r bg-slate-500/10">
                    {formatNPR(totalOpeningVal ?? 0)}
                  </td>
                  <td className={`p-2.5 text-center font-mono font-bold bg-emerald-500/10 text-emerald-500 dark:text-emerald-400`}>
                    +{totalReceivedQty}
                  </td>
                  <td className={`p-2.5 text-right font-mono border-r bg-emerald-500/10 text-emerald-500 dark:text-emerald-400`}>
                    +{formatNPR(totalReceivedVal ?? 0)}
                  </td>
                  <td className={`p-2.5 text-center font-mono font-bold bg-sky-500/10 text-sky-500 dark:text-sky-400`}>
                    -{totalDeliveredQty}
                  </td>
                  <td className={`p-2.5 text-right font-mono border-r bg-sky-500/10 text-sky-500 dark:text-sky-400`}>
                    -{formatNPR(totalDeliveredVal ?? 0)}
                  </td>
                  <td className={`p-2.5 text-center font-mono font-bold bg-rose-500/10 text-rose-500 dark:text-rose-400`}>
                    -{totalDamagedQty}
                  </td>
                  <td className={`p-2.5 text-center font-mono font-bold border-l border-r bg-indigo-500/20 text-indigo-500 dark:text-indigo-400`}>
                    {totalClosingQty}
                  </td>
                  <td className={`p-2.5 text-right font-mono font-extrabold bg-indigo-500/20 text-indigo-500 dark:text-indigo-400`}>
                    {formatNPR(totalClosingVal ?? 0)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <TablePagination
            page={productLedgerPagination.page}
            pageCount={productLedgerPagination.pageCount}
            totalItems={productLedgerPagination.totalItems}
            rangeStart={productLedgerPagination.rangeStart}
            rangeEnd={productLedgerPagination.rangeEnd}
            pageSize={productLedgerPagination.pageSize}
            onPageChange={productLedgerPagination.setPage}
            onPageSizeChange={productLedgerPagination.setPageSize}
            className="mt-1"
          />
        </div>
      )}

      {/* VIEW 2: Detailed Transaction Logs Table - Maximize height */}
      {viewTab === 'TRANSACTION_LOGS' && (
        <div className={`rounded-xl border shadow-md overflow-hidden bg-white border-slate-200 dark:bg-[#0f1218] dark:border-slate-800`}>
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto max-h-[calc(100vh-16rem)] overflow-y-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className={`sticky top-0 z-20 font-bold text-[10px] tracking-wider border-b bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800`}>
                <tr>
                  <th className="px-2.5 py-1.5">Tx Reference</th>
                  <th className="px-2.5 py-1.5">Timestamp</th>
                  <th className="px-2.5 py-1.5">Product Name & SKU</th>
                  <th className="px-2.5 py-1.5">Branch Location</th>
                  <th className="px-2.5 py-1.5 text-center">Event Type</th>
                  <th className="px-2.5 py-1.5 text-center">Qty Before</th>
                  <th className="px-2.5 py-1.5 text-center">Qty Change</th>
                  <th className="px-2.5 py-1.5 text-center">Qty After</th>
                  <th className="px-2.5 py-1.5 text-right">Unit Cost</th>
                  <th className="px-2.5 py-1.5 text-right">Movement Value</th>
                </tr>
              </thead>
              <tbody className={`divide-y divide-slate-200 dark:divide-slate-800`}>
                {!windowReady ? (
                  <tr>
                    <td colSpan={10} className="p-8 text-center text-slate-500">
                      {windowNotice}
                    </td>
                  </tr>
                ) : filteredLogs.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="p-8 text-center text-slate-500">
                      No transaction movement logs match criteria.
                    </td>
                  </tr>
                ) : (
                  transactionLogsPagination.pagedItems.map((log) => {
                    const branchName = branches.find((b) => b.id === log.branchId)?.name || log.branchId;
                    const formattedDate = formatDualDate(log.timestampAD.split('T')[0], dateMode);
                    const isPositive = log.quantityChanged > 0;
                    const movementVal = Math.abs(log.quantityChanged) * log.unitCost;

                    return (
                      <tr key={log.id} className="hover:bg-slate-200 dark:hover:bg-slate-800/40">
                        <td className={`p-2.5 font-bold font-mono text-indigo-500 dark:text-indigo-400`}>{log.transactionNumber}</td>
                        <td className="p-2.5 text-slate-500">{formattedDate}</td>
                        <td className="p-2.5">
                          <div className={`font-bold text-slate-900 dark:text-white`}>{log.productName}</div>
                          <div className="text-[10px] text-slate-400 font-mono">SKU: {log.productSku}</div>
                        </td>
                        <td className="p-2.5 text-slate-500">{branchName}</td>
                        <td className="p-2.5 text-center">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                            log.changeType === 'INBOUND_PO'
                              ? `bg-emerald-500/10 border border-emerald-500/20 text-emerald-500 dark:text-emerald-400`
                              : log.changeType === 'SHIPMENT_TRANSFER'
                              ? `bg-amber-500/10 border border-amber-500/20 text-amber-500 dark:text-amber-400`
                              : log.changeType === 'DAMAGE'
                              ? `bg-rose-500/10 border border-rose-500/20 text-rose-500 dark:text-rose-400`
                              : log.changeType === 'DAMAGE_REVERSED'
                              ? `bg-emerald-500/10 border border-emerald-500/20 text-emerald-500 dark:text-emerald-400`
                              : log.changeType === 'CONSUMABLE_ISSUE' || log.changeType === 'CUSTODY_ISSUE'
                              ? `bg-amber-600/10 border border-amber-600/20 text-amber-600 dark:text-amber-400`
                              : log.changeType === 'CUSTODY_RETURN'
                              ? `bg-emerald-500/10 border border-emerald-500/20 text-emerald-500 dark:text-emerald-400`
                              : `bg-sky-500/10 border border-sky-500/20 text-sky-500 dark:text-sky-400`
                          }`}>
                            {log.changeType}
                          </span>
                        </td>
                        <td className="p-2.5 text-center font-mono text-slate-400">{log.quantityBefore}</td>
                        <td className={`p-2.5 text-center font-mono font-bold ${isPositive ? 'text-emerald-500 dark:text-emerald-400' : 'text-rose-500 dark:text-rose-400'}`}>
                          {isPositive ? `+${log.quantityChanged}` : log.quantityChanged}
                        </td>
                        <td className="p-2.5 text-center font-mono font-bold">{log.quantityAfter}</td>
                        <td className="p-2.5 text-right font-mono text-slate-500">{formatNPR(log.unitCost ?? 0)}</td>
                        <td className={`p-2.5 text-right font-mono font-bold ${isPositive ? 'text-emerald-500 dark:text-emerald-400' : 'text-sky-500 dark:text-sky-400'}`}>
                          {formatNPR(movementVal ?? 0)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {/* Grand Total Footer Row */}
              <tfoot className={`sticky bottom-0 z-20 font-bold uppercase text-[10px] tracking-wider border-t bg-slate-100 text-slate-800 border-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:border-slate-800`}>
                <tr>
                  <td colSpan={5} className="p-2.5 text-right font-bold">
                    Total Movement Logs ({filteredLogs.length} Events):
                  </td>
                  <td className="p-2.5 text-center font-mono text-slate-400">-</td>
                        <td className={`p-2.5 text-center font-mono font-bold ${totalLogQtyChanged >= 0 ? 'text-emerald-500 dark:text-emerald-400' : 'text-rose-500 dark:text-rose-400'}`}>
                    {totalLogQtyChanged > 0 ? `+${totalLogQtyChanged}` : totalLogQtyChanged}
                  </td>
                  <td className="p-2.5 text-center font-mono text-slate-400">-</td>
                  <td className="p-2.5 text-center font-mono text-slate-400">-</td>
                  <td className={`p-2.5 text-right font-mono font-extrabold text-indigo-500 dark:text-indigo-400`}>
                    {formatNPR(totalLogVal ?? 0)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <TablePagination
            page={transactionLogsPagination.page}
            pageCount={transactionLogsPagination.pageCount}
            totalItems={transactionLogsPagination.totalItems}
            rangeStart={transactionLogsPagination.rangeStart}
            rangeEnd={transactionLogsPagination.rangeEnd}
            pageSize={transactionLogsPagination.pageSize}
            onPageChange={transactionLogsPagination.setPage}
            onPageSizeChange={transactionLogsPagination.setPageSize}
            className="mt-1"
          />
        </div>
      )}
    </div>
  );
};
