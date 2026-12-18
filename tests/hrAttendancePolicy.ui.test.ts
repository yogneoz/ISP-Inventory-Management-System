/**
 * P2-5 attendance policy and regularization UI — Attendance & Leave screen.
 *
 * Direct mount with stubbed API: the attendance table shows derived policy
 * minutes, Regularize opens the request form with the row values and sends the
 * request payload, and the Regularizations tab approves or rejects a pending
 * request.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { AttendanceLeave } from '../client/src/features/hr/AttendanceLeave';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';
import { mountTree } from './harness/mount';

const employees = [
  { id: 'ap-ui-emp-1', employeeCode: 'AP-UI-1', name: 'Policy One', branchId: 'WH001', isActive: true },
] as any[];

const shifts = [
  {
    id: 'ap-ui-shift-1',
    code: 'DAY',
    name: 'Day Shift',
    startTime: '09:00',
    endTime: '17:00',
    graceMinutes: 10,
    isActive: true,
    isDemo: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
] as any[];

const attendance = [
  {
    id: 'ap-ui-att-1',
    employeeId: 'ap-ui-emp-1',
    employeeCode: 'AP-UI-1',
    employeeName: 'Policy One',
    branchId: 'WH001',
    attendanceDateAD: '2027-05-03',
    attendanceDateBS: null,
    shiftId: 'ap-ui-shift-1',
    shiftCode: 'DAY',
    shiftName: 'Day Shift',
    status: 'PRESENT',
    checkInTime: '09:15',
    checkOutTime: '17:30',
    overtimeHours: 0,
    notes: null,
    source: 'MANUAL',
    recordedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lateMinutes: 5,
    earlyMinutes: 0,
    undertimeMinutes: 0,
    overtimeMinutes: 20,
  },
] as any[];

const regularizations = [
  {
    id: 'ap-ui-reg-1',
    branchId: 'WH001',
    branchName: 'Head Office',
    employeeId: 'ap-ui-emp-1',
    employeeCode: 'AP-UI-1',
    employeeName: 'Policy One',
    attendanceDateAD: '2027-05-06',
    attendanceDateBS: null,
    requestedStatus: 'PRESENT',
    requestedShiftId: 'ap-ui-shift-1',
    requestedShiftCode: 'DAY',
    requestedShiftName: 'Day Shift',
    requestedCheckInTime: '09:00',
    requestedCheckOutTime: '17:00',
    requestedOvertimeHours: 0,
    reason: 'Missed punch',
    status: 'PENDING',
    reviewedBy: null,
    reviewedAt: null,
    reviewNotes: null,
    createdBy: 'ap-admin@example.com',
    updatedBy: 'ap-admin@example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
] as any[];

const settle = async (rounds = 3): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const bodyText = (): string => document.body.textContent || '';

const buttonByText = (label: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll('button')).find(
    (button) => (button.textContent || '').trim() === label
  ) as HTMLButtonElement | undefined;

const click = async (element: HTMLElement): Promise<void> => {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
};

const typeInto = async (input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const fieldInput = (labelText: string): any => {
  const label = Array.from(document.querySelectorAll('label')).find((node) =>
    (node.textContent || '').includes(labelText)
  );
  assert.ok(label, `field label not found: ${labelText}`);
  const input = label!.querySelector('input, select, textarea');
  assert.ok(input, `input not found in label: ${labelText}`);
  return input;
};

const baseStubs = (overrides: Record<string, (...args: any[]) => Promise<any>> = {}) => ({
  getHrAttendance: async () => attendance,
  getHrShifts: async () => shifts,
  getHrLeaveTypes: async () => [],
  getHrHolidays: async () => [],
  getEmployees: async () => employees,
  getHrLeaveRequests: async () => [],
  getHrLeaveBalances: async () => [],
  getHrLeaveDelegations: async () => [],
  getHrPayrollInputs: async () => [],
  getHrAttendanceRegularizations: async () => regularizations,
  ...overrides,
});

const mountScreen = () =>
  mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(
        BootstrapDataProvider,
        { initial: { branches: [{ id: 'WH001', name: 'Head Office' } as any] } },
        createElement(AttendanceLeave, {
          currentUser: smokeUser,
          dateMode: 'AD',
        })
      )
    )
  );

test('attendance rows show policy minutes and Regularize sends the corrected day', async () => {
  const created: any[] = [];
  const restore = installApiStubs(
    baseStubs({
      createHrAttendanceRegularization: async (input: any) => {
        created.push(input);
        return { ...regularizations[0], ...input, id: 'ap-ui-reg-new' };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Daily Attendance') !== undefined));
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('L 5 · E 0 · U 0 · OT 20')),
      'derived policy minutes must show in the attendance table'
    );
    assert.ok(buttonByText('Regularize') !== undefined);
    await click(buttonByText('Regularize')!);
    await settle();
    assert.match(bodyText(), /Request attendance regularization/);
    assert.equal(fieldInput('Employee *').value, 'ap-ui-emp-1');
    assert.equal(fieldInput('Date *').value, '2027-05-03');
    assert.equal(fieldInput('Requested check in').value, '09:15');
    assert.equal(fieldInput('Requested check out').value, '17:30');
    await typeInto(fieldInput('Reason *'), 'Missed punch');
    await click(buttonByText('Submit regularization')!);
    await settle();
    assert.equal(created.length, 1, 'the regularization form submits once');
    assert.equal(created[0].employeeId, 'ap-ui-emp-1');
    assert.equal(created[0].attendanceDateAD, '2027-05-03');
    assert.equal(created[0].requestedStatus, 'PRESENT');
    assert.equal(created[0].requestedShiftId, 'ap-ui-shift-1');
    assert.equal(created[0].requestedCheckInTime, '09:15');
    assert.equal(created[0].requestedCheckOutTime, '17:30');
    assert.equal(created[0].requestedOvertimeHours, 0);
    assert.equal(created[0].reason, 'Missed punch');
  } finally {
    tree.unmount();
    restore();
  }
});

test('Regularizations tab approves and rejects pending requests', async () => {
  const approved: string[] = [];
  const rejected: string[] = [];
  const restore = installApiStubs(
    baseStubs({
      approveHrAttendanceRegularization: async (id: string) => {
        approved.push(id);
        return { ...regularizations[0], status: 'APPROVED', reviewedBy: 'ap-manager@example.com' };
      },
      rejectHrAttendanceRegularization: async (id: string) => {
        rejected.push(id);
        return { ...regularizations[0], status: 'REJECTED', reviewedBy: 'ap-manager@example.com' };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Regularizations') !== undefined));
    await click(buttonByText('Regularizations')!);
    await settle();
    const text = tree.container.textContent || '';
    assert.match(text, /Policy One/);
    assert.match(text, /Missed punch/);
    assert.match(text, /PENDING/);
    assert.ok(buttonByText('New Regularization') !== undefined);
    await click(buttonByText('Approve')!);
    await settle();
    assert.deepEqual(approved, ['ap-ui-reg-1']);
    await click(buttonByText('Reject')!);
    await settle();
    assert.deepEqual(rejected, ['ap-ui-reg-1']);
  } finally {
    tree.unmount();
    restore();
  }
});
