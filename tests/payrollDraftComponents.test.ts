/**
 * Payroll draft respects salary-component flags.
 *
 * `isSsfApplicable` picks the SSF contribution base, `isTaxable` removes
 * non-taxable earnings from the TDS base, and fixed DEDUCTION components are
 * withheld from net pay and snapshotted on the line.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOffCycleDraft, buildPayrollDraft } from '../server/src/services/payrollDraft.service';

const SLABS = [
  { lowerBound: 0, upperBound: 50000, ratePercent: 5 },
  { lowerBound: 50000, upperBound: 100000, ratePercent: 10 },
  { lowerBound: 100000, upperBound: null, ratePercent: 20 },
];

function build(components: any[], ssfEligible: boolean, tdsApplicable = true) {
  return buildPayrollDraft({
    periodKey: '2026-04',
    inputs: [
      {
        employeeId: 'emp-flag-1',
        employeeCode: 'FLAG-1',
        employeeName: 'Flag Employee',
        branchId: 'br-1',
        payableDays: 30,
        lopDays: 0,
        overtimeHours: 0,
      },
    ],
    structures: new Map([
      [
        'emp-flag-1',
        {
          id: 'sal-flag-1',
          employeeId: 'emp-flag-1',
          ssfEligible,
          tdsApplicable,
          overtimeRate: 0,
          components,
        },
      ],
    ]),
    config: {
      id: 'cfg-1',
      fiscalYearCode: '2082-83',
      employeeSsfPercent: 10,
      employerSsfPercent: 20,
      slabs: SLABS,
    },
  });
}

describe('payroll draft component flags', () => {
  test('SSF uses only ssf-applicable earnings, TDS skips non-taxable pay and DEDUCTION reduces net', () => {
    const draft = build(
      [
        { componentCode: 'BASIC', kind: 'EARNING', amount: 60000, isTaxable: true, isSsfApplicable: true },
        { componentCode: 'HRA', kind: 'EARNING', amount: 30000, isTaxable: true, isSsfApplicable: false },
        { componentCode: 'MEAL', kind: 'EARNING', amount: 10000, isTaxable: false, isSsfApplicable: false },
        { componentCode: 'PF', kind: 'DEDUCTION', amount: 5000 },
      ],
      true
    );
    const line = draft.lines[0];
    assert.equal(line.gross, 100000);
    assert.equal(line.ssf, 6000, '10% of BASIC only, not HRA or the non-taxable meal allowance');
    assert.equal(line.employerSsf, 12000);
    assert.equal(line.tds, 0, 'SSF-eligible pay carries no separate TDS');
    assert.equal(line.otherDeduction, 5000);
    assert.equal(line.net, 89000);
    assert.equal(draft.totals.otherDeduction, 5000);
  });

  test('non-taxable earnings are excluded from the annualised TDS base', () => {
    const draft = build(
      [
        { componentCode: 'BASIC', kind: 'EARNING', amount: 100000, isTaxable: true, isSsfApplicable: false },
        { componentCode: 'REIMB', kind: 'EARNING', amount: 10000, isTaxable: false, isSsfApplicable: false },
      ],
      false
    );
    const line = draft.lines[0];
    assert.equal(line.gross, 110000);
    // Taxable recurring income is 100,000. Annualised: 1,200,000.
    // 600,000 × 5% = 30,000; 600,000 × 10% = 60,000; total 90,000 / 12 = 7,500.
    assert.equal(line.tds, 7500);
    assert.equal(line.net, 102500);

    const tdsOff = build(
      [
        { componentCode: 'BASIC', kind: 'EARNING', amount: 100000, isTaxable: true, isSsfApplicable: false },
        { componentCode: 'REIMB', kind: 'EARNING', amount: 10000, isTaxable: false, isSsfApplicable: false },
      ],
      false,
      false
    );
    assert.equal(tdsOff.lines[0].tds, 0, 'TDS not applicable carries no TDS');
    assert.equal(tdsOff.lines[0].net, 110000);
  });
});

describe('payroll draft year-to-date TDS and taxable snapshot', () => {
  test('year-to-date fields reach the statutory calculation and the line stores its taxable base', () => {
    const draft = buildPayrollDraft({
      periodKey: '2026-01',
      inputs: [
        {
          employeeId: 'emp-ytd-1',
          employeeCode: 'YTD-1',
          employeeName: 'YTD Employee',
          branchId: 'br-1',
          payableDays: 30,
          lopDays: 0,
          overtimeHours: 0,
          ytdTaxable: 300000,
          ytdTds: 6000,
        },
      ],
      structures: new Map([
        [
          'emp-ytd-1',
          {
            id: 'sal-ytd-1',
            employeeId: 'emp-ytd-1',
            ssfEligible: false,
            tdsApplicable: true,
            overtimeRate: 0,
            components: [
              { componentCode: 'BASIC', kind: 'EARNING', amount: 91866.67, isTaxable: true },
            ],
          },
        ],
      ]),
      config: {
        id: 'cfg-ytd',
        fiscalYearCode: '2083-84',
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
        periodIndex: 7,
        periodsInYear: 12,
      },
    });
    const line = draft.lines[0];
    assert.equal(line.tds, 8186.67, 'the raised salary catches up six low months');
    assert.equal(line.taxableAmount, 91866.67);
    assert.equal(line.net, 91866.67 - 8186.67);
  });

  test('off-cycle bonus uses the same year-to-date true-up', () => {
    const draft = buildOffCycleDraft({
      periodKey: '2026-01',
      inputs: [
        {
          employeeId: 'emp-ytd-2',
          employeeCode: 'YTD-2',
          employeeName: 'Off Cycle YTD',
          ssfEligible: false,
          tdsApplicable: true,
          bonus: 100000,
          arrears: 0,
          ytdTaxable: 550000,
          ytdTds: 40000,
        },
      ],
      config: {
        id: 'cfg-ytd',
        fiscalYearCode: '2083-84',
        employeeSsfPercent: 10,
        employerSsfPercent: 20,
        slabs: SLABS,
        periodIndex: 7,
        periodsInYear: 12,
      },
    });
    const line = draft.lines[0];
    // Projected recurring income is the 550,000 already earned (annual tax
    // 27,500); the one-off 100,000 lifts it to 650,000 (tax 35,000), so the
    // marginal tax is 7,500.
    assert.equal(line.tds, 7500);
    assert.equal(line.taxableAmount, 100000);
  });
});

describe('payroll rules engine draft calculations', () => {
  const components = [
    { componentCode: 'BASIC', kind: 'EARNING', amount: 30000, isTaxable: true, isSsfApplicable: false },
  ];
  const config = {
    id: 'cfg-rule',
    fiscalYearCode: '2082-83',
    employeeSsfPercent: 10,
    employerSsfPercent: 20,
    slabs: SLABS,
  };
  const structure = {
    id: 'sal-rule-1',
    employeeId: 'emp-rule-1',
    ssfEligible: false,
    overtimeRate: 100,
    components,
  };
  const input = (lopDays: number, overtimeHours: number) => ({
    periodKey: '2026-01',
    inputs: [
      {
        employeeId: 'emp-rule-1',
        employeeCode: 'RULE-1',
        employeeName: 'Rule Employee',
        branchId: 'br-1',
        payableDays: 31,
        lopDays,
        overtimeHours,
      },
    ],
    structures: new Map([['emp-rule-1', structure]]),
    config,
  });

  test('works on FIXED_30 and WORKING_DAYS proration and applies the overtime policy', () => {
    const fixed = buildPayrollDraft({
      ...input(15, 8),
      rules: {
        prorationBasis: 'FIXED_30',
        overtimeEnabled: true,
        overtimeMultiplier: 2,
        overtimeCapHours: 5,
      },
    });
    const fixedLine = fixed.lines[0];
    assert.equal(fixedLine.lopDeduction, 15000, '30,000 × 15 / 30, not the 31 calendar days');
    assert.equal(fixedLine.overtimeHours, 5, 'capped at 5 hours');
    assert.equal(fixedLine.overtimeAmount, 1000, '5h × 100 × multiplier 2');
    assert.equal(fixedLine.gross, 16000);

    const working = buildPayrollDraft({
      ...input(11, 8),
      rules: {
        prorationBasis: 'WORKING_DAYS',
        workingDaysInPeriod: 22,
        overtimeEnabled: false,
        overtimeMultiplier: 2,
        overtimeCapHours: 5,
      },
    });
    const workingLine = working.lines[0];
    assert.equal(workingLine.lopDeduction, 15000, '30,000 × 11 / 22 working days');
    assert.equal(workingLine.overtimeHours, 0, 'disabled overtime pays nothing');
    assert.equal(workingLine.overtimeAmount, 0);
    assert.equal(workingLine.gross, 15000);

    const uncapped = buildPayrollDraft({
      ...input(0, 8),
      rules: {
        prorationBasis: 'CALENDAR_DAYS',
        overtimeEnabled: true,
        overtimeMultiplier: 1.5,
        overtimeCapHours: null,
      },
    });
    const uncappedLine = uncapped.lines[0];
    assert.equal(uncappedLine.overtimeHours, 8);
    assert.equal(uncappedLine.overtimeAmount, 1200);
    assert.equal(uncappedLine.gross, 31200);
  });

  test('off-cycle draft pays only bonus and arrears with no SSF base', () => {
    const draft = buildOffCycleDraft({
      periodKey: '2026-01',
      inputs: [
        {
          employeeId: 'emp-oc-1',
          employeeCode: 'OC-1',
          employeeName: 'Off Cycle One',
          ssfEligible: false,
          bonus: 10000,
          arrears: 5000,
        },
        {
          employeeId: 'emp-oc-2',
          employeeCode: 'OC-2',
          employeeName: 'Off Cycle Two',
          ssfEligible: true,
          bonus: 4000,
          arrears: 0,
        },
      ],
      config,
    });
    const first = draft.lines[0];
    assert.equal(first.basicAmount, 0);
    assert.equal(first.lopDays, 0);
    assert.equal(first.incentive, 10000);
    assert.equal(first.arrears, 5000);
    assert.equal(first.gross, 15000);
    assert.equal(first.ssf, 0);
    assert.equal(first.employerSsf, 0);
    assert.ok(first.tds > 0, 'non-SSF one-off earnings carry TDS');
    assert.equal(first.net, Math.round((15000 - first.tds) * 100) / 100);

    const second = draft.lines[1];
    assert.equal(second.gross, 4000);
    assert.equal(second.ssf, 0);
    assert.equal(second.tds, 0);
    assert.equal(second.net, 4000);

    assert.equal(draft.totals.gross, 19000);
    assert.equal(draft.totals.incentive, 14000);
    assert.equal(draft.totals.arrears, 5000);

    const offNoTds = buildOffCycleDraft({
      periodKey: '2026-01',
      inputs: [
        {
          employeeId: 'emp-oc-3',
          employeeCode: 'OC-3',
          employeeName: 'Off Cycle Three',
          ssfEligible: false,
          tdsApplicable: false,
          bonus: 10000,
          arrears: 0,
        },
      ],
      config,
    });
    assert.equal(offNoTds.lines[0].tds, 0, 'off-cycle TDS follows the TDS-applicable flag');
    assert.equal(offNoTds.lines[0].net, 10000);
  });
});
