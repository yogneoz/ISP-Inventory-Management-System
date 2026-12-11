/**
 * IRD books (SB / PB / SR / PR) — row builders and the .xlsx writer.
 *
 * The four books are what the operator hands the accountant each month, so the
 * numbers here are the ones a filing stands on: B. Amt must be the taxable
 * base after discount, the discount must print negative as a memo, TSC must
 * come off the document (never recomputed from a rate), and the Grand Total row
 * must equal the sum of the rows above it.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import {
  IRD_COLUMNS,
  IRD_TITLES,
  buildIrdRegisterWorkbook,
  buildPbRows,
  buildPrRows,
  buildSbRows,
  buildSrRows,
  downloadIrdRegisterWorkbook,
  irdGrandTotal,
} from '../client/src/utils/irdRegister';

/** A sales invoice with a telecom line: 11,000 gross, 1,000 discount, 10% TSC. */
const telecomInvoice = {
  id: 'si-1',
  invoiceNumber: 'INV-00001/82-83',
  invoiceDateAD: '2026-04-15',
  invoiceDateBS: '2083-01-02',
  customerName: 'SANTA SELLING',
  paymentMethod: 'CREDIT',
  items: [{ quantity: 2, unitPrice: 5500, taxCategory: 'TELECOM_SERVICE' }],
  taxableAmount: 10000,
  tscAmount: 1000,
  vatAmount: 1430,
  nonTaxableAmount: 0,
  grandTotal: 12430,
} as any;

