/**
 * HR dual-date controls — every HR date-range screen uses the shared period
 * hook/picker/field instead of local AD-only state or UTC defaults.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('HR dual-date controls', () => {
  test('attendance and leave use the shared period filter, BS picker and local today', () => {
    const src = read('client/src/features/hr/AttendanceLeave.tsx');
    assert.match(src, /useRegisterPeriodFilter\(/);
    assert.match(src, /BsPeriodPicker/);
    assert.match(src, /PeriodRangeField/);
    assert.match(src, /periodSelectionParams\(/);
    assert.match(src, /localTodayAD/);
    assert.match(src, /period\.pickerSelection/);
    assert.match(src, /Attendance range from/);
    assert.match(src, /Attendance range to/);
  });

  test('HR reports use the shared period controls and window label', () => {
    const src = read('client/src/features/hr/HrReports.tsx');
    assert.match(src, /useRegisterPeriodFilter\(/);
    assert.match(src, /BsPeriodPicker/);
    assert.match(src, /PeriodRangeField/);
    assert.match(src, /periodSelectionParams\(/);
    assert.match(src, /windowLabel/);
    assert.doesNotMatch(src, /hr-report-period/, 'the old hard-coded AD preset dropdown is gone');
    assert.doesNotMatch(src, /todayUTC|toISOString\(\)\.slice/, 'no UTC day default');
  });

  test('branch transfer history uses the shared period controls and resolved window', () => {
    const src = read('client/src/features/hr/EmployeeBranchTransfersDialog.tsx');
    assert.match(src, /useRegisterPeriodFilter\(/);
    assert.match(src, /BsPeriodPicker/);
    assert.match(src, /PeriodRangeField/);
    assert.match(src, /periodSelectionParams\(/);
    assert.match(src, /windowLabel/);
    assert.match(src, /Transfer history from/);
    assert.match(src, /Transfer history to/);
  });
});
