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