describe('IRD registers — SB / PB / SR / PR', () => {
  test('SB row: B. Amt is the base after discount, TSC comes off the document', () => {
    // The register stores BS dates with their calendar tag; a column headed
    // "Date (BS)" must print the bare date.
    const [tagged] = buildSbRows([{ ...telecomInvoice, invoiceDateBS: '2083-01-02 BS' }]);
    assert.equal(tagged.dateBS, '2083-01-02');
    const [row] = buildSbRows([telecomInvoice]);
    assert.equal(row.docNumber, 'INV-00001/82-83');
    assert.equal(row.partyName, 'SANTA SELLING');
    assert.equal(row.qty, 2);
    // 11,000 gross - 10,000 base = 1,000 discount.
    assert.equal(row.discount, 1000);
    assert.equal(row.basicAmount, 10000);
    assert.equal(row.tsc, 1000);
    assert.equal(row.vat, 1430);
    assert.equal(row.exerciseDuty, 0);
    assert.equal(row.roundOffPlus, 0);
    assert.equal(row.roundOffMinus, 0);
    assert.equal(row.totalAmount, 12430);
    assert.equal(row.cashCredit, 'CREDIT');
  });

  test('PB row: vendor bill number and date carry over, no TSC on a purchase', () => {
    const bill = {
      id: 'pi-1',
      invoiceNumber: 'PB-00001/82-83',
      invoiceDateAD: '2026-04-02',
      invoiceDateBS: '2082-12-19',
      supplierName: 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD',
      paymentMethod: 'CASH',
      vendorBillNumber: 'H-SI-82/83-6',
      vendorBillDateAD: '2025-07-18',
      items: [{ quantity: 1, unitPrice: 508.85 }],
      taxableAmount: 508.85,
      vatAmount: 66.15,
      nonTaxableAmount: 0,
      grandTotal: 575,
    } as any;
    const [row] = buildPbRows([bill]);
    assert.equal(row.docNumber, 'PB-00001/82-83');
    assert.equal(row.partyName, 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD');
    assert.equal(row.basicAmount, 508.85);
    assert.equal(row.discount, 0);
    assert.equal(row.tsc, 0);
    assert.equal(row.vat, 66.15);
    assert.equal(row.totalAmount, 575);
    assert.equal(row.cashCredit, 'CASH');
    assert.equal(row.partyInvoiceNo, 'H-SI-82/83-6');
    assert.equal(row.partyInvoiceDateAD, '2025-07-18');
  });

  test('SR row: the credit note carries the TSC it reverses', () => {
    const credit = {
      id: 'sr-1',
      returnNumber: 'CN-00001/82-83',
      originalInvoiceNumber: 'INV-00001/82-83',
      returnDateAD: '2026-04-20',
      returnDateBS: '2083-01-07',
      customerName: 'SANTA SELLING',
      items: [{ quantity: 1, unitPrice: 5500, taxCategory: 'TELECOM_SERVICE' }],
      taxableAmount: 5000,
      tscAmount: 500,
      vatAmount: 715,
      nonTaxableAmount: 0,
      grandTotal: 6215,
    } as any;
    const [row] = buildSrRows([credit]);
    assert.equal(row.docNumber, 'CN-00001/82-83');
    assert.equal(row.basicAmount, 5000);
    assert.equal(row.tsc, 500);
    assert.equal(row.vat, 715);
    assert.equal(row.totalAmount, 6215);
    assert.equal(row.cashCredit, 'CREDIT');
  });

  test('PR row: reads the vendor bill number from the original purchase invoice', () => {
    const debit = {
      id: 'pr-1',
      returnNumber: 'DN-00001/82-83',
      originalInvoiceId: 'pi-1',
      originalInvoiceNumber: 'PB-00001/82-83',
      returnDateAD: '2026-04-25',
      returnDateBS: '2083-01-12',
      supplierName: 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD',
      items: [{ quantity: 1, unitPrice: 508.85 }],
      taxableAmount: 508.85,
      vatAmount: 66.15,
      nonTaxableAmount: 0,
      grandTotal: 575,
    } as any;
    const original = {
      id: 'pi-1',
      invoiceNumber: 'PB-00001/82-83',
      supplierName: 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD',
      vendorBillNumber: 'H-SI-82/83-6',
      vendorBillDateAD: '2025-07-18',
      items: [],
      taxableAmount: 0,
      vatAmount: 0,
      nonTaxableAmount: 0,
      grandTotal: 0,
    } as any;
    // Same rule as every other book: the stored BS date carries a calendar
    // tag, and the "Date (BS)" column prints the bare date.
    const [tagged] = buildPrRows([{ ...debit, returnDateBS: '2083-06-04 BS' }], [original]);
    assert.equal(tagged.dateBS, '2083-06-04');
    const [row] = buildPrRows([debit], [original]);
    assert.equal(row.docNumber, 'DN-00001/82-83');
    assert.equal(row.tsc, 0);
    assert.equal(row.partyInvoiceNo, 'H-SI-82/83-6');
    assert.equal(row.partyInvoiceDateAD, '2025-07-18');
  });

  test('Grand Total row sums every money column and labels itself', () => {
    const second = { ...telecomInvoice, id: 'si-2', invoiceNumber: 'INV-00002/82-83', items: [{ quantity: 1, unitPrice: 5500 }], taxableAmount: 5500, tscAmount: 550, vatAmount: 786.5, grandTotal: 6836.5 };
    const total = irdGrandTotal(buildSbRows([telecomInvoice, second as any]));
    assert.equal(total.docNumber, 'Grand Total In RS');
    assert.equal(total.qty, 3);
    assert.equal(total.basicAmount, 15500);
    assert.equal(total.discount, 1000);
    assert.equal(total.tsc, 1550);
    assert.equal(total.vat, 2216.5);
    assert.equal(total.totalAmount, 19266.5);
  });

  test('workbook writes the sample layout and reads back with a Grand Total row', async () => {
    const bytes = await buildIrdRegisterWorkbook({
      kind: 'SB',
      rows: buildSbRows([telecomInvoice]),
      companyName: 'I ZONE PVT.LTD.',
      periodLabel: '01/04/2082 to 32/03/2083 (BS)',
      generatedAt: '11/12/2026 07:17:37',
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(bytes) as any);
    const sheet = workbook.getWorksheet('SB Sales Register');
    assert.ok(sheet, 'the book has its own sheet');

    assert.equal(sheet!.getCell('A1').value, 'Accounting Period');
    assert.equal(sheet!.getCell('B1').value, '01/04/2082 to 32/03/2083 (BS)');
    assert.match(String(sheet!.getCell('A2').value), /^Dt\/Time: 11\/12\/2026/);
    assert.equal(sheet!.getCell('A3').value, 'I ZONE PVT.LTD.');
    assert.equal(sheet!.getCell('A4').value, IRD_TITLES.SB);

    const header = sheet!.getRow(7).values as any[];
    assert.deepEqual(header.slice(1), IRD_COLUMNS.SB.map((column) => column.label));
    assert.equal(header[3], 'Inv. No');
    assert.equal(header[4], 'Customer Name');

    const dataRow = sheet!.getRow(8);
    assert.equal(dataRow.getCell(1).value, '2026-04-15');
    assert.equal(dataRow.getCell(2).value, '2083-01-02');
    assert.equal(dataRow.getCell(3).value, 'INV-00001/82-83');
    assert.equal(dataRow.getCell(6).value, 10000);
    // P.DISC prints negative: it is already out of B. Amt.
    assert.equal(dataRow.getCell(7).value, -1000);
    assert.equal(dataRow.getCell(8).value, 1000);
    assert.equal(dataRow.getCell(13).value, 'CREDIT');

    const totalRow = sheet!.getRow(9);
    assert.equal(totalRow.getCell(3).value, 'Grand Total In RS');
    assert.equal(totalRow.getCell(6).value, 10000);
    assert.equal(totalRow.getCell(12).value, 12430);
  });
});

// ---------------------------------------------------------------------------
// The four buttons, end to end
// ---------------------------------------------------------------------------
//
// Each screen calls `downloadIrdRegisterWorkbook(...)` with the rows its own
// register builder produced. The block below calls that same function with
// fixture documents shaped like the API rows (one credit bill, one cash bill,
// a discount, TSC taken from the document, a credit note, a debit note and a
// vendor bill that carries the party invoice number and date), captures the
// Blob the browser would save, and parses it back with exceljs. A workbook that
// fails to generate, comes out empty or carries another book's title fails
// here, not in the accountant's hands.

/** Sales: a credit telecom bill with a discount, and a cash goods bill. */
const creditBill = {
  id: 'si-credit',
  invoiceNumber: 'INV-00011/82-83',
  invoiceDateAD: '2026-04-15',
  invoiceDateBS: '2083-01-02',
  customerName: 'SANTA SELLING',
  paymentMethod: 'CREDIT',
  items: [{ quantity: 2, unitPrice: 5500, taxCategory: 'TELECOM_SERVICE' }],
  taxableAmount: 10000,
  tscAmount: 1000,
  vatAmount: 1430,
  nonTaxableAmount: 0,
  grandTotal: 12430,
} as any;

const cashBill = {
  id: 'si-cash',
  invoiceNumber: 'INV-00012/82-83',
  invoiceDateAD: '2026-04-16',
  invoiceDateBS: '2083-01-03',
  customerName: 'PREM KHADKA MDL',
  paymentMethod: 'CASH',
  items: [{ quantity: 1, unitPrice: 2000, taxCategory: 'STANDARD_VAT' }],
  taxableAmount: 2000,
  tscAmount: 0,
  vatAmount: 260,
  nonTaxableAmount: 0,
  grandTotal: 2260,
} as any;

/** Purchases: a cash bill with the vendor's own bill, and a credit bill with a discount. */
const cashPurchase = {
  id: 'pi-cash',
  invoiceNumber: 'PB-00001/82-83',
  invoiceDateAD: '2026-04-02',
  invoiceDateBS: '2082-12-19',
  supplierName: 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD',
  paymentMethod: 'CASH',
  vendorBillNumber: 'H-SI-82/83-6',
  vendorBillDateAD: '2025-07-18',
  items: [{ quantity: 1, unitPrice: 508.85 }],
  taxableAmount: 508.85,
  vatAmount: 66.15,
  nonTaxableAmount: 0,
  grandTotal: 575,
} as any;

const creditPurchase = {
  id: 'pi-credit',
  invoiceNumber: 'PB-00002/82-83',
  invoiceDateAD: '2026-04-03',
  invoiceDateBS: '2082-12-20',
  supplierName: 'DREAMS TRADE CONCERN',
  paymentMethod: 'CREDIT',
  vendorBillNumber: 'TT-22',
  vendorBillDateAD: '2025-07-20',
  items: [{ quantity: 2, unitPrice: 1000 }],
  taxableAmount: 1800,
  vatAmount: 234,
  nonTaxableAmount: 0,
  grandTotal: 2034,
} as any;

const creditNote = {
  id: 'sr-1',
  returnNumber: 'CN-00001/82-83',
  originalInvoiceNumber: 'INV-00011/82-83',
  returnDateAD: '2026-04-20',
  returnDateBS: '2083-01-07',
  customerName: 'SANTA SELLING',
  items: [{ quantity: 1, unitPrice: 5500, taxCategory: 'TELECOM_SERVICE' }],
  taxableAmount: 5000,
  tscAmount: 500,
  vatAmount: 715,
  nonTaxableAmount: 0,
  grandTotal: 6215,
} as any;

const debitNote = {
  id: 'pr-1',
  returnNumber: 'DN-00001/82-83',
  originalInvoiceId: 'pi-cash',
  originalInvoiceNumber: 'PB-00001/82-83',
  returnDateAD: '2026-04-25',
  returnDateBS: '2083-01-12',
  supplierName: 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD',
  items: [{ quantity: 1, unitPrice: 508.85 }],
  taxableAmount: 508.85,
  vatAmount: 66.15,
  nonTaxableAmount: 0,
  grandTotal: 575,
} as any;

const PERIOD = '2026-04-14 to 2027-04-13 (AD)';
const COMPANY = 'I ZONE PVT.LTD.';

/** Runs the button's download and returns the file the browser would save. */
async function captureDownload(run: () => Promise<void>): Promise<{ filename: string; bytes: Buffer }> {
  let blob: Blob | undefined;
  let filename = '';
  const fakeDocument = {
    createElement: () => ({
      setAttribute: (name: string, value: string) => {
        if (name === 'download') filename = value;
      },
      click: () => {},
    }),
    body: { appendChild: () => {}, removeChild: () => {} },
  };
  const realDocument = (globalThis as any).document;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  (globalThis as any).document = fakeDocument;
  (URL as any).createObjectURL = (value: Blob) => {
    blob = value;
    return 'blob:ird-register';
  };
  (URL as any).revokeObjectURL = () => {};
  try {
    await run();
  } finally {
    (globalThis as any).document = realDocument;
    (URL as any).createObjectURL = realCreate;
    (URL as any).revokeObjectURL = realRevoke;
  }
  assert.ok(blob, 'the export produced no Blob — the file was never written');
  const bytes = Buffer.from(await blob!.arrayBuffer());
  assert.ok(bytes.length > 1024, `expected a real workbook, got ${bytes.length} bytes`);
  return { filename, bytes };
}

/** Loads one sheet of a written workbook, by name. */
async function openSheet(bytes: Buffer, sheetName: string) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as any);
  const sheet = workbook.getWorksheet(sheetName);
  assert.ok(sheet, `the workbook is missing its "${sheetName}" sheet`);
  return sheet!;
}

