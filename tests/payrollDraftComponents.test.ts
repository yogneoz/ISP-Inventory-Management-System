/**
 * Payroll draft respects salary-component flags.
 *
 * `isSsfApplicable` picks the SSF contribution base, `isTaxable` removes
 * non-taxable earnings from the TDS base, and fixed DEDUCTION components are
 * withheld from net pay and snapshotted on the line.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPayrollDraft } from '../server/src/services/payrollDraft.service';

const SLABS = [
  { lowerBound: 0, upperBound: 50000, ratePercent: 5 },
  { lowerBound: 50000, upperBound: 100000, ratePercent: 10 },
  { lowerBound: 100000, upperBound: null, ratePercent: 20 },
];

function build(components: any[], ssfEligible: boolean) {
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
    maxEmployees: 190,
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
  });
});
