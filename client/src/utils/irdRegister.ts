/**
 * IRD books — SB / PB / SR / PR register exports (.xlsx).
 *
 * The four books are one row per document, date wise, in the layout the
 * operator's previous system printed:
 *
 *   SB  Sales Register Summary - Date Wise
 *   PB  Purchase Register - Date Wise
 *   SR  Sales Return Register - Date Wise
 *   PR  Purchase Return Register - Date Wise
 *
 * House rules this module keeps, so a row always adds up:
 *   - `B. Amt` is the taxable base AFTER discount (taxable + non-taxable), so
 *     `B. Amt + TSC + VAT + round-off = Total Amount`, as on the sample.
 *   - `P.DISC` / `DISCOUNT` print as a NEGATIVE memo amount. The discount is
 *     already out of `B. Amt`, so the row still reconciles.
 *   - `discount = gross (qty x unit price) - taxable base`. Derived, not read
 *     from a stored column, so a bill-level discount and per-line discounts
 *     give the same figure.
 *   - The app never rounds a bill total (`grand_total = net + TSC + VAT`, see
 *     server/src/utils/money.ts), so both round-off columns are 0. They stay
 *     because the book layout is fixed.
 *   - `EXERCISE DUTY` has no field in the app and prints 0.
 *   - `Cash/Credit` comes from the payment method: CREDIT leaves the bill
 *     open, every other method settles at issue. A return has no payment
 *     method of its own, so it prints CREDIT.
 *   - The workbook is written by exceljs, imported dynamically so the ~1 MB
 *     vendor chunk stays out of the entry bundle (same reason as
 *     BsCalendarUtility).
 */
import type { PurchaseInvoice, PurchaseReturn, SalesInvoice, SalesReturn } from '../types';

export type IrdRegisterKind = 'SB' | 'PB' | 'SR' | 'PR';

/** One date-wise book row. `discount` is stored positive and printed negative. */
export interface IrdRegisterRow {
  dateAD: string;
  dateBS: string;
  docNumber: string;
  partyName: string;
  qty: number;
  basicAmount: number;
  discount: number;
  exerciseDuty: number;
  tsc: number;
  vat: number;
  roundOffPlus: number;
  roundOffMinus: number;
  totalAmount: number;
  cashCredit: string;
  partyInvoiceNo: string;
  partyInvoiceDateAD: string;
}

export interface IrdColumn {
  key: keyof IrdRegisterRow;
  label: string;
  type: 'text' | 'money' | 'qty';
}

/** Columns summed into the book's Grand Total row. */
export const IRD_TOTAL_KEYS: Array<keyof IrdRegisterRow> = [
  'qty',
  'basicAmount',
  'discount',
  'exerciseDuty',
  'tsc',
  'vat',
  'roundOffPlus',
  'roundOffMinus',
  'totalAmount',
];

export const IRD_TITLES: Record<IrdRegisterKind, string> = {
  SB: 'Sales Register Summary - Date Wise',
  PB: 'Purchase Register - Date Wise',
  SR: 'Sales Return Register - Date Wise',
  PR: 'Purchase Return Register - Date Wise',
};

export const IRD_SHEET_NAMES: Record<IrdRegisterKind, string> = {
  SB: 'SB Sales Register',
  PB: 'PB Purchase Register',
  SR: 'SR Sales Returns',
  PR: 'PR Purchase Returns',
};

const SALES_COLUMNS = (docLabel: string): IrdColumn[] => [
  { key: 'dateAD', label: 'Date', type: 'text' },
  { key: 'dateBS', label: 'Date (BS)', type: 'text' },
  { key: 'docNumber', label: docLabel, type: 'text' },
  { key: 'partyName', label: 'Customer Name', type: 'text' },
  { key: 'qty', label: 'Qty', type: 'qty' },
  { key: 'basicAmount', label: 'B. Amt', type: 'money' },
  { key: 'discount', label: 'P.DISC', type: 'money' },
  { key: 'tsc', label: 'TSC', type: 'money' },
  { key: 'vat', label: 'VAT', type: 'money' },
  { key: 'roundOffPlus', label: 'Round Off (+)', type: 'money' },
  { key: 'roundOffMinus', label: 'Round Off (-)', type: 'money' },
  { key: 'totalAmount', label: 'Total Amount', type: 'money' },
  { key: 'cashCredit', label: 'Cash/Credit', type: 'text' },
];