const cellValue = (sheet: any, row: number, column: number) => sheet.getRow(row).getCell(column).value ?? '';

/** The sample header block: period, stamp, company, title, report date. */
function assertHeaderBlock(sheet: any, title: string, otherTitles: string[]) {
  assert.equal(cellValue(sheet, 1, 1), 'Accounting Period');
  assert.equal(cellValue(sheet, 1, 2), PERIOD);
  assert.match(String(cellValue(sheet, 2, 1)), /^Dt\/Time: \d{2}\/\d{2}\/\d{4}/);
  assert.equal(cellValue(sheet, 3, 1), COMPANY);
  assert.equal(cellValue(sheet, 4, 1), title);
  for (const other of otherTitles) {
    assert.notEqual(cellValue(sheet, 4, 1), other, `the book carries another register's title: ${other}`);
  }
  assert.equal(cellValue(sheet, 5, 1), `Report Date ${PERIOD}`);
  assert.equal(cellValue(sheet, 6, 1), '');
}

function assertColumnRow(sheet: any, columns: Array<{ label: string }>) {
  const printed = columns.map((_, index) => cellValue(sheet, 7, index + 1));
  assert.deepEqual(printed, columns.map((column) => column.label));
  assert.equal(cellValue(sheet, 7, columns.length + 1), '', 'the column row has extra cells');
}

