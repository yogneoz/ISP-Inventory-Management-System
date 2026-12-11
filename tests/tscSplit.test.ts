import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeBillTotals,
  normalizeTaxCategory,
  TSC_RATE_PERCENT,
  taxCategoryOf,
} from '../server/src/utils/money';
import { nextBsMonth, tscFilingDueBS } from '../server/src/services/tscRegister.service';

/**
 * Nepal ISP tax math, pinned to the statutory cascade:
 *
 *   telecom service : TSC = 10% of net, VAT = 13% of (net + TSC)
 *   goods/equipment : VAT = 13% of net, no TSC
 *   exempt          : neither
 *
 * The headline case is the one the finance team quotes: 1000 → 100 TSC → 143
 * VAT → 1243 total.
 */
describe('Nepal TSC / VAT cascade', () => {
  test('telecom service: 1000 net → 100 TSC → 143 VAT → 1243 total', () => {
    const totals = computeBillTotals(
      [{ quantity: 1, unitPrice: 1000, taxRate: 13, taxCategory: 'TELECOM_SERVICE' }],
      undefined,
      13,
      { telecomEnabled: true }
    );
    assert.equal(totals.tscAmount, 100);
    assert.equal(totals.vatAmount, 143);
    assert.equal(totals.grandTotal, 1243);
    assert.equal(totals.telecomServiceAmount, 1000);
    assert.equal(totals.equipmentAmount, 0);
    assert.equal(totals.taxableAmount, 1000);
    assert.equal(totals.nonTaxableAmount, 0);
  });

  test('standard goods: VAT on net only, never TSC', () => {
    const totals = computeBillTotals(
      [{ quantity: 1, unitPrice: 1000, taxRate: 13, taxCategory: 'STANDARD_VAT' }],
      undefined,
      13,
      { telecomEnabled: true }
    );
    assert.equal(totals.tscAmount, 0);
    assert.equal(totals.vatAmount, 130);
    assert.equal(totals.grandTotal, 1130);
    assert.equal(totals.equipmentAmount, 1000);
    assert.equal(totals.telecomServiceAmount, 0);
  });

  test('exempt line charges neither TSC nor VAT', () => {
    const totals = computeBillTotals(
      [{ quantity: 1, unitPrice: 500, taxRate: 0, taxCategory: 'EXEMPT' }],
      undefined,
      13,
      { telecomEnabled: true }
    );
    assert.equal(totals.tscAmount, 0);
    assert.equal(totals.vatAmount, 0);
    assert.equal(totals.grandTotal, 500);
    assert.equal(totals.nonTaxableAmount, 500);
  });

  test('a mixed invoice splits telecom and equipment revenue and taxes each part', () => {
    const totals = computeBillTotals(
      [
        { quantity: 1, unitPrice: 1000, taxRate: 13, taxCategory: 'TELECOM_SERVICE' },
        { quantity: 2, unitPrice: 250, taxRate: 13, taxCategory: 'STANDARD_VAT' },
      ],
      undefined,
      13,
      { telecomEnabled: true }
    );
    // telecom: 100 TSC + 143 VAT; router: 65 VAT
    assert.equal(totals.tscAmount, 100);
    assert.equal(totals.vatAmount, 208);
    assert.equal(totals.grandTotal, 1500 + 100 + 208);
    assert.equal(totals.telecomServiceAmount, 1000);
    assert.equal(totals.equipmentAmount, 500);
  });

  test('purchases never accrue TSC, even for a telecom product', () => {
    const totals = computeBillTotals(
      [{ quantity: 1, unitPrice: 1000, taxRate: 13, taxCategory: 'TELECOM_SERVICE' }],
      undefined,
      13
    );
    assert.equal(totals.tscAmount, 0);
    assert.equal(totals.vatAmount, 130);
    assert.equal(totals.grandTotal, 1130);
  });

  test('a legacy line with no category keeps its old rate-or-exempt meaning', () => {
    const totals = computeBillTotals([{ quantity: 1, unitPrice: 1000, taxRate: 13 }], undefined, 13);
    assert.equal(totals.tscAmount, 0);
    assert.equal(totals.vatAmount, 130);
    assert.equal(totals.grandTotal, 1130);
    assert.equal(totals.telecomServiceAmount, 0);
  });

  test('discount is applied before TSC and VAT', () => {
    const totals = computeBillTotals(
      [{ quantity: 1, unitPrice: 1000, discount: 100, taxRate: 13, taxCategory: 'TELECOM_SERVICE' }],
      undefined,
      13,
      { telecomEnabled: true }
    );
    assert.equal(totals.netSubtotal, 900);
    assert.equal(totals.tscAmount, 90);
    assert.equal(totals.vatAmount, 128.7); // 13% of 990
    assert.equal(totals.grandTotal, 1118.7);
  });

  test('category helpers: unknown values are rejected, not guessed', () => {
    assert.equal(normalizeTaxCategory('telecom_service'), 'TELECOM_SERVICE');
    assert.equal(normalizeTaxCategory('TSC'), null);
    assert.equal(normalizeTaxCategory(undefined), null);
    assert.equal(taxCategoryOf({ taxCategory: 'TELECOM_SERVICE' }, false), 'STANDARD_VAT');
    assert.equal(taxCategoryOf({ taxRate: 0 }, true), 'EXEMPT');
    assert.equal(taxCategoryOf({ taxRate: 13 }, true), 'STANDARD_VAT');
    assert.equal(TSC_RATE_PERCENT, 10);
  });

  test('the BS filing deadline is the 25th of the next BS month', () => {
    assert.equal(nextBsMonth('2082-08'), '2082-09');
    assert.equal(nextBsMonth('2082-12'), '2083-01');
    assert.equal(tscFilingDueBS('2082-08'), '2082-09-25');
  });
});
