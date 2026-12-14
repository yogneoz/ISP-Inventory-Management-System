/**
 * Sales Analysis / Purchase Analysis register — one screen, two ledgers.
 *
 * The pivot is chosen on screen and computed by the server (group by product
 * group, product, customer, agent, area, branch or supplier), with the product
 * detail nested under each group so a group total always equals the sum of the
 * products the operator expands. "Include product detail" is a presentation
 * switch, not a second report: the server sends the same (group, product) rows
 * either way.
 *
 * Values are pre-tax line values, so a 13% line and an exempt line contribute
 * the same way and the average rate means "what one unit earned", not "what one
 * unit cost the customer with VAT".
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Printer,
  ShoppingCart,
  TrendingUp,
} from 'lucide-react';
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
import type {
  AnalysisGroupBy,
  AnalysisRow,
  AnalysisSide,
  InvoiceAnalysisResponse,
} from '../../services/api/analysis';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';
import type { NavTab } from '../../components/layout/Sidebar';
import { exportToCSV } from '../../utils/exportUtils';

export interface InvoiceAnalysisProps extends AccountingScreenProps {
  side: AnalysisSide;
}

const GROUP_LABELS: Record<AnalysisGroupBy, string> = {
  PRODUCT_GROUP: 'Product group',
  PRODUCT: 'Product',
  CUSTOMER: 'Customer',
  AGENT: 'Sales agent',
  AREA: 'Area',
  BRANCH: 'Branch',
  SUPPLIER: 'Supplier',
  NONE: 'Grand total only',
};

const GROUP_OPTIONS: Record<AnalysisSide, AnalysisGroupBy[]> = {
  SALES: ['PRODUCT_GROUP', 'PRODUCT', 'CUSTOMER', 'AGENT', 'AREA', 'BRANCH', 'NONE'],
  PURCHASE: ['PRODUCT_GROUP', 'PRODUCT', 'SUPPLIER', 'BRANCH', 'NONE'],
};

const COPY: Record<
  AnalysisSide,
  {
    title: string;
    description: string;
    registerName: string;
    tab: NavTab;
    sideLabel: string;
    icon: React.ReactNode;
  }
> = {
  SALES: {
    title: 'Sales Analysis',
    description:
      'Sold quantity and value, returns, net quantity, average rate and net value — pivoted by product group, product, customer, agent, area or branch.',
    registerName: 'sales analysis',
    tab: 'sales-analysis',
    sideLabel: 'Sales',
    icon: <TrendingUp className="h-5 w-5 text-indigo-500" />,
  },
  PURCHASE: {
    title: 'Purchase Analysis',
    description:
      'Purchased quantity and value, debit notes, net quantity, average rate and net value — pivoted by product group, product, supplier or branch.',
    registerName: 'purchase analysis',
    tab: 'purchase-analysis',
    sideLabel: 'Purchase',
    icon: <ShoppingCart className="h-5 w-5 text-indigo-500" />,
  },
};

/** Quantity keeps up to three decimals (cable is sold in metres). */
const quantity = (value: number): string =>
  value === 0 ? '0' : value.toLocaleString('en-US', { maximumFractionDigits: 3 });

const rate = (value: number): string =>
  value === 0 ? '—' : value.toLocaleString('en-US', { maximumFractionDigits: 4 });

/** Matches a group on its own code/name or on any product it contains. */
function matchesSearch(row: AnalysisRow, term: string): boolean {
  if (!term) return true;
  const haystack = [row.code, row.name, ...(row.children || []).flatMap((child) => [child.code, child.name])];
  return haystack.some((value) => (value || '').toLowerCase().includes(term));
}

