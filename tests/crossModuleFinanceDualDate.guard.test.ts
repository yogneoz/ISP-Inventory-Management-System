/**
 * Finance dual-date controls — every Finance date-range screen uses the shared
 * period hook/picker/field instead of a raw AD-only control.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('finance dual-date controls', () => {
  test('cash book and aging pass the shared calendar scope into useAccountingScope', () => {
    for (const file of [
      'client/src/features/finance/CashBookRegister.tsx',
      'client/src/features/finance/AgingRegister.tsx',
    ]) {
      const src = read(file);
      assert.match(src, /useAccountingCalendarScope\(/, `${file} reads the session calendar scope`);
      assert.match(src, /\.\.\.calendarScope|useAccountingCalendarScope\(\)/, `${file} forwards the scope into useAccountingScope`);
    }
  });

  test('customer and vendor ledgers use the shared period filter and BS picker', () => {
    for (const file of [
      'client/src/features/finance/CustomerLedger.tsx',
      'client/src/features/finance/VendorLedger.tsx',
    ]) {
      const src = read(file);
      assert.match(src, /useRegisterPeriodFilter\(/, `${file} uses the shared period hook`);
      assert.match(src, /period=\{period\}/, `${file} hands the period to the shared ledger picker`);
      assert.match(src, /periodSelectionParams\(/, `${file} sends canonical period params`);
      assert.match(src, /windowLabel/, `${file} shows the resolved window label`);
    }
    const ledger = read('client/src/components/common/LedgerView.tsx');
    assert.match(ledger, /BSPeriodPicker|BsPeriodPicker/, 'LedgerView renders the BS picker');
    assert.match(ledger, /period\.draft/, 'LedgerView binds the effective period draft');
  });

  test('employee ledger, subledgers, lenders and TDS worklist use shared period controls', () => {
    for (const file of [
      'client/src/features/finance/EmployeeLedger.tsx',
      'client/src/features/finance/SubledgersManagement.tsx',
      'client/src/features/finance/LendersManagement.tsx',
      'client/src/components/accounting/LenderTdsWorklist.tsx',
    ]) {
      const src = read(file);
      assert.match(src, /useRegisterPeriodFilter\(/, `${file} uses the shared period hook`);
      assert.match(src, /BsPeriodPicker/, `${file} renders the BS picker`);
      assert.match(src, /periodSelectionParams\(/, `${file} sends canonical period params`);
    }
  });

  test('daily cash close and invoice analysis use shared date controls', () => {
    const daily = read('client/src/features/finance/DailyCashClose.tsx');
    assert.match(daily, /DateField/, 'DailyCashClose uses the shared DateField');
    assert.match(daily, /mode=\{dateMode\}/, 'DailyCashClose follows the session calendar');

    const analysis = read('client/src/features/finance/InvoiceAnalysisRegister.tsx');
    assert.match(analysis, /PeriodRangeField/, 'InvoiceAnalysisRegister uses the shared PeriodRangeField');
    assert.match(analysis, /compareFrom/, 'comparison keeps compareFrom');
    assert.match(analysis, /compareTo/, 'comparison keeps compareTo');
  });
});
