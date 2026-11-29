/**
 * Exact-day NFRS depreciation schedule — hand-computed day math.
 *
 * Each expectation is written as `daily × days`, never as the engine's own
 * intermediate value, so a changed proration rule cannot pass by agreeing with
 * itself. Cost 36,500 over one non-leap year is 100/day; cost 36,600 over 2024
 * is 100/day because 2024 has 366 days.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  cumulativeDepreciationAt,
  fixedAssetDepreciableBase,
  periodDepreciation,
} from '../shared/fixedAssetSchedule';

const straight = (overrides: Record<string, any> = {}) => ({
  acquisitionCost: 36_500,
  salvageValuePercent: 0,
  depreciationMethod: 'STRAIGHT_LINE',
  depreciationRatePercent: 100,
  usefulLifeYears: 1,
  serviceStartAD: '2026-01-01',
  ...overrides,
});

describe('fixed-asset schedule — exact-day proration', () => {
  test('mid-month capitalization charges only its days in service', () => {
    const values = periodDepreciation(
      straight({ serviceStartAD: '2026-01-15' }),
      '2026-01-01',
      '2026-01-31'
    );
    // 17 days (15th..31st inclusive) × 100/day.
    assert.equal(values.periodAmount, 1700);
    assert.equal(values.openingAccumulated, 0);
  });

  test('a month boundary charges the whole first month', () => {
    const values = periodDepreciation(straight(), '2026-01-01', '2026-01-31');
    assert.equal(values.periodAmount, 3100); // 31 × 100
  });

  test('30-day and 31-day months charge their own days', () => {
    const march = periodDepreciation(straight(), '2026-03-01', '2026-03-31');
    const april = periodDepreciation(straight(), '2026-04-01', '2026-04-30');
    assert.equal(march.periodAmount, 3100); // 31 × 100
    assert.equal(april.periodAmount, 3000); // 30 × 100
  });

  test('a leap-year February charges 29 days', () => {
    const values = periodDepreciation(
      straight({
        acquisitionCost: 36_600,
        usefulLifeYears: 1,
        serviceStartAD: '2024-01-01',
      }),
      '2024-02-01',
      '2024-02-29'
    );
    assert.equal(values.periodAmount, 2900); // 29 × 100
    assert.equal(values.lifeEndAD, '2025-01-01');
  });

  test('a non-leap February charges 28 days', () => {
    const values = periodDepreciation(straight(), '2026-02-01', '2026-02-28');
    assert.equal(values.periodAmount, 2800); // 28 × 100
  });

  test('a disposed asset stops on the disposal day', () => {
    const input = straight({ serviceEndAD: '2026-01-15' });
    const january = periodDepreciation(input, '2026-01-01', '2026-01-31');
    assert.equal(january.periodAmount, 1500); // 15 days × 100
    assert.equal(cumulativeDepreciationAt(input, '2026-02-28'), 1500);
    const february = periodDepreciation(input, '2026-02-01', '2026-02-28');
    assert.equal(february.periodAmount, 0);
  });

  test('an asset that reaches end of life mid-month stops exactly on the base', () => {
    const input = straight({ serviceStartAD: '2026-01-15' });
    const finalPeriod = periodDepreciation(input, '2027-01-01', '2027-01-31');
    // 15 Jan 2026 + 1 year = 15 Jan 2027; the 14 days to 14 Jan 2027 finish
    // the 365-day life, so the final period is 14 x 100 = 1,400.
    assert.equal(finalPeriod.targetAccumulated, 36_500);
    assert.equal(finalPeriod.periodAmount, 1400);
    assert.equal(cumulativeDepreciationAt(input, '2027-02-28'), 36_500);
  });

  test('accumulated depreciation is capped at cost minus salvage', () => {
    assert.equal(fixedAssetDepreciableBase(straight({ salvageValuePercent: 10 })), 32_850);
    const values = cumulativeDepreciationAt(
      straight({ salvageValuePercent: 10 }),
      '2036-01-01'
    );
    assert.equal(values, 32_850);
    assert.ok(values <= 32_850);
  });

  test('the final period absorbs rounding and lands exactly on the base', () => {
    const input = straight({ acquisitionCost: 10_000, salvageValuePercent: 10 });
    let posted = 0;
    const months: Array<[string, string]> = [
      ['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-02-28'],
      ['2026-03-01', '2026-03-31'], ['2026-04-01', '2026-04-30'],
      ['2026-05-01', '2026-05-31'], ['2026-06-01', '2026-06-30'],
      ['2026-07-01', '2026-07-31'], ['2026-08-01', '2026-08-31'],
      ['2026-09-01', '2026-09-30'], ['2026-10-01', '2026-10-31'],
      ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-31'],
    ];
    for (const [start, end] of months) {
      const period = periodDepreciation(input, start, end);
      const amount = Math.max(0, Math.round((period.targetAccumulated - posted) * 100) / 100);
      posted = Math.round((posted + amount) * 100) / 100;
      assert.ok(posted <= 9000, `posted ${posted} never exceeds the base`);
    }
    assert.equal(posted, 9000, 'the last period absorbs the cents and lands on the base');
    assert.equal(10_000 - posted, 1000, 'NBV is the salvage value, never negative');
  });

  test('declining balance forces the final year down to the base', () => {
    const input = {
      acquisitionCost: 100_000,
      salvageValuePercent: 0,
      depreciationMethod: 'DECLINING_BALANCE',
      depreciationRatePercent: 50,
      usefulLifeYears: 4,
      serviceStartAD: '2026-01-01',
    };
    assert.equal(cumulativeDepreciationAt(input, '2026-12-31'), 50_000);
    assert.equal(cumulativeDepreciationAt(input, '2027-12-31'), 75_000);
    assert.equal(cumulativeDepreciationAt(input, '2028-12-31'), 87_500);
    assert.equal(cumulativeDepreciationAt(input, '2029-12-31'), 100_000);
  });
});
