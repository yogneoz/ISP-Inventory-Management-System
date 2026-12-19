/**
 * Annualised salary TDS (audit finding: monthly-progressive withholding).
 *
 * Two properties matter and are pinned here:
 *
 *   1. For a constant salary the withholding is UNCHANGED. Annualising scales
 *      both the income and every band by twelve, which is exactly linear, so no
 *      employee's regular pay moves when this ships.
 *   2. One-off earnings (incentive, arrears) are taxed at the MARGINAL annual
 *      rate they cause, not at the month's band as if they recurred. That is the
 *      case the old code got wrong: a bonus was extrapolated to twelve months.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateStatutory,
  annualiseSlabs,
  annualisedTds,
  progressiveTds,
  TDS_ANNUALISATION_MONTHS,
} from '../server/src/services/statutoryCalc.service';

const SLABS = [
  { lowerBound: 0, upperBound: 50000, ratePercent: 5 },
  { lowerBound: 50000, upperBound: 100000, ratePercent: 10 },
  { lowerBound: 100000, upperBound: null, ratePercent: 20 },
];

describe('annualised salary TDS', () => {
  describe('scaling', () => {
    test('annualiseSlabs multiplies every bound by twelve and keeps the open band open', () => {
      const annual = annualiseSlabs(SLABS);
      assert.deepEqual(annual.map((s) => s.lowerBound), [0, 600000, 1200000]);
      assert.deepEqual(annual.map((s) => s.upperBound), [600000, 1200000, null]);
      assert.deepEqual(annual.map((s) => s.ratePercent), [5, 10, 20]);
      assert.equal(TDS_ANNUALISATION_MONTHS, 12);
    });
  });

  describe('a constant salary keeps its withholding', () => {
    const taxableMonthly = 91866.67;

    test('annualised withholding equals the monthly-band liability', () => {
      const monthly = progressiveTds(taxableMonthly, SLABS).total;
      const annualised = annualisedTds({ monthlyTaxableRecurring: taxableMonthly, slabs: SLABS });
      assert.equal(monthly, 6686.67);
      assert.equal(annualised.monthlyTds, monthly);
      // 91,866.67 × 12 = 1,102,400.04: 30,000 in the 5% band, 50,240 in the 10%
      // band. (Twelve times the already-rounded monthly figure differs by 4p;
      // the annual number is computed from the unrounded base.)
      assert.equal(annualised.annualTds, 80240);
      assert.equal(annualised.oneOffTds, 0);
    });

    test('calculateStatutory with no one-off keeps the same monthly figure', () => {
      const result = calculateStatutory({
        monthlyGross: 91866.67,
        basicAmount: 58000,
        ssfEligible: false,
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
      });
      assert.equal(result.employeeSsf, 0);
      assert.equal(result.employerSsf, 0);
      assert.equal(result.taxableGross, 91866.67);
      assert.equal(result.monthlyTds, 6686.67);
      assert.equal(result.annualTds, 80240);
    });

    test('an SSF-eligible employee has no separate TDS', () => {
      const result = calculateStatutory({
        monthlyGross: 97666.67,
        basicAmount: 58000,
        ssfEligible: true,
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
      });
      assert.equal(result.employeeSsf, 5800);
      assert.equal(result.employerSsf, 11600);
      assert.equal(result.taxableGross, 91866.67);
      assert.equal(result.monthlyTds, 0);
      assert.equal(result.annualTds, 0);
      assert.equal(result.netAfterStatutory, 91866.67);
      assert.equal(result.tdsApplicable, false);
      assert.deepEqual(result.slabs, []);

      const tdsNotApplicable = calculateStatutory({
        monthlyGross: 97666.67,
        basicAmount: 58000,
        ssfEligible: false,
        tdsApplicable: false,
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
      });
      assert.equal(tdsNotApplicable.employeeSsf, 0);
      assert.equal(tdsNotApplicable.monthlyTds, 0);
      assert.equal(tdsNotApplicable.annualTds, 0);
      assert.equal(tdsNotApplicable.taxableGross, 97666.67);
      assert.equal(tdsNotApplicable.tdsApplicable, false);
      assert.deepEqual(tdsNotApplicable.slabs, []);
    });
  });

  describe('one-off earnings are taxed at the marginal annual rate', () => {
    test('a 7,500 bonus inside the 10% band adds exactly 750 of tax', () => {
      const result = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        oneOffTaxable: 7500,
        slabs: SLABS,
      });
      assert.equal(result.oneOffTds, 750);
      assert.equal(result.monthlyTds, 7436.67);
      assert.equal(result.annualTds, 80990);
      assert.equal(result.annualRecurringTds, 80240);
    });

    test('the month-carrying-bonus figure is not twelve times the bonus month', () => {
      // The old rule taxed 99,366.67 for the month and multiplied it by twelve,
      // which charges the bonus every month. The annual liability is 80,990.
      const result = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        oneOffTaxable: 7500,
        slabs: SLABS,
      });
      assert.notEqual(result.annualTds, result.monthlyTds * 12);
      assert.equal(result.annualTds, 80990);
    });

    test('a one-off that pushes into the next band is taxed at that band', () => {
      // Recurring taxable 91,866.67 annualises to 1,102,400.04 (already 10%).
      // Add 150,000: annual 1,252,400.04 crosses into the 20% band for 52,400.04.
      const result = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        oneOffTaxable: 150000,
        slabs: SLABS,
      });
      // Annual 1,252,400.04: 30,000 + 60,000 in the first two bands, then
      // 52,400.04 at 20% = 10,480.01 (total 100,480.01). The recurring salary
      // alone owed 80,240.00, so the bonus costs 20,240.01.
      assert.equal(result.oneOffTds, 20240.01);
      assert.equal(result.monthlyTds, 26926.68);
      assert.equal(result.annualTds, 100480.01);
    });

    test('one-off earnings cannot exceed the period gross', () => {
      const result = calculateStatutory({
        monthlyGross: 50000,
        oneOffEarnings: 90000,
        basicAmount: 30000,
        ssfEligible: false,
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
      });
      // Clamped to the 50,000 gross, so the recurring base is 0 and the whole
      // period is one-off income. It is not annualised (it happened once), so it
      // sits in the annual 5% band: 50,000 × 5% = 2,500.
      assert.equal(result.monthlyTds, 2500);
      assert.equal(result.annualTds, 2500);
    });
  });

  describe('year-to-date true-up', () => {
    test('year-to-date income and TDS keep a constant salary on the same monthly figure', () => {
      const monthly = 91866.67;
      // Six months already paid at the same salary, with the exact annual
      // liability spread over those months (80,240 / 12 = 6,686.67 each).
      const result = annualisedTds({
        monthlyTaxableRecurring: monthly,
        slabs: SLABS,
        ytdTaxable: monthly * 6,
        ytdTds: 40120,
        periodIndex: 7,
        periodsInYear: 12,
      });
      assert.equal(result.remainingMonths, 6);
      assert.equal(result.annualRecurringTds, 80240);
      assert.equal(result.monthlyTds, 6686.67);
    });

    test('a mid-year raise catches up the earlier under-withholding', () => {
      // Six months at 50,000 taxable (annual liability 12,000 -> 1,000/month,
      // 6,000 withheld), then the salary rises to 91,866.67 for six months.
      const result = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        slabs: SLABS,
        ytdTaxable: 300000,
        ytdTds: 6000,
        periodIndex: 7,
        periodsInYear: 12,
      });
      // Projected year: 300,000 + 6 × 91,866.67 = 851,200.02 -> annual tax
      // 30,000 + 25,120.00 = 55,120.00. Remaining 49,120.00 over six months.
      assert.equal(result.annualRecurringTds, 55120);
      assert.equal(result.monthlyTds, 8186.67);
      assert.ok(
        result.monthlyTds > 6686.67,
        'the raise must recover the tax the lower-paid months did not withhold'
      );
    });

    test('a one-off with year-to-date pay is still taxed at its marginal annual rate', () => {
      const base = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        slabs: SLABS,
        ytdTaxable: 550000,
        ytdTds: 40000,
        periodIndex: 7,
        periodsInYear: 12,
      });
      const bonus = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        oneOffTaxable: 7500,
        slabs: SLABS,
        ytdTaxable: 550000,
        ytdTds: 40000,
        periodIndex: 7,
        periodsInYear: 12,
      });
      // The annual projection moves from 1,101,200.02 to 1,108,700.02; the
      // extra 7,500 sits in the 10% band.
      assert.equal(bonus.oneOffTds, 750);
      assert.equal(bonus.monthlyTds, Math.round((base.monthlyTds + 750) * 100) / 100);
      assert.equal(bonus.annualTds, Math.round((base.annualTds + 750) * 100) / 100);
    });

    test('earlier over-withholding brings the remaining months down without a refund', () => {
      const result = annualisedTds({
        monthlyTaxableRecurring: 91866.67,
        slabs: SLABS,
        ytdTaxable: 551200.02,
        ytdTds: 60000,
        periodIndex: 7,
        periodsInYear: 12,
      });
      // Remaining annual liability is 20,240 over six months, not negative.
      assert.equal(result.monthlyTds, 3373.33);
      const overpaid = annualisedTds({
        monthlyTaxableRecurring: 0,
        slabs: SLABS,
        ytdTaxable: 2000000,
        ytdTds: 999999,
        periodIndex: 12,
        periodsInYear: 12,
      });
      assert.equal(overpaid.monthlyTds, 0);
    });

    test('calculateStatutory passes year-to-date fields through', () => {
      const result = calculateStatutory({
        monthlyGross: 91866.67,
        basicAmount: 58000,
        ssfEligible: false,
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
        ytdTaxable: 300000,
        ytdTds: 6000,
        periodIndex: 7,
        periodsInYear: 12,
      });
      assert.equal(result.monthlyTds, 8186.67);
      assert.equal(result.taxableGross, 91866.67);
    });
  });

  describe('degenerate input', () => {
    test('no income means no withholding', () => {
      const result = annualisedTds({ monthlyTaxableRecurring: 0, oneOffTaxable: 0, slabs: SLABS });
      assert.equal(result.monthlyTds, 0);
      assert.equal(result.annualTds, 0);
      assert.equal(result.oneOffTds, 0);
    });

    test('a negative or missing basis is treated as zero, never as a refund', () => {
      const result = annualisedTds({
        monthlyTaxableRecurring: -5000,
        oneOffTaxable: -100,
        slabs: SLABS,
      });
      assert.equal(result.monthlyTds, 0);
    });
  });
});
