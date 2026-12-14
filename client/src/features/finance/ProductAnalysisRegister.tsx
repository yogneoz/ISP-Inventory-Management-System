/**
 * Product Analysis register — one row per product, both sides of its movement.
 *
 * Sold and returned on the sales side, purchased and returned to the supplier
 * on the purchase side, with the live stock balance and the gross margin at the
 * weighted average purchase cost. This is the screen that answers "which
 * products earn and which only move": a high net value with a 4% margin reads
 * differently from the same value at 35%, and neither figure is visible on the
 * sales register alone.
 *
 * Margin uses the average purchase cost of the period, falling back to the
 * catalogue cost price for a product bought before the range. It is a gross
 * figure: no allocation of overhead, no VAT.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Download, Package, Printer } from 'lucide-react';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import {
  AccountingRegisterShell,
  AnalysisPrintPage,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { money } from '../../components/accounting/statementFormat';
import { api } from '../../services/api';
import type { ProductAnalysisResponse, ProductAnalysisRow } from '../../services/api/analysis';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';
import { exportToCSV } from '../../utils/exportUtils';

type SortKey = 'NET_VALUE' | 'SOLD_QTY' | 'GROSS_MARGIN' | 'MARGIN_PCT' | 'STOCK';

const SORT_LABELS: Record<SortKey, string> = {
  NET_VALUE: 'Net value',
  SOLD_QTY: 'Sold quantity',
  GROSS_MARGIN: 'Gross margin',
  MARGIN_PCT: 'Margin %',
  STOCK: 'Stock on hand',
};

const SORT_VALUE: Record<SortKey, (row: ProductAnalysisRow) => number> = {
  NET_VALUE: (row) => row.netValue,
  SOLD_QTY: (row) => row.soldQty,
  GROSS_MARGIN: (row) => row.grossMargin,
  MARGIN_PCT: (row) => row.marginPct,
  STOCK: (row) => row.stockOnHand,
};

const quantity = (value: number): string =>
  value === 0 ? '0' : value.toLocaleString('en-US', { maximumFractionDigits: 3 });

const rate = (value: number): string =>
  value === 0 ? '—' : value.toLocaleString('en-US', { maximumFractionDigits: 4 });

const percent = (value: number): string =>
  `${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;

/** Margin tone: loss, thin, healthy. */
function marginTone(value: number): string {
  if (value < 0) return 'text-rose-600 dark:text-rose-400';
  if (value < 10) return 'text-amber-600 dark:text-amber-400';
  return 'text-emerald-600 dark:text-emerald-400';
}