/** Grand Total In RS must equal the sum of the rows above it, column by column. */
function assertGrandTotal(sheet: any, dataRows: number, columns: Array<{ label: string; key: string; type: string }>) {
  const totalRow = 8 + dataRows;
  const labelColumn = columns.findIndex((column) => column.key === 'docNumber') + 1;
  assert.equal(cellValue(sheet, totalRow, labelColumn), 'Grand Total In RS');
  columns.forEach((column, index) => {
    if (column.type !== 'money' && column.type !== 'qty') return;
    let sum = 0;
    for (let row = 8; row < totalRow; row++) sum += Number(cellValue(sheet, row, index + 1)) || 0;
    const printed = Number(cellValue(sheet, totalRow, index + 1)) || 0;
    assert.ok(
      Math.abs(sum - printed) < 0.011,
      `${column.label}: the total row prints ${printed}, the rows sum to ${sum}`
    );
  });
}

describe('IRD books — the four buttons write real files', () => {
  test('SB: 13 columns, AD then BS date, negative P.DISC, CREDIT/CASH rule, matching Grand Total', async () => {
    const { filename, bytes } = await captureDownload(() =>
      downloadIrdRegisterWorkbook({
        kind: 'SB',
        rows: buildSbRows([creditBill, cashBill]),
        companyName: COMPANY,
        periodLabel: PERIOD,
      })
    );
    assert.match(filename, /^SB_Register_\d{4}-\d{2}-\d{2}\.xlsx$/);

    const sheet = await openSheet(bytes, 'SB Sales Register');
    assertHeaderBlock(sheet, IRD_TITLES.SB, [IRD_TITLES.PB, IRD_TITLES.SR, IRD_TITLES.PR]);
    assertColumnRow(sheet, IRD_COLUMNS.SB);

    // Row 1: credit telecom bill.
    assert.equal(cellValue(sheet, 8, 1), '2026-04-15');
    assert.equal(cellValue(sheet, 8, 2), '2083-01-02');
    assert.equal(cellValue(sheet, 8, 3), 'INV-00011/82-83');
    assert.equal(cellValue(sheet, 8, 4), 'SANTA SELLING');
    assert.equal(cellValue(sheet, 8, 5), 2);
    assert.equal(cellValue(sheet, 8, 6), 10000);
    assert.equal(cellValue(sheet, 8, 7), -1000);
    assert.equal(cellValue(sheet, 8, 8), 1000);
    assert.equal(cellValue(sheet, 8, 9), 1430);
    assert.equal(cellValue(sheet, 8, 10), 0);
    assert.equal(cellValue(sheet, 8, 11), 0);
    assert.equal(cellValue(sheet, 8, 12), 12430);
    assert.equal(cellValue(sheet, 8, 13), 'CREDIT');

    // Row 2: cash goods bill — no discount, no TSC, CASH.
    assert.equal(cellValue(sheet, 9, 7), 0);
    assert.equal(cellValue(sheet, 9, 8), 0);
    assert.equal(cellValue(sheet, 9, 13), 'CASH');

    assertGrandTotal(sheet, 2, IRD_COLUMNS.SB as any);
  });

  test('PB: 12 columns, vendor name, party invoice, EXERCISE DUTY 0, matching Grand Total', async () => {
    const { filename, bytes } = await captureDownload(() =>
      downloadIrdRegisterWorkbook({
        kind: 'PB',
        rows: buildPbRows([cashPurchase, creditPurchase]),
        companyName: COMPANY,
        periodLabel: PERIOD,
      })
    );
    assert.match(filename, /^PB_Register_\d{4}-\d{2}-\d{2}\.xlsx$/);

    const sheet = await openSheet(bytes, 'PB Purchase Register');
    assertHeaderBlock(sheet, IRD_TITLES.PB, [IRD_TITLES.SB, IRD_TITLES.SR, IRD_TITLES.PR]);
    assertColumnRow(sheet, IRD_COLUMNS.PB);

    assert.equal(cellValue(sheet, 8, 1), '2026-04-02');
    assert.equal(cellValue(sheet, 8, 2), '2082-12-19');
    assert.equal(cellValue(sheet, 8, 4), 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD');
    assert.equal(cellValue(sheet, 8, 6), 508.85);
    assert.equal(cellValue(sheet, 8, 7), 0);
    assert.equal(cellValue(sheet, 8, 8), 0);
    assert.equal(cellValue(sheet, 8, 9), 66.15);
    assert.equal(cellValue(sheet, 8, 10), 575);
    assert.equal(cellValue(sheet, 8, 11), 'H-SI-82/83-6');
    assert.equal(cellValue(sheet, 8, 12), '2025-07-18');

    // Credit bill: the discount prints negative, EXERCISE DUTY stays 0.
    assert.equal(cellValue(sheet, 9, 7), -200);
    assert.equal(cellValue(sheet, 9, 8), 0);
    assert.equal(cellValue(sheet, 9, 11), 'TT-22');

    assertGrandTotal(sheet, 2, IRD_COLUMNS.PB as any);
  });

  test('SR: the credit note carries its TSC and prints CREDIT', async () => {
    const { filename, bytes } = await captureDownload(() =>
      downloadIrdRegisterWorkbook({
        kind: 'SR',
        rows: buildSrRows([creditNote]),
        companyName: COMPANY,
        periodLabel: PERIOD,
      })
    );
    assert.match(filename, /^SR_Register_\d{4}-\d{2}-\d{2}\.xlsx$/);

    const sheet = await openSheet(bytes, 'SR Sales Returns');
    assertHeaderBlock(sheet, IRD_TITLES.SR, [IRD_TITLES.SB, IRD_TITLES.PB, IRD_TITLES.PR]);
    assertColumnRow(sheet, IRD_COLUMNS.SR);

    assert.equal(cellValue(sheet, 8, 1), '2026-04-20');
    assert.equal(cellValue(sheet, 8, 2), '2083-01-07');
    assert.equal(cellValue(sheet, 8, 3), 'CN-00001/82-83');
    assert.equal(cellValue(sheet, 8, 4), 'SANTA SELLING');
    assert.equal(cellValue(sheet, 8, 6), 5000);
    // The returned unit reverses its share of the invoice's 500/unit discount:
    // 5,500 gross - 5,000 net = a 500 discount, printed negative.
    assert.equal(cellValue(sheet, 8, 7), -500);
    assert.equal(cellValue(sheet, 8, 8), 500);
    assert.equal(cellValue(sheet, 8, 9), 715);
    assert.equal(cellValue(sheet, 8, 10), 0);
    assert.equal(cellValue(sheet, 8, 11), 0);
    assert.equal(cellValue(sheet, 8, 12), 6215);
    assert.equal(cellValue(sheet, 8, 13), 'CREDIT');

    assertGrandTotal(sheet, 1, IRD_COLUMNS.SR as any);
  });

  test('PR: the debit note reads the vendor bill from the original purchase', async () => {
    const { filename, bytes } = await captureDownload(() =>
      downloadIrdRegisterWorkbook({
        kind: 'PR',
        rows: buildPrRows([debitNote], [cashPurchase, creditPurchase]),
        companyName: COMPANY,
        periodLabel: PERIOD,
      })
    );
    assert.match(filename, /^PR_Register_\d{4}-\d{2}-\d{2}\.xlsx$/);

    const sheet = await openSheet(bytes, 'PR Purchase Returns');
    assertHeaderBlock(sheet, IRD_TITLES.PR, [IRD_TITLES.SB, IRD_TITLES.PB, IRD_TITLES.SR]);
    assertColumnRow(sheet, IRD_COLUMNS.PR);

    assert.equal(cellValue(sheet, 8, 1), '2026-04-25');
    assert.equal(cellValue(sheet, 8, 2), '2083-01-12');
    assert.equal(cellValue(sheet, 8, 3), 'DN-00001/82-83');
    assert.equal(cellValue(sheet, 8, 4), 'DIGITAL EQUIPMENTS SUPPLIERS PVT. LTD');
    assert.equal(cellValue(sheet, 8, 6), 508.85);
    assert.equal(cellValue(sheet, 8, 7), 0);
    assert.equal(cellValue(sheet, 8, 8), 0);
    assert.equal(cellValue(sheet, 8, 9), 66.15);
    assert.equal(cellValue(sheet, 8, 10), 575);
    assert.equal(cellValue(sheet, 8, 11), 'H-SI-82/83-6');
    assert.equal(cellValue(sheet, 8, 12), '2025-07-18');

    assertGrandTotal(sheet, 1, IRD_COLUMNS.PR as any);
  });

  test('an empty or unknown book fails loudly instead of writing a blank file', async () => {
    const base = { companyName: COMPANY, periodLabel: PERIOD };
    await assert.rejects(
      () => downloadIrdRegisterWorkbook({ ...base, kind: 'SB', rows: [] }),
      /No SB rows to export/
    );
    await assert.rejects(
      () => downloadIrdRegisterWorkbook({ ...base, kind: 'ZZ' as any, rows: buildSbRows([creditBill]) }),
      /Unknown IRD register kind/
    );
  });
});