const PURCHASE_COLUMNS = (docLabel: string): IrdColumn[] => [
  { key: 'dateAD', label: 'Date', type: 'text' },
  { key: 'dateBS', label: 'Date (BS)', type: 'text' },
  { key: 'docNumber', label: docLabel, type: 'text' },
  { key: 'partyName', label: 'Vendor Name', type: 'text' },
  { key: 'qty', label: 'Qty', type: 'qty' },
  { key: 'basicAmount', label: 'B. Amt', type: 'money' },
  { key: 'discount', label: 'DISCOUNT', type: 'money' },
  { key: 'exerciseDuty', label: 'EXERCISE DUTY', type: 'money' },
  { key: 'vat', label: 'VAT', type: 'money' },
  { key: 'totalAmount', label: 'Total Amount', type: 'money' },
  { key: 'partyInvoiceNo', label: 'Party Inv No.', type: 'text' },
  { key: 'partyInvoiceDateAD', label: 'Party Inv Date.', type: 'text' },
];

export const IRD_COLUMNS: Record<IrdRegisterKind, IrdColumn[]> = {
  SB: SALES_COLUMNS('Inv. No'),
  PB: PURCHASE_COLUMNS('Inv. No'),
  SR: SALES_COLUMNS('CN No'),
  PR: PURCHASE_COLUMNS('DN No'),
};

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * A stored document date without its calendar tag. A BS date is stored with a
 * trailing " BS" suffix, and a column already headed "Date (BS)" must not
 * repeat that suffix on every row.
 */
function plainDate(value: unknown): string {
  return String(value ?? '').trim().replace(/\s+(AD|BS)$/i, '');
}

/** Line quantity and gross value (qty x unit price) of a document's items blob. */
function lineTotals(items: Array<Record<string, any>> | undefined): { qty: number; gross: number } {
  let qty = 0;
  let gross = 0;
  for (const item of items || []) {
    const quantity = Number(item?.quantity) || 0;
    qty += quantity;
    gross += quantity * (Number(item?.unitPrice) || 0);
  }
  return { qty, gross };
}

/** Every column a book row needs, except the document's own numbers. */
function baseColumns(document: {
  items?: Array<Record<string, any>>;
  taxableAmount?: number;
  nonTaxableAmount?: number;
  grandTotal?: number;
}): Pick<IrdRegisterRow, 'qty' | 'basicAmount' | 'discount' | 'exerciseDuty' | 'roundOffPlus' | 'roundOffMinus' | 'totalAmount'> {
  const { qty, gross } = lineTotals(document.items);
  const basicAmount = round2(Number(document.taxableAmount) + Number(document.nonTaxableAmount));
  return {
    qty: round2(qty),
    basicAmount,
    // Gross - net is the discount, whatever mix of line and bill-level
    // discounts produced it; clamped because a rounding cent must not read
    // as a negative discount.
    discount: round2(Math.max(0, gross - basicAmount)),
    exerciseDuty: 0,
    roundOffPlus: 0,
    roundOffMinus: 0,
    totalAmount: round2(Number(document.grandTotal)),
  };
}

function cashCreditOf(paymentMethod: unknown): string {
  return String(paymentMethod || '').toUpperCase() === 'CREDIT' ? 'CREDIT' : 'CASH';
}

