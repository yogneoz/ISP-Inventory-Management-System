import React, { useRef, useState } from 'react';
import { PurchaseInvoice } from '../../types';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';
import { getDefaultTaxRate } from '../../utils/taxConfig';
import { getVatRegister } from '../../services/api/accounting';
import { DocumentLetterhead } from '../../components/common/DocumentLetterhead';
import { FilterCard } from '../../components/common/FilterCard';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { PageHeader } from '../../components/common/PageHeader';
import { KeysetLoadMore } from '../../components/common/KeysetLoadMore';
import { RegisterLoadError } from '../../components/common/RegisterLoadError';
import { useKeysetPager } from '../../hooks/useKeysetPager';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { periodSelectionParams } from '../../utils/periodSelection';
import {
  Receipt,
  FileSpreadsheet,
  Download,
  Printer,
  DollarSign,
  Percent,
} from 'lucide-react';
import { KpiStrip } from '../../components/common/KpiStrip';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useDeferredKey } from '../../components/common/KeepMounted';

interface VatRegisterProps {
  selectedBranchId: string;
  dateMode: 'BS' | 'AD';
  /** SSE refresh token for purchase invoices (the register is keep-mounted). */
  sseRefreshKey?: number;
}

interface VatSums {
  taxable: number;
  vat: number;
  grand: number;
  unpaid: number;
}

interface VatPageMeta {
  sums: VatSums;
  totalItems: number;
}

const EMPTY_SUMS: VatSums = { taxable: 0, vat: 0, grand: 0, unpaid: 0 };

type VatTypeFilter = 'ALL' | 'TAXABLE' | '0%';