export const InvoiceAnalysisRegister: React.FC<InvoiceAnalysisProps> = ({
  side,
  dateMode,
  currentUser,
  fiscalYearStartAD,
}) => {
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { branches, products, companyProfile } = useBootstrapData();
  const copy = COPY[side];
  // The tab that rendered this screen owns the address bar, and the tenant's
  // seeded months are what the period presets offer. The invoice read below
  // takes the applied window (`rangeQuery`), so a BS quarter reaches the server
  // as its own selector and resolves there to the days the screen shows.
  const calendarScope = useAccountingCalendarScope();
  const scope = useAccountingScope(branches, currentUser, {
    defaultFrom: fiscalYearStartAD,
    tab: copy.tab,
    ...calendarScope,
  });

  const [groupBy, setGroupBy] = useState<AnalysisGroupBy>('PRODUCT_GROUP');
  const [includeProducts, setIncludeProducts] = useState(true);
  const [productGroup, setProductGroup] = useState('ALL');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<InvoiceAnalysisResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [compare, setCompare] = useState(false);
  const [compareFrom, setCompareFrom] = useState('');
  const [compareTo, setCompareTo] = useState('');
  const [compareDraftFrom, setCompareDraftFrom] = useState('');
  const [compareDraftTo, setCompareDraftTo] = useState('');
  const [compareError, setCompareError] = useState('');

  // Two tabs share this screen, so the activation counter is keyed on the tab
  // that rendered it — the same shape ProductManagement uses for its two tabs.
  const mode: NavTab = copy.tab;
  const activationKey = useActivationKey(mode);
  const isVisible = useTabActive(mode) && scope.allowed;

  // Product-group names come from the catalogue the session already holds, so
  // the filter never needs a second request just to list its options.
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

  // The comparison window is the same number of days immediately before the
  // selected range, so a month compares with the month before it without a
  // second date field to keep in step.
  const comparisonRange = useMemo(() => {
    if (!scope.fromDate) return null;
    const start = new Date(`${scope.fromDate}T00:00:00Z`);
    const end = new Date(`${scope.asOfDate}T00:00:00Z`);
    const days = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
    if (days <= 0) return null;
    const prevEnd = new Date(start.getTime() - 86400000);
    const prevStart = new Date(prevEnd.getTime() - (days - 1) * 86400000);
    const iso = (value: Date) => value.toISOString().slice(0, 10);
    return { from: iso(prevStart), to: iso(prevEnd) };
  }, [scope.fromDate, scope.asOfDate]);

  // Manual dates win once both are applied; until then the comparison keeps
  // following the selected period's immediately preceding window.
  const comparisonQuery = compare
    ? compareFrom && compareTo
      ? { compareFrom, compareTo }
      : comparisonRange
        ? { compareFrom: comparisonRange.from, compareTo: comparisonRange.to }
        : {}
    : {};

  const toggleCompare = (next: boolean) => {
    setCompare(next);
    setCompareError('');
    if (next && !compareDraftFrom && !compareDraftTo && comparisonRange) {
      setCompareDraftFrom(comparisonRange.from);
      setCompareDraftTo(comparisonRange.to);
      setCompareFrom(comparisonRange.from);
      setCompareTo(comparisonRange.to);
    }
  };

  const applyComparisonDates = () => {
    const from = compareDraftFrom.trim();
    const to = compareDraftTo.trim();
    if (!from || !to) {
      setCompareError('Enter both a comparison start and end date.');
      return;
    }
    if (from > to) {
      setCompareError('The comparison start date must be on or before the end date.');
      return;
    }
    setCompareError('');
    setCompareFrom(from);
    setCompareTo(to);
  };

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    // The applied window travels whole: a BS month, quarter or fiscal year as
    // its canonical selector, a plain AD range as `from`/`to`. The comparison
    // stays the AD range the operator picked, and because a preset also writes
    // its AD bounds into the range, "previous period" keeps following the
    // window on screen.
    const request =
      side === 'SALES'
        ? api.getSalesAnalysis({
            ...scope.rangeQuery,
            groupBy,
            productGroup,
            includeProducts,
            ...comparisonQuery,
          })
        : api.getPurchaseAnalysis({
            ...scope.rangeQuery,
            groupBy,
            productGroup,
            includeProducts,
            ...comparisonQuery,
          });
    void request
      .then((next) => {
        if (!live) return;
        setData(next);
        setExpanded([]);
      })
      .catch((err: any) => {
        if (!live) return;
        setData(null);
        setError(err?.message || `Failed to load the ${copy.registerName}.`);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isVisible,
    side,
    scope.rangeQuery,
    groupBy,
    productGroup,
    includeProducts,
    compare,
    compareFrom,
    compareTo,
    comparisonRange,
    activationKey,
    reloadKey,
  ]);

  const term = search.trim().toLowerCase();
  const rows = useMemo(() => {
    const source = data?.rows || [];
    if (!term) return source;
    return source
      .filter((row) => matchesSearch(row, term))
      .map((row) => ({
        ...row,
        children: row.children?.filter((child) => matchesSearch(child, term)),
      }));
  }, [data, term]);

  // The footer follows what is on screen: filtering to one customer must not
  // leave a company-wide total under it.
  const totals = useMemo(
    () =>
      rows.reduce(
        (sum, row) => ({
          qty: sum.qty + row.qty,
          value: sum.value + row.value,
          returnQty: sum.returnQty + row.returnQty,
          returnValue: sum.returnValue + row.returnValue,
          netQty: sum.netQty + row.netQty,
          netValue: sum.netValue + row.netValue,
        }),
        { qty: 0, value: 0, returnQty: 0, returnValue: 0, netQty: 0, netValue: 0 }
      ),
    [rows]
  );

  const toggleRow = (key: string) =>
    setExpanded((current) =>
      current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key]
    );

  const handleExport = () => {
    const exportRows: Array<Record<string, string | number>> = [];
    for (const row of rows) {
      exportRows.push({
        Level: GROUP_LABELS[groupBy],
        Code: row.code || '',
        Name: row.name,
        Unit: '',
        Quantity: row.qty,
        Value: row.value,
        ReturnQty: row.returnQty,
        ReturnValue: row.returnValue,
        NetQty: row.netQty,
        AvgRate: row.avgRate,
        NetValue: row.netValue,
      });
      for (const child of row.children || []) {
        exportRows.push({
          Level: 'Product',
          Code: child.code || '',
          Name: child.name,
          Unit: child.unit || '',
          Quantity: child.qty,
          Value: child.value,
          ReturnQty: child.returnQty,
          ReturnValue: child.returnValue,
          NetQty: child.netQty,
          AvgRate: child.avgRate,
          NetValue: child.netValue,
        });
      }
    }
    exportToCSV(
      `${side === 'SALES' ? 'Sales' : 'Purchase'}_Analysis_${groupBy}`,
      exportRows,
      [
        { key: 'Level', label: 'Grouped by' },
        { key: 'Code', label: 'Code' },
        { key: 'Name', label: 'Name' },
        { key: 'Unit', label: 'UOM' },
        { key: 'Quantity', label: `${copy.sideLabel} Qty` },
        { key: 'Value', label: `${copy.sideLabel} Value` },
        { key: 'ReturnQty', label: 'Return Qty' },
        { key: 'ReturnValue', label: 'Return Value' },
        { key: 'NetQty', label: 'Net Qty' },
        { key: 'AvgRate', label: 'Avg. Rate' },
        { key: 'NetValue', label: 'Net Value' },
      ],
      companyProfile
    );
  };

  const groupColumnLabel = GROUP_LABELS[groupBy];
  const showProductColumn = groupBy !== 'PRODUCT' && includeProducts;

  return (
    <>
      <AnalysisPrintPage visible={isVisible} />
    <AccountingRegisterShell
      title={copy.title}
      description={copy.description}
      icon={copy.icon}
      registerName={copy.registerName}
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
        {/* Pivot controls — the report shape, beside the period the shell owns. */}
        <div className="print:hidden flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-2 md:flex-row md:items-end dark:border-slate-800 dark:bg-slate-900/40">
          <label className="block w-full text-xs font-semibold text-slate-500 md:w-52 dark:text-slate-400">
            Group by
            <select
              aria-label="Analysis grouping"
              value={groupBy}
              onChange={(event) => setGroupBy(event.target.value as AnalysisGroupBy)}
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
            >
              {GROUP_OPTIONS[side].map((option) => (
                <option key={option} value={option}>
                  {GROUP_LABELS[option]}
                </option>
              ))}
            </select>
          </label>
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
          <label className="flex h-8 items-center gap-2 text-xs font-semibold text-slate-600 md:ml-1 dark:text-slate-300">
            <input
              type="checkbox"
              checked={includeProducts}
              onChange={(event) => setIncludeProducts(event.target.checked)}
              disabled={groupBy === 'PRODUCT'}
              className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 disabled:opacity-40"
            />
            Include product detail
          </label>
          <label className="flex h-8 items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              checked={compare}
              onChange={(event) => toggleCompare(event.target.checked)}
              disabled={!comparisonRange && !compareDraftFrom}
              className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 disabled:opacity-40"
            />
            Compare previous period
          </label>
          <label className="block w-full text-xs font-semibold text-slate-500 md:ml-auto md:w-56 dark:text-slate-400">
            Search
            <input
              type="search"
              aria-label="Search the analysis rows"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Code or name…"
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
            />
          </label>
        </div>

        {compare && (
          <div className="print:hidden flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-900/40">
            <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400">
              Compare from
              <input
                type="date"
                aria-label="Comparison from date"
                value={compareDraftFrom}
                onChange={(event) => setCompareDraftFrom(event.target.value)}
                className="mt-1 block h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
              />
            </label>
            <label className="block text-xs font-semibold text-slate-500 dark:text-slate-400">
              Compare to
              <input
                type="date"
                aria-label="Comparison to date"
                value={compareDraftTo}
                onChange={(event) => setCompareDraftTo(event.target.value)}
                className="mt-1 block h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
              />
            </label>
            <button
              type="button"
              onClick={applyComparisonDates}
              className="h-8 rounded-lg bg-indigo-600 px-3 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={() => {
                setCompareDraftFrom('');
                setCompareDraftTo('');
                setCompareFrom('');
                setCompareTo('');
                setCompareError('');
              }}
              className="h-8 rounded-lg border border-slate-300 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Use previous period
            </button>
            {compareError && (
              <p className="w-full text-xs font-semibold text-rose-600 dark:text-rose-400">{compareError}</p>
            )}
          </div>
        )}

        {data?.comparison ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-300">
            <span>
              Previous period{' '}
              <span className="font-mono text-slate-800 dark:text-slate-100">
                {data.comparison.from} → {data.comparison.to}
              </span>
            </span>
            <span>
              Previous net value{' '}
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {money(data.comparison.totals.netValue)}
              </span>
            </span>
            <span>
              This period{' '}
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {money(totals.netValue)}
              </span>
            </span>
            {(() => {
              const previous = data.comparison.totals.netValue;
              const delta = totals.netValue - previous;
              const pct = previous === 0 ? null : (delta / previous) * 100;
              return (
                <span
                  className={
                    delta >= 0
                      ? 'font-semibold text-emerald-600 dark:text-emerald-400'
                      : 'font-semibold text-rose-600 dark:text-rose-400'
                  }
                >
                  Change {money(delta)}
                  {pct === null ? '' : ` (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`}
                </span>
              );
            })()}
          </div>
        ) : null}

        {!loading && rows.length === 0 ? (
          <RegisterEmpty
            message={`No ${copy.sideLabel.toLowerCase()} documents in this period${productGroup === 'ALL' ? '' : ` for ${productGroup}`}.`}
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
            <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
              <table className="print-table w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300">
                  <tr>
                    <th className="px-2.5 py-1.5">{groupColumnLabel}</th>
                    <th className="px-2.5 py-1.5">Name</th>
                    <th className="px-2.5 py-1.5">UOM</th>
                    <th className="px-2.5 py-1.5 text-right">{copy.sideLabel} Qty</th>
                    <th className="px-2.5 py-1.5 text-right">{copy.sideLabel} Value</th>
                    <th className="px-2.5 py-1.5 text-right">Return Qty</th>
                    <th className="px-2.5 py-1.5 text-right">Return Value</th>
                    <th className="px-2.5 py-1.5 text-right">Net Qty</th>
                    <th className="px-2.5 py-1.5 text-right">Avg. Rate</th>
                    <th className="px-2.5 py-1.5 text-right">Net Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium dark:divide-slate-800/60">
                  {rows.map((row) => {
                    const open = expanded.includes(row.key);
                    const hasChildren = Boolean(row.children && row.children.length > 0);
                    return (
                      <React.Fragment key={row.key}>
                        <tr className="bg-slate-50/70 font-bold text-slate-900 hover:bg-slate-100 dark:bg-slate-900/60 dark:text-slate-100 dark:hover:bg-slate-800/60">
                          <td className="px-2.5 py-1.5 font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                            <span className="inline-flex items-center gap-1">
                              {hasChildren ? (
                                <button
                                  type="button"
                                  onClick={() => toggleRow(row.key)}
                                  aria-expanded={open}
                                  aria-label={`${open ? 'Collapse' : 'Expand'} ${row.name}`}
                                  className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                                >
                                  {open ? (
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5" />
                                  )}
                                </button>
                              ) : (
                                <span className="inline-block h-3.5 w-3.5" />
                              )}
                              {row.code || '—'}
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5">{row.name}</td>
                          <td className="px-2.5 py-1.5 text-slate-400">—</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{quantity(row.qty)}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{money(row.value)}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{quantity(row.returnQty)}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{money(row.returnValue)}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{quantity(row.netQty)}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{rate(row.avgRate)}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono">{money(row.netValue)}</td>
                        </tr>
                        {open &&
                          (row.children || []).map((child) => (
                            <tr
                              key={child.key}
                              className="text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/40"
                            >
                              <td className="py-1.5 pl-8 pr-2.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                {child.code || '—'}
                              </td>
                              <td className="px-2.5 py-1.5">{child.name}</td>
                              <td className="px-2.5 py-1.5 uppercase text-[10px] text-slate-400">
                                {child.unit || '—'}
                              </td>
                              <td className="px-2.5 py-1.5 text-right font-mono">{quantity(child.qty)}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono">{money(child.value)}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono">
                                {quantity(child.returnQty)}
                              </td>
                              <td className="px-2.5 py-1.5 text-right font-mono">
                                {money(child.returnValue)}
                              </td>
                              <td className="px-2.5 py-1.5 text-right font-mono">{quantity(child.netQty)}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono">{rate(child.avgRate)}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono">{money(child.netValue)}</td>
                            </tr>
                          ))}
                      </React.Fragment>
                    );
                  })}
                </tbody>
                <tfoot className="border-t border-slate-200 bg-slate-100 text-xs font-bold text-slate-800 dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-200">
                  <tr>
                    <td colSpan={showProductColumn ? 3 : 3} className="px-2.5 py-1.5 text-right uppercase tracking-wider">
                      Grand total
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{quantity(totals.qty)}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{money(totals.value)}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{quantity(totals.returnQty)}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{money(totals.returnValue)}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{quantity(totals.netQty)}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono">
                      {rate(totals.netQty === 0 ? 0 : totals.netValue / totals.netQty)}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono text-emerald-700 dark:text-emerald-400">
                      {money(totals.netValue)}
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