/** SB — one row per issued sales invoice. */
export function buildSbRows(invoices: SalesInvoice[]): IrdRegisterRow[] {
  return (invoices || []).map((invoice) => ({
    dateAD: plainDate(invoice.invoiceDateAD),
    dateBS: plainDate(invoice.invoiceDateBS),
    docNumber: invoice.invoiceNumber || '',
    partyName: invoice.customerName || '',
    ...baseColumns(invoice as any),
    tsc: round2(Number((invoice as any).tscAmount) || 0),
    vat: round2(Number(invoice.vatAmount) || 0),
    cashCredit: cashCreditOf(invoice.paymentMethod),
    partyInvoiceNo: '',
    partyInvoiceDateAD: '',
  }));
}

/** PB — one row per received vendor bill. */
export function buildPbRows(invoices: PurchaseInvoice[]): IrdRegisterRow[] {
  return (invoices || []).map((invoice) => ({
    dateAD: plainDate(invoice.invoiceDateAD),
    dateBS: plainDate(invoice.invoiceDateBS),
    docNumber: invoice.invoiceNumber || '',
    partyName: invoice.supplierName || '',
    ...baseColumns(invoice as any),
    tsc: 0,
    vat: round2(Number(invoice.vatAmount) || 0),
    cashCredit: cashCreditOf(invoice.paymentMethod),
    partyInvoiceNo: invoice.vendorBillNumber || '',
    partyInvoiceDateAD: invoice.vendorBillDateAD || '',
  }));
}

/** SR — one row per credit note (CN-…). */
export function buildSrRows(returns: SalesReturn[]): IrdRegisterRow[] {
  return (returns || []).map((ret) => ({
    dateAD: plainDate(ret.returnDateAD),
    dateBS: plainDate(ret.returnDateBS),
    docNumber: ret.returnNumber || '',
    partyName: ret.customerName || '',
    ...baseColumns(ret as any),
    tsc: round2(Number((ret as any).tscAmount) || 0),
    vat: round2(Number(ret.vatAmount) || 0),
    // A credit note carries no payment method; it settles on credit.
    cashCredit: 'CREDIT',
    partyInvoiceNo: '',
    partyInvoiceDateAD: '',
  }));
}

/**
 * PR — one row per debit note (DN-…). The vendor's own bill number and date
 * live on the original purchase invoice, so they are read from it when the
 * register already holds that bill.
 */
export function buildPrRows(returns: PurchaseReturn[], originalInvoices: PurchaseInvoice[] = []): IrdRegisterRow[] {
  const byId = new Map<string, PurchaseInvoice>();
  const byNumber = new Map<string, PurchaseInvoice>();
  for (const invoice of originalInvoices || []) {
    if (invoice?.id) byId.set(invoice.id, invoice);
    if (invoice?.invoiceNumber) byNumber.set(invoice.invoiceNumber, invoice);
  }
  return (returns || []).map((ret) => {
    const original = (ret.originalInvoiceId ? byId.get(ret.originalInvoiceId) : undefined)
      || (ret.originalInvoiceNumber ? byNumber.get(ret.originalInvoiceNumber) : undefined);
    return {
      dateAD: plainDate(ret.returnDateAD),
      dateBS: plainDate(ret.returnDateBS),
      docNumber: ret.returnNumber || '',
      partyName: ret.supplierName || '',
      ...baseColumns(ret as any),
      tsc: 0,
      vat: round2(Number(ret.vatAmount) || 0),
      cashCredit: 'CREDIT',
      partyInvoiceNo: original?.vendorBillNumber || '',
      partyInvoiceDateAD: original?.vendorBillDateAD || '',
    };
  });
}

/** Grand-total row of a book: label in the document-number column, sums after it. */
export function irdGrandTotal(rows: IrdRegisterRow[]): IrdRegisterRow {
  const total: any = {
    dateAD: '',
    dateBS: '',
    docNumber: 'Grand Total In RS',
    partyName: '',
    tsc: 0,
    vat: 0,
    totalAmount: 0,
    cashCredit: '',
    partyInvoiceNo: '',
    partyInvoiceDateAD: '',
    qty: 0,
    basicAmount: 0,
    discount: 0,
    exerciseDuty: 0,
    roundOffPlus: 0,
    roundOffMinus: 0,
  };
  for (const row of rows || []) {
    for (const key of IRD_TOTAL_KEYS) {
      total[key] = round2(Number(total[key]) + (Number(row[key]) || 0));
    }
  }
  return total as IrdRegisterRow;
}