export const ProductAnalysisRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
  fiscalYearStartAD,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, products, companyProfile } = useBootstrapData();
  // The tenant's seeded months come from the same hook every accounting
  // register uses, so this screen offers the BS presets too.
  const calendarScope = useAccountingCalendarScope();
  const scope = useAccountingScope(branches, currentUser, {
    defaultFrom: fiscalYearStartAD,
    tab: 'product-analysis',
    ...calendarScope,
  });

  const [productGroup, setProductGroup] = useState('ALL');
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('NET_VALUE');
  const [data, setData] = useState<ProductAnalysisResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  const activationKey = useActivationKey('product-analysis');
  const isVisible = useTabActive('product-analysis') && scope.allowed;

  const productGroups = useMemo(
    () =>
      Array.from(
        new Set(
          products
            .map((product) => product.productGroup)
            .filter((group): group is string => Boolean(group))
        )
      ).sort((a, b) => a.localeCompare(b)),
    [products]
  );

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    // The window the shell holds: a BS preset as its canonical selector, a
    // plain AD range as `from`/`to`. The server names the window it read.
    void api.getProductAnalysis({
        ...scope.rangeQuery,
        productGroup,
      })
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setData(null);
        setError(err?.message || 'Failed to load the product analysis.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.rangeQuery, productGroup, activationKey, reloadKey]);

  const term = search.trim().toLowerCase();
  const rows = useMemo(() => {
    const source = (data?.rows || []).filter(
      (row) =>
        !term ||
        row.name.toLowerCase().includes(term) ||
        (row.code || '').toLowerCase().includes(term) ||
        (row.productGroup || '').toLowerCase().includes(term)
    );
    return source
      .slice()
      .sort((a, b) => SORT_VALUE[sortKey](b) - SORT_VALUE[sortKey](a) || a.name.localeCompare(b.name));
  }, [data, term, sortKey]);

  const totals = useMemo(
    () =>
      rows.reduce(
        (sum, row) => ({
          soldQty: sum.soldQty + row.soldQty,
          soldValue: sum.soldValue + row.soldValue,
          returnValue: sum.returnValue + row.returnValue,
          netQty: sum.netQty + row.netQty,
          netValue: sum.netValue + row.netValue,
          purchasedQty: sum.purchasedQty + row.purchasedQty,
          purchasedValue: sum.purchasedValue + row.purchasedValue,
          stockOnHand: sum.stockOnHand + row.stockOnHand,
          grossMargin: sum.grossMargin + row.grossMargin,
        }),
        {
          soldQty: 0,
          soldValue: 0,
          returnValue: 0,
          netQty: 0,
          netValue: 0,
          purchasedQty: 0,
          purchasedValue: 0,
          stockOnHand: 0,
          grossMargin: 0,
        }
      ),
    [rows]
  );

  const handleExport = () => {
    exportToCSV(
      'Product_Analysis',
      rows.map((row) => ({
        Code: row.code || row.productId,
        Product: row.name,
        ProductGroup: row.productGroup || '',
        Unit: row.unit || '',
        SoldQty: row.soldQty,
        SoldValue: row.soldValue,
        ReturnQty: row.returnQty,
        NetQty: row.netQty,
        NetValue: row.netValue,
        AvgRate: row.avgRate,
        PurchasedQty: row.purchasedQty,
        PurchasedValue: row.purchasedValue,
        AvgCost: row.avgCost,
        StockOnHand: row.stockOnHand,
        GrossMargin: row.grossMargin,
        MarginPct: row.marginPct,
      })),
      [
        { key: 'Code', label: 'Code' },
        { key: 'Product', label: 'Product' },
        { key: 'ProductGroup', label: 'Product group' },
        { key: 'Unit', label: 'UOM' },
        { key: 'SoldQty', label: 'Sold Qty' },
        { key: 'SoldValue', label: 'Sales Value' },
        { key: 'ReturnQty', label: 'Return Qty' },
        { key: 'NetQty', label: 'Net Qty' },
        { key: 'NetValue', label: 'Net Value' },
        { key: 'AvgRate', label: 'Avg. Rate' },
        { key: 'PurchasedQty', label: 'Purchased Qty' },
        { key: 'PurchasedValue', label: 'Purchase Value' },
        { key: 'AvgCost', label: 'Avg. Cost' },
        { key: 'StockOnHand', label: 'Stock on Hand' },
        { key: 'GrossMargin', label: 'Gross Margin' },
        { key: 'MarginPct', label: 'Margin %' },
      ],
      companyProfile
    );
  };

  const headerClass = 'px-2.5 py-1.5 text-right';
  const cellClass = 'px-2.5 py-1.5 text-right font-mono';

  return (
    <>
      <AnalysisPrintPage visible={isVisible} />
    <AccountingRegisterShell
      title="Product Analysis"
      description="Sold, returned, purchased and stocked quantity per product with the average selling rate, weighted average cost and gross margin."
      icon={<Package className="h-5 w-5 text-indigo-500" />}
      registerName="product analysis"
      printable
      scope={scope}
      dateMode={dateMode}
      loading={loading}
      error={error}
      onRefresh={() => setReloadKey((key) => key + 1)}
      onRetry={() => setReloadKey((key) => key + 1)}
      headerActions={
        <>
          <button
            type="button"
            onClick={handleExport}
            className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Printer className="h-3.5 w-3.5 text-slate-400" />
            <span>Print</span>
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="print:hidden flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-2 md:flex-row md:items-end dark:border-slate-800 dark:bg-slate-900/40">
          <label className="block w-full text-xs font-semibold text-slate-500 md:w-52 dark:text-slate-400">
            Product group
            <select
              aria-label="Product group filter"
              value={productGroup}
              onChange={(event) => setProductGroup(event.target.value)}
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
            >
              <option value="ALL">All product groups</option>
              {productGroups.map((group) => (
                <option key={group} value={group}>
                  {group}
                </option>
              ))}
            </select>
          </label>
          <label className="block w-full text-xs font-semibold text-slate-500 md:w-52 dark:text-slate-400">
            Sort by
            <select
              aria-label="Sort products"
              value={sortKey}
              onChange={(event) => setSortKey(event.target.value as SortKey)}
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
            >
              {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
                <option key={key} value={key}>
                  {SORT_LABELS[key]}
                </option>
              ))}
            </select>
          </label>
          <label className="block w-full text-xs font-semibold text-slate-500 md:ml-auto md:w-56 dark:text-slate-400">
            Search
            <input
              type="search"
              aria-label="Search products"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Code, name or group…"
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
            />
          </label>
        </div>

        {!loading && rows.length === 0 ? (
          <RegisterEmpty
            message={`No product movement in this period${productGroup === 'ALL' ? '' : ` for ${productGroup}`}.`}
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
            <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
              <table className="print-table w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300">
                  <tr>
                    <th className="px-2.5 py-1.5">Code</th>
                    <th className="px-2.5 py-1.5">Product</th>
                    <th className="px-2.5 py-1.5">Group</th>
                    <th className="px-2.5 py-1.5">UOM</th>
                    <th className={headerClass}>Sold Qty</th>
                    <th className={headerClass}>Sales Value</th>
                    <th className={headerClass}>Ret. Qty</th>
                    <th className={headerClass}>Net Qty</th>
                    <th className={headerClass}>Net Value</th>
                    <th className={headerClass}>Avg. Rate</th>
                    <th className={headerClass}>Purch. Qty</th>
                    <th className={headerClass}>Purch. Value</th>
                    <th className={headerClass}>Avg. Cost</th>
                    <th className={headerClass}>Stock</th>
                    <th className={headerClass}>Margin</th>
                    <th className={headerClass}>Margin %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium dark:divide-slate-800/60">
                  {rows.map((row) => (
                    <tr
                      key={row.productId}
                      className="text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/40"
                    >
                      <td className="px-2.5 py-1.5 font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                        {row.code || '—'}
                      </td>
                      <td className="px-2.5 py-1.5">{row.name}</td>
                      <td className="px-2.5 py-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {row.productGroup || '—'}
                      </td>
                      <td className="px-2.5 py-1.5 text-[10px] uppercase text-slate-400">
                        {row.unit || '—'}
                      </td>
                      <td className={cellClass}>{quantity(row.soldQty)}</td>
                      <td className={cellClass}>{money(row.soldValue)}</td>
                      <td className={cellClass}>{quantity(row.returnQty)}</td>
                      <td className={cellClass}>{quantity(row.netQty)}</td>
                      <td className={`${cellClass} font-bold`}>{money(row.netValue)}</td>
                      <td className={cellClass}>{rate(row.avgRate)}</td>
                      <td className={cellClass}>{quantity(row.purchasedQty)}</td>
                      <td className={cellClass}>{money(row.purchasedValue)}</td>
                      <td className={cellClass}>{rate(row.avgCost)}</td>
                      <td className={cellClass}>{quantity(row.stockOnHand)}</td>
                      <td className={`${cellClass} ${marginTone(row.marginPct)}`}>{money(row.grossMargin)}</td>
                      <td className={`${cellClass} ${marginTone(row.marginPct)}`}>{percent(row.marginPct)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-slate-200 bg-slate-100 text-xs font-bold text-slate-800 dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-200">
                  <tr>
                    <td colSpan={4} className="px-2.5 py-1.5 text-right uppercase tracking-wider">
                      Grand total ({rows.length} products)
                    </td>
                    <td className={cellClass}>{quantity(totals.soldQty)}</td>
                    <td className={cellClass}>{money(totals.soldValue)}</td>
                    <td className={cellClass}>—</td>
                    <td className={cellClass}>{quantity(totals.netQty)}</td>
                    <td className={cellClass}>{money(totals.netValue)}</td>
                    <td className={cellClass}>—</td>
                    <td className={cellClass}>{quantity(totals.purchasedQty)}</td>
                    <td className={cellClass}>{money(totals.purchasedValue)}</td>
                    <td className={cellClass}>—</td>
                    <td className={cellClass}>{quantity(totals.stockOnHand)}</td>
                    <td className={`${cellClass} text-emerald-700 dark:text-emerald-400`}>
                      {money(totals.grossMargin)}
                    </td>
                    <td className={cellClass}>
                      {percent(totals.netValue === 0 ? 0 : (totals.grossMargin / totals.netValue) * 100)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </div>
    </AccountingRegisterShell>
    </>
  );
};
