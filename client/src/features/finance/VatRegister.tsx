import React, { useRef, useState } from 'react';
import { PurchaseInvoice, CompanyProfile } from '../../types';
import { formatDualDate } from '../../utils/nepaliCalendar';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';
import { getDefaultTaxRate } from '../../utils/taxConfig';
import { DocumentLetterhead } from '../../components/common/DocumentLetterhead';
import { FilterCard } from '../../components/common/FilterCard';
import { PageHeader } from '../../components/common/PageHeader';
import {
  Receipt,
  FileSpreadsheet,
  Download,
  Printer,
  DollarSign,
  Percent,
} from 'lucide-react';
import { useClientPagination, TablePagination } from '../../components/common/TablePagination';
import { KpiStrip } from '../../components/common/KpiStrip';
import { useBootstrapData } from '../../contexts/AppProviders';

interface VatRegisterProps {
  invoices: PurchaseInvoice[];
  dateMode: 'BS' | 'AD';
}

export const VatRegister: React.FC<VatRegisterProps> = ({
  invoices,
  dateMode,
}) => {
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
  const missingSupplierPan =
    (invoices || []).filter((inv) => (inv.vatAmount ?? 0) > 0 && !supplierPanOf(inv)).length;
  const [searchQuery, setSearchQuery] = useState('');
  // FilterCard owns the keystroke draft; an export clicked before the debounce
  // applies must use the text the operator can see, not the previous search.
  const searchDraftRef = useRef<string | null>(null);
  // 'TAXABLE' is the rate-agnostic token for "has input VAT"; its label always
  // renders the company-configured rate instead of a hard-coded 13%.
  const [vatTypeFilter, setVatTypeFilter] = useState<'ALL' | 'TAXABLE' | '0%'>('ALL');

  const filterInvoices = (searchTerm: string) => (invoices || []).filter((inv) => {
    const matchesSearch =
      !searchTerm ||
      inv.invoiceNumber?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.supplierName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      inv.vendorBillNumber?.toLowerCase().includes(searchTerm.toLowerCase());

    const vatAmt = inv.vatAmount ?? 0;
    if (vatTypeFilter === 'TAXABLE') return matchesSearch && vatAmt > 0;
    if (vatTypeFilter === '0%') return matchesSearch && vatAmt === 0;

    return matchesSearch;
  });

  const filteredInvoices = filterInvoices(searchQuery);

  const totalTaxableAmount = filteredInvoices.reduce(
    (sum, inv) => sum + ((inv.taxableAmount ?? inv.subtotalAmount ?? 0) - (inv.totalDiscount ?? 0)),
    0
  );
  const totalVatAmount = filteredInvoices.reduce((sum, inv) => sum + (inv.vatAmount ?? 0), 0);
  const totalGrandAmount = filteredInvoices.reduce((sum, inv) => sum + (inv.grandTotal ?? 0), 0);

  const vatPagination = useClientPagination(filteredInvoices, 15, [searchQuery, vatTypeFilter]);

  const handleExportCSV = () => {
    const data = filterInvoices(searchDraftRef.current ?? searchQuery).map((inv) => ({
      InvoiceNumber: inv.invoiceNumber,
      DateAD: inv.invoiceDateAD,
      DateBS: inv.invoiceDateBS,
      SupplierName: inv.supplierName,
      SupplierPAN: supplierPanOf(inv),
      TaxableSubtotal: (inv.taxableAmount ?? inv.subtotalAmount ?? 0) - (inv.totalDiscount ?? 0),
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
        title="Value Added Tax (VAT) Register"
        subtitle={`IRD Nepal Tax compliant Purchase VAT Ledger, ${getDefaultTaxRate()}% input tax deduction register, and supplier PAN records.${
          missingSupplierPan > 0 ? ` ${missingSupplierPan} document(s) have no supplier PAN on file.` : ''
        }`}
      />

      {/* Header — shared PageHeader (single h2 per screen rule). The screen
          description lives only here; the print letterhead keeps its own
          print-only subtitle. */}
      <PageHeader
        title="Value Added Tax (VAT) Register"
        description={`IRD Nepal Tax compliant Purchase VAT Ledger, ${getDefaultTaxRate()}% input tax deduction register, and supplier PAN records.`}
        icon={<Receipt className="h-5 w-5 text-indigo-500" />}
        actionsClassName="items-center"
        actions={
          <>
            <button
              onClick={handleExportCSV}
              className="flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer border-slate-300 bg-white text-slate-700 hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5 text-slate-400" />
              <span>Export IRD CSV</span>
            </button>

            <button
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
                value: formatNPR(totalTaxableAmount),
                hint: `Subtotal before ${getDefaultTaxRate()}% VAT calculation`,
              },
              {
                label: `${getDefaultTaxRate()}% INPUT VAT CREDIT`,
                icon: <Percent className="h-3.5 w-3.5" />,
                tone: 'text-indigo-500 dark:text-indigo-400',
                value: formatNPR(totalVatAmount),
                hint: 'Claimable Input Tax Credit from Purchase Invoices',
              },
              {
                label: 'GROSS INVOICE VALUE',
                icon: <FileSpreadsheet className="h-3.5 w-3.5" />,
                tone: 'text-amber-500 dark:text-amber-400',
                value: formatNPR(totalGrandAmount),
                hint: `Total Purchase Cost including VAT (${filteredInvoices.length} Invoices)`,
              },
            ]}
          />
        }
        searchPlaceholder="Search Tax Invoice #, Supplier, PAN..."
        searchValue={searchQuery}
        onSearchApply={setSearchQuery}
        onSearchDraftChange={(draft) => { searchDraftRef.current = draft; }}
        hasActiveFilters={Boolean(searchQuery) || vatTypeFilter !== 'ALL'}
        onClearAll={() => {
          setSearchQuery('');
          setVatTypeFilter('ALL');
        }}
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
              {filteredInvoices.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                    No purchase tax invoices matching your filter criteria.
                  </td>
                </tr>
              ) : (
                vatPagination.pagedItems.map((inv) => {
                  const taxable = (inv.taxableAmount ?? inv.subtotalAmount ?? 0) - (inv.totalDiscount ?? 0);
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
                  {formatNPR(totalTaxableAmount)}
                </td>
                <td className={`px-2.5 py-1.5 text-right font-mono text-indigo-600 dark:text-indigo-400`}>
                  {formatNPR(totalVatAmount)}
                </td>
                <td className="px-2.5 py-1.5 text-right font-mono">
                  {formatNPR(totalGrandAmount)}
                </td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
        <TablePagination
          page={vatPagination.page}
          pageCount={vatPagination.pageCount}
          totalItems={vatPagination.totalItems}
          rangeStart={vatPagination.rangeStart}
          rangeEnd={vatPagination.rangeEnd}
          pageSize={vatPagination.pageSize}
          onPageChange={vatPagination.setPage}
          onPageSizeChange={vatPagination.setPageSize}
          className="mt-1"
        />
      </div>
    </div>
  );
};