export interface IrdRegisterWorkbookOptions {
  kind: IrdRegisterKind;
  rows: IrdRegisterRow[];
  /** Company identity from the profile (legal name first). */
  companyName: string;
  /** Accounting period / report date, e.g. "01/04/2082 to 32/03/2083 (BS)". */
  periodLabel: string;
  /** Stamp printed as "Dt/Time: …". */
  generatedAt?: string;
}

/**
 * Builds the workbook and returns its bytes. Kept DOM-free so a test can read
 * the file back; `downloadIrdRegisterWorkbook` is the browser wrapper.
 */
export async function buildIrdRegisterWorkbook(options: IrdRegisterWorkbookOptions): Promise<ArrayBuffer> {
  const title = IRD_TITLES[options.kind];
  // Loud, not silent: an unknown or swapped kind must never write a book under
  // another register's title, and an empty register must not produce a file that
  // reads as a zero-turnover month.
  if (!title) throw new Error(`Unknown IRD register kind "${options.kind}".`);
  if (!options.rows || options.rows.length === 0) {
    throw new Error(`No ${options.kind} rows to export — the ${title} book is empty.`);
  }
  const ExcelJS = (await import('exceljs')).default;
  const columns = IRD_COLUMNS[options.kind];
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(IRD_SHEET_NAMES[options.kind]);
  columns.forEach((column, index) => {
    const width = column.type === 'text'
      ? (column.key === 'partyName' ? 34 : column.key === 'dateAD' || column.key === 'dateBS' ? 14 : 22)
      : 15;
    sheet.getColumn(index + 1).width = width;
  });

  const stamp = options.generatedAt || new Date().toLocaleString('en-GB');
  sheet.addRow(['Accounting Period', options.periodLabel]);
  sheet.addRow([`Dt/Time: ${stamp}`]);
  sheet.addRow([options.companyName]);
  sheet.addRow([title]);
  sheet.addRow([`Report Date ${options.periodLabel}`]);
  sheet.addRow([]);

  const header = sheet.addRow(columns.map((column) => column.label));
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.font = { bold: true };
    cell.alignment = { horizontal: 'center' };
  });

  const writeRow = (row: IrdRegisterRow) => {
    const values = columns.map((column) => {
      const value = row[column.key];
      if (column.type === 'money') {
        const amount = Number(value) || 0;
        // P.DISC / DISCOUNT are memo columns: the discount is already out of
        // B. Amt, so the sign keeps the book's own convention.
        if (column.key === 'discount') return amount === 0 ? 0 : -amount;
        return amount;
      }
      if (column.type === 'qty') return Number(value) || 0;
      return value === null || value === undefined ? '' : String(value);
    });
    const written = sheet.addRow(values);
    columns.forEach((column, index) => {
      const cell = written.getCell(index + 1);
      if (column.type === 'money') cell.numFmt = '#,##0.00';
      if (column.type === 'qty') cell.numFmt = '#,##0.###';
    });
  };

  const rows = options.rows || [];
  rows.forEach(writeRow);
  writeRow(irdGrandTotal(rows));

  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

/** Writes the book and hands it to the browser as a download. */
export async function downloadIrdRegisterWorkbook(
  options: IrdRegisterWorkbookOptions & { filename?: string }
): Promise<void> {
  const bytes = await buildIrdRegisterWorkbook(options);
  const day = new Date().toISOString().slice(0, 10);
  const filename = (options.filename || `${options.kind}_Register`) + `.xlsx`;
  const blob = new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `${filename.replace(/\.xlsx$/, '')}_${day}.xlsx`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
