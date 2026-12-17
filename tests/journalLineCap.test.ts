/**
 * The journal line cap must hold the widest payroll batch.
 *
 * A posted run writes one salary-cost debit plus, per employee, TDS, employee
 * SSF, employer SSF, advance recovery, loan recovery, fixed deduction and net
 * payable — seven credits. A run splits into batches of up to 190 employees, so
 * one batch journal worst case is 1 + 7×190 = 1331 lines.
 *
 * When employer SSF became a posted credit the cap was still 1000 (sized for
 * five credits per employee), so a large run would have been refused at posting
 * time with "a journal can hold at most 1000 lines". This test pins the
 * arithmetic that keeps the two limits in step, and checks that splitting a
 * run with many cost centres still keeps every batch under the cap.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_JOURNAL_LINES } from '../server/src/services/accounting.service';
import {
  PAYROLL_JOURNAL_BATCH_MAX_EMPLOYEES,
  splitPayrollRunLines,
  type PayrollPostingLine,
} from '../server/src/services/payrollPosting.service';

/** Debit line + seven credit lines per employee. */
const LINES_PER_EMPLOYEE = 7;

describe('journal line cap', () => {
  test('a full payroll batch fits inside the cap', () => {
    const worstCase = 1 + LINES_PER_EMPLOYEE * PAYROLL_JOURNAL_BATCH_MAX_EMPLOYEES;
    assert.equal(worstCase, 1331);
    assert.ok(
      worstCase <= MAX_JOURNAL_LINES,
      `a full batch needs ${worstCase} lines but the journal cap is ${MAX_JOURNAL_LINES}`
    );
  });

  test('a run over 190 employees splits into batches that stay inside the cap', () => {
    const line = (index: number, distinctCenter: boolean): PayrollPostingLine => ({
      employeeId: `emp-${index}`,
      employeeCode: `E-${index}`,
      employeeName: `Employee ${index}`,
      gross: 1000,
      tds: 100,
      ssf: 100,
      employerSsf: 200,
      advance: 50,
      loan: 50,
      otherDeduction: 50,
      net: 650,
      costCenterId: distinctCenter ? `cc-${index}` : 'cc-common',
    });

    const shared = splitPayrollRunLines(Array.from({ length: 195 }, (_, i) => line(i, false)));
    assert.deepEqual(shared.map((batch) => batch.length), [190, 5]);

    // Every employee with a unique centre adds one debit leg as well as seven
    // credits, so the builder closes each batch earlier to respect the cap.
    const distinct = splitPayrollRunLines(Array.from({ length: 195 }, (_, i) => line(i, true)));
    assert.ok(distinct.length >= 2);
    assert.equal(distinct.reduce((sum, batch) => sum + batch.length, 0), 195);
    assert.ok(distinct.every((batch) => batch.length <= PAYROLL_JOURNAL_BATCH_MAX_EMPLOYEES));
    assert.ok(
      distinct.every((batch) => batch.length * (LINES_PER_EMPLOYEE + 1) <= MAX_JOURNAL_LINES),
      'each batch keeps its debit plus seven credits under the journal cap'
    );
  });
});