export const VatRegister: React.FC<VatRegisterProps> = ({
  selectedBranchId,
  dateMode,
  sseRefreshKey: rawSseRefreshKey = 0,
}) => {
  // Hidden-tab guard: SSE counters stay held while another tab is open.
  const sseRefreshKey = useDeferredKey('vat-register', rawSseRefreshKey);
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { companyProfile, suppliers } = useBootstrapData();
  // The supplier PAN is the master record's, never the vendor's bill number and
  // never a literal: an invoice without a supplier row exports an empty PAN,
  // which the return screen counts, instead of a number that belongs to nobody.
  const supplierPanOf = (invoice: PurchaseInvoice): string => {
    if (invoice.supplierPan) return invoice.supplierPan.trim();
    const rows = suppliers || [];
    const match =
      (invoice.supplierId ? rows.find((row) => row.id === invoice.supplierId) : undefined) ||
      rows.find((row) => row.name === invoice.supplierName);
    return (match?.panVatNumber || '').trim();
  };
  const [searchQuery, setSearchQuery] = useState('');
  // The header bar owns the fiscal year; the register follows its window and
  // offers that year's BS month/quarter presets. A preset is a shortcut over
  // the range, never a second fiscal-year control.
  const period = useRegisterPeriodFilter();
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  // 'TAXABLE' is the rate-agnostic token for "has input VAT"; its label always
  // renders the company-configured rate instead of a hard-coded 13%.
  const [vatTypeFilter, setVatTypeFilter] = useState<VatTypeFilter>('ALL');

  const vatType = vatTypeFilter === 'TAXABLE' ? 'TAXABLE' : vatTypeFilter === '0%' ? 'ZERO' : undefined;

  /**
   * The ONE period the register reads: a BS month, quarter or fiscal year as its
   * canonical selector, a typed range as `from`/`to`. The server resolves it
   * through the shared rule before its SQL runs, so the list, the totals and the
   * export cannot read different days.
   */
  const windowParams = period.selection
    ? periodSelectionParams(period.selection)
    : { from: period.from || undefined, to: period.to || undefined };
  const hasPeriod = Boolean(period.selection || (period.from && period.to));

  // The SAME rows and totals rule as Purchase Bills: a window's totals are the
  // endpoint's aggregate over that window, not a bootstrap slice that could
  // silently truncate.
  const vatPager = useKeysetPager<PurchaseInvoice, VatPageMeta>({
    fetchPage: async (cursor) => {
      const page = await getVatRegister({
        ...windowParams,
        branchId: selectedBranchId !== 'ALL' ? selectedBranchId : undefined,
        query: searchQuery.trim() || undefined,
        vatType,
        cursor,
        limit: 25,
      });
      return {
        items: page.items || page.data || [],
        nextCursor: page.nextCursor ?? null,
        hasMore: Boolean(page.hasMore),
        meta: {
          sums: page.sums || EMPTY_SUMS,
          totalItems: Number(page.totalItems ?? 0),
        },
      };
    },
    resetKey: [
      selectedBranchId,
      searchQuery,
      vatTypeFilter,
      period.selection ? JSON.stringify(period.selection) : '',
      period.from,
      period.to,
    ].join('|'),
    refreshKey: sseRefreshKey,
    // Nothing is read until the register has a period: wait for the header
    // year (its window is answered in the same render), and a request with no
    // period is the coded 400 the server would answer anyway.
    enabled: !period.scopePending && hasPeriod,
  });

  const rows = vatPager.rows;
  const sums = vatPager.meta?.sums || EMPTY_SUMS;
  const totalItems = vatPager.meta?.totalItems ?? rows.length;
  const missingSupplierPan =
    rows.filter((inv) => (inv.vatAmount ?? 0) > 0 && !supplierPanOf(inv)).length;

  const exportRows = async (searchTerm: string): Promise<PurchaseInvoice[]> => {
    // The CSV walk reads the SAME window and filters as the list above.
    const page = await getVatRegister({
      ...windowParams,
      branchId: selectedBranchId !== 'ALL' ? selectedBranchId : undefined,
      query: searchTerm.trim() || undefined,
      vatType,
      all: true,
    });
    return page.items || page.data || (Array.isArray(page) ? page : []);
  };

  const handleExportCSV = async () => {
    const exported = await exportRows(searchDraftRef.current ?? searchQuery);
    const data = exported.map((inv) => ({
      InvoiceNumber: inv.invoiceNumber,
      DateAD: inv.invoiceDateAD,
      DateBS: inv.invoiceDateBS,
      SupplierName: inv.supplierName,
      SupplierPAN: supplierPanOf(inv),
      TaxableSubtotal: inv.taxableAmount ?? 0,
      VAT13Percent: inv.vatAmount ?? 0,
      GrandTotal: inv.grandTotal ?? 0,
      PaymentStatus: inv.paymentStatus,
    }));

    exportToCSV('IRD_Nepal_VAT_Register', data, [
      { key: 'InvoiceNumber', label: 'Tax Invoice #' },
      { key: 'DateAD', label: 'Date (AD)' },
      { key: 'DateBS', label: 'Date (BS)' },
      { key: 'SupplierName', label: 'Supplier Name' },
      { key: 'SupplierPAN', label: 'PAN / VAT #' },
      { key: 'TaxableSubtotal', label: 'Taxable Subtotal' },
      { key: 'VAT13Percent', label: `VAT ${getDefaultTaxRate()}%` },
      { key: 'GrandTotal', label: 'Grand Total' },
      { key: 'PaymentStatus', label: 'Status' },
    ], companyProfile);
  };

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="printable-document space-y-6">
      {/* Company letterhead — print/export only (hidden on screen) */}
      <DocumentLetterhead
        companyProfile={companyProfile}
        title="Purchase VAT Register (Input Tax)"
        subtitle={`IRD Nepal Tax compliant Purchase VAT Ledger, ${getDefaultTaxRate()}% input tax deduction register, and supplier PAN records. Output tax is in the Sales Invoices register; the monthly VAT Return reconciles both sides.${
          missingSupplierPan > 0 ? ` ${missingSupplierPan} document(s) on this page have no supplier PAN on file.` : ''
        }`}
      />

      {/* Header — shared PageHeader (single h2 per screen rule). The screen
          description lives only here; the print letterhead keeps its own
          print-only subtitle. */}
      <PageHeader
        className="print:hidden"
        title="Purchase VAT Register (Input Tax)"
        description={`IRD Nepal Tax compliant input-VAT ledger from purchase bills, ${getDefaultTaxRate()}% input tax deduction, and supplier PAN records. Output VAT lives in the Sales Invoices register; the monthly VAT Return reconciles both sides.`}
        icon={<Receipt className="h-5 w-5 text-indigo-500" />}
        actionsClassName="items-center"
        actions={
          <>
            <button
              type="button"
              onClick={handleExportCSV}
              className="flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer border-slate-300 bg-white text-slate-700 hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5 text-slate-400" />
              <span>Export IRD CSV</span>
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

      {/* Filter and Search Bar — shared FilterCard for register consistency. */}
      <FilterCard
        summary={
          <KpiStrip
            items={[
              {
                label: 'TOTAL TAXABLE PURCHASE',
                icon: <DollarSign className="h-3.5 w-3.5" />,
                tone: 'text-emerald-500 dark:text-emerald-400',
                value: formatNPR(sums.taxable),
                hint: `Subtotal before ${getDefaultTaxRate()}% VAT calculation`,
              },
              {
                label: `${getDefaultTaxRate()}% INPUT VAT CREDIT`,
                icon: <Percent className="h-3.5 w-3.5" />,
                tone: 'text-indigo-500 dark:text-indigo-400',
                value: formatNPR(sums.vat),
                hint: 'Claimable Input Tax Credit from Purchase Invoices',
              },
              {
                label: 'GROSS INVOICE VALUE',
                icon: <FileSpreadsheet className="h-3.5 w-3.5" />,
                tone: 'text-amber-500 dark:text-amber-400',
                value: formatNPR(sums.grand),
                hint: `Total Purchase Cost including VAT (${totalItems} Invoices)`,
              },
            ]}
          />
        }
        searchPlaceholder="Search Tax Invoice #, Supplier, PAN..."
        searchValue={searchQuery}
        onSearchApply={setSearchQuery}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        hasActiveFilters={
          Boolean(searchQuery) ||
          vatTypeFilter !== 'ALL' ||
          !period.isDefault
        }
        onClearAll={() => {
          setSearchQuery('');
          setVatTypeFilter('ALL');
          period.clearToFiscalYear();
        }}
        filterChildren={
          <>
            <div className="min-w-fit">
              <PeriodRangeField
                mode={dateMode}
                label="Invoice date"
                startAriaLabel="VAT register invoice date from"
                endAriaLabel="VAT register invoice date to"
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
          </>
        }
        rightChildren={
          <div className="flex items-center gap-2">
            <button
              onClick={() => setVatTypeFilter('ALL')}
              className={`inline-flex h-8 items-center px-3 rounded-lg text-xs font-semibold transition-all cursor-pointer ${vatTypeFilter === 'ALL' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'}`}
            >
              All Rates
            </button>
            <button
              onClick={() => setVatTypeFilter('TAXABLE')}
              className={`inline-flex h-8 items-center px-3 rounded-lg text-xs font-semibold transition-all cursor-pointer ${vatTypeFilter === 'TAXABLE' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'}`}
            >
              {getDefaultTaxRate()}% Taxable
            </button>
            <button
              onClick={() => setVatTypeFilter('0%')}
              className={`inline-flex h-8 items-center px-3 rounded-lg text-xs font-semibold transition-all cursor-pointer ${vatTypeFilter === '0%' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'}`}
            >
              0% Exempt
            </button>
          </div>
        }
      />

      {vatPager.error && (
        <RegisterLoadError
          subject="this page of purchase tax invoices"
          message={vatPager.error}
          hasCachedRows={rows.length > 0}
          loading={vatPager.loading}
          onRetry={vatPager.reload}
        />
      )}

      {/* Tax Invoice Table */}
      <div
        className={`rounded-2xl border overflow-hidden bg-white border-slate-200 dark:bg-slate-900/40 dark:border-slate-800`}
      >
        <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead
              className={`border-b font-bold uppercase tracking-wider text-[10px] bg-slate-100 border-slate-200 text-slate-700 dark:bg-slate-800/90 dark:border-slate-700 dark:text-slate-300`}
            >
              <tr>
                <th className="px-2.5 py-1.5">Tax Invoice #</th>
                <th className="px-2.5 py-1.5">Invoice Date</th>
                <th className="px-2.5 py-1.5">Supplier Name</th>
                <th className="px-2.5 py-1.5">PAN / VAT No</th>
                <th className="px-2.5 py-1.5 text-right">Taxable Subtotal</th>
                <th className="px-2.5 py-1.5 text-right">{getDefaultTaxRate()}% Input VAT</th>
                <th className="px-2.5 py-1.5 text-right">Grand Total (NPR)</th>
                <th className="px-2.5 py-1.5 text-center">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-medium">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                    {vatPager.loading
                      ? 'Loading purchase tax invoices…'
                      : 'No purchase tax invoices matching your filter criteria.'}
                  </td>
                </tr>
              ) : (
                rows.map((inv) => {
                  const taxable = inv.taxableAmount ?? 0;
                  const vat = inv.vatAmount ?? 0;
                  const grand = inv.grandTotal ?? 0;
                  return (
                    <tr
                      key={inv.id}
                      className={`hover:bg-slate-200 dark:hover:bg-slate-800/40 transition-colors text-slate-800 dark:text-slate-300`}
                    >
                      <td className={`px-2.5 py-1.5 font-mono font-bold text-indigo-600 dark:text-indigo-400`}>
                        {inv.invoiceNumber}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px]">
                        {formatDualDate(inv.invoiceDateAD, dateMode)}
                      </td>
                      <td className="px-2.5 py-1.5 font-bold">{inv.supplierName}</td>
                      <td className="px-2.5 py-1.5 font-mono text-slate-400">
                        {supplierPanOf(inv) || '—'}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono">
                        {formatNPR(taxable)}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono font-bold text-indigo-500">
                        {formatNPR(vat)}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono font-bold">
                        {formatNPR(grand)}
                      </td>
                      <td className="px-2.5 py-1.5 text-center">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            inv.paymentStatus === 'PAID'
                              ? 'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800'
                              : 'bg-amber-100 dark:bg-amber-950/80 text-amber-700 dark:text-amber-400 border border-amber-300 dark:border-amber-800'
                          }`}
                        >
                          {inv.paymentStatus}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot
              className={`border-t font-bold text-xs bg-slate-100 border-slate-200 text-slate-800 dark:bg-slate-900/80 dark:border-slate-800 dark:text-slate-200`}
            >
              <tr>
                <td colSpan={4} className="px-2.5 py-1.5 text-right uppercase tracking-wider">
                  Total Tax Register Balance:
                </td>
                <td className={`px-2.5 py-1.5 text-right font-mono text-emerald-600 dark:text-emerald-400`}>
                  {formatNPR(sums.taxable)}
                </td>
                <td className={`px-2.5 py-1.5 text-right font-mono text-indigo-600 dark:text-indigo-400`}>
                  {formatNPR(sums.vat)}
                </td>
                <td className="px-2.5 py-1.5 text-right font-mono">
                  {formatNPR(sums.grand)}
                </td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
        <KeysetLoadMore
          loaded={rows.length}
          hasMore={vatPager.hasMore}
          loadingMore={vatPager.loadingMore}
          onLoadMore={vatPager.loadMore}
          scopeError={vatPager.scopeError ? vatPager.error : ''}
          className="mt-1"
        />
      </div>
    </div>
  );
};
