/**
 * P2-1 leave policy engine UI — Attendance & Leave screen.
 *
 * Direct mount against the real component with stubbed API reads/writes:
 * policy fields on the leave type form, half-day controls on the request form,
 * the Leave Policy tab (accrual, carry-forward, delegations), the new balance
 * columns, and the encashment modal. Each interaction checks the payload the
 * screen sends, not only that the control renders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { AttendanceLeave } from '../client/src/features/hr/AttendanceLeave';
import { api } from '../client/src/services/api';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';
import { mountTree } from './harness/mount';

const employees = [
  { id: 'lp-ui-emp-1', employeeCode: 'LP-UI-1', name: 'Manager One', branchId: 'WH001', isActive: true },
  { id: 'lp-ui-emp-2', employeeCode: 'LP-UI-2', name: 'Delegate One', branchId: 'WH001', isActive: true },
] as any[];

const leaveTypes = [
  {
    id: 'lp-ui-type-wd',
    code: 'LP-WD',
    name: 'Working Day Leave',
    annualQuotaDays: 10,
    isPaid: true,
    isActive: true,
    accrualMethod: 'ANNUAL',
    accrualDaysPerMonth: 0,
    carryForwardEnabled: true,
    maxCarryForwardDays: 5,
    carryForwardExpiryMonth: 3,
    halfDayAllowed: true,
    workingDaysOnly: true,
    isCompOff: false,
    encashable: true,
    isDemo: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'lp-ui-type-plain',
    code: 'LP-PLAIN',
    name: 'Plain Leave',
    annualQuotaDays: 8,
    isPaid: true,
    isActive: true,
    accrualMethod: 'ANNUAL',
    accrualDaysPerMonth: 0,
    carryForwardEnabled: false,
    maxCarryForwardDays: 0,
    carryForwardExpiryMonth: null,
    halfDayAllowed: false,
    workingDaysOnly: false,
    isCompOff: false,
    encashable: false,
    isDemo: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
] as any[];

const balances = [
  {
    id: 'lp-ui-bal-1',
    employeeId: 'lp-ui-emp-1',
    employeeCode: 'LP-UI-1',
    employeeName: 'Manager One',
    branchId: 'WH001',
    branchName: 'Head Office',
    leaveTypeId: 'lp-ui-type-wd',
    leaveTypeCode: 'LP-WD',
    leaveTypeName: 'Working Day Leave',
    leaveTypePaid: true,
    leaveTypeEncashable: true,
    leaveTypeCompOff: false,
    leaveTypeHalfDayAllowed: true,
    leaveTypeWorkingDaysOnly: true,
    balanceYear: 2026,
    entitlementDays: 10,
    adjustmentDays: 1,
    accruedDays: 13.5,
    carriedForwardDays: 5,
    carryForwardExpiryDate: '2027-03-31',
    expiredCarriedForwardDays: 1,
    compOffEarnedDays: 2,
    encashedDays: 4,
    usedDays: 3.5,
    remainingDays: 13,
    notes: 'Policy balance',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
] as any[];

const requests = [
  {
    id: 'lp-ui-req-1',
    requestNo: 'LR-2026-ABC123',
    employeeId: 'lp-ui-emp-1',
    employeeCode: 'LP-UI-1',
    employeeName: 'Manager One',
    branchId: 'WH001',
    branchName: 'Head Office',
    leaveTypeId: 'lp-ui-type-wd',
    leaveTypeCode: 'LP-WD',
    leaveTypeName: 'Working Day Leave',
    startDateAD: '2026-03-02',
    endDateAD: '2026-03-08',
    startDateBS: '2026-03-02 BS',
    endDateBS: '2026-03-08 BS',
    daysCount: 3.5,
    startHalfDay: true,
    endHalfDay: false,
    reason: 'Family event',
    status: 'PENDING',
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdBy: 'lp-admin@example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
] as any[];

const delegations = [
  {
    id: 'lp-ui-del-1',
    branchId: 'WH001',
    branchName: 'Head Office',
    delegatorEmployeeId: 'lp-ui-emp-1',
    delegatorEmployeeCode: 'LP-UI-1',
    delegatorEmployeeName: 'Manager One',
    delegateEmployeeId: 'lp-ui-emp-2',
    delegateEmployeeCode: 'LP-UI-2',
    delegateEmployeeName: 'Delegate One',
    startDateAD: '2026-01-01',
    endDateAD: '2026-12-31',
    isActive: true,
    notes: 'Leave coverage',
    createdBy: 'lp-admin@example.com',
    updatedBy: 'lp-admin@example.com',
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

const choose = async (select: HTMLSelectElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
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
  getHrAttendance: async () => [],
  getHrAttendanceRegularizations: async () => [],
  getHrShifts: async () => [],
  getHrLeaveTypes: async () => leaveTypes,
  getHrHolidays: async () => [],
  getEmployees: async () => employees,
  getHrLeaveRequests: async () => requests,
  getHrLeaveBalances: async () => balances,
  getHrLeaveDelegations: async () => delegations,
  getHrPayrollInputs: async () => [],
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

test('attendance screen shows policy tabs and the leave type policy summary', async () => {
  const restore = installApiStubs(baseStubs());
  const tree = mountScreen();
  try {
    assert.ok(
      await settleUntil(() => buttonByText('Leave Types') !== undefined),
      'the attendance screen tabs must render'
    );
    assert.ok(
      await settleUntil(() => buttonByText('Leave Policy') !== undefined),
      'the Leave Policy tab must render'
    );
    assert.ok(buttonByText('Payroll Inputs') !== undefined);
    await click(buttonByText('Leave Types')!);
    await settle();
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Working Day Leave')),
      'leave types must load'
    );
    const text = tree.container.textContent || '';
    assert.match(text, /Carry 5\.0d · expires month 3 · Half-day · Working days only · Encashable/);
    assert.match(text, /Plain Leave/);
  } finally {
    tree.unmount();
    restore();
  }
});

test('leave type form sends the full policy shape', async () => {
  const created: any[] = [];
  const restore = installApiStubs(
    baseStubs({
      createHrLeaveType: async (input: any) => {
        created.push(input);
        return { ...leaveTypes[0], ...input, id: 'lp-ui-type-new' };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Leave Types') !== undefined));
    await click(buttonByText('Leave Types')!);
    await settle();
    assert.ok(await settleUntil(() => buttonByText('Add Leave Type') !== undefined));
    assert.match(bodyText(), /Carry 5\.0d · expires month 3/);
    await click(buttonByText('Add Leave Type')!);
    await settle();
    assert.match(bodyText(), /Accrual method/);
    assert.match(bodyText(), /Count working days only/);
    assert.match(bodyText(), /Carry forward unused days/);
    await typeInto(fieldInput('Name *'), 'Policy Leave UI');
    await choose(fieldInput('Accrual method'), 'MONTHLY');
    await settle();
    await typeInto(fieldInput('Accrual days per month'), '1.5');
    await click(fieldInput('Half days allowed'));
    await click(fieldInput('Allow encashment'));
    await click(fieldInput('Carry forward unused days'));
    await settle();
    await typeInto(fieldInput('Max carry-forward days'), '5');
    await choose(fieldInput('Expiry month'), '3');
    await click(buttonByText('Add leave type')!);
    await settle();
    assert.equal(created.length, 1, 'the form submits once');
    const payload = created[0];
    assert.equal(payload.name, 'Policy Leave UI');
    assert.equal(payload.accrualMethod, 'MONTHLY');
    assert.equal(payload.accrualDaysPerMonth, 1.5);
    assert.equal(payload.halfDayAllowed, true);
    assert.equal(payload.encashable, true);
    assert.equal(payload.carryForwardEnabled, true);
    assert.equal(payload.maxCarryForwardDays, 5);
    assert.equal(payload.carryForwardExpiryMonth, 3);
    assert.equal(payload.workingDaysOnly, false);
    assert.equal(payload.isCompOff, false);
  } finally {
    tree.unmount();
    restore();
  }
});

test('leave request form offers half-day flags only when the type allows them', async () => {
  const created: any[] = [];
  const restore = installApiStubs(
    baseStubs({
      createHrLeaveRequest: async (input: any) => {
        created.push(input);
        return requests[0];
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Leave Requests') !== undefined));
    await click(buttonByText('Leave Requests')!);
    await settle();
    assert.match(bodyText(), /Start half day/);
    assert.ok(await settleUntil(() => buttonByText('New Request') !== undefined));
    await click(buttonByText('New Request')!);
    await settle();
    assert.match(bodyText(), /Start day is a half day/);

    await choose(fieldInput('Leave type *'), 'lp-ui-type-plain');
    await settle();
    assert.equal(fieldInput('Start day is a half day').disabled, true, 'plain type refuses half days');
    assert.match(bodyText(), /does not allow half days/);

    await choose(fieldInput('Leave type *'), 'lp-ui-type-wd');
    await settle();
    assert.equal(fieldInput('Start day is a half day').disabled, false);
    assert.match(bodyText(), /counts working days only/i);
    await typeInto(fieldInput('Start date *'), '2026-03-02');
    await typeInto(fieldInput('End date *'), '2026-03-08');
    await click(fieldInput('Start day is a half day'));
    await click(fieldInput('Reason'));
    await typeInto(fieldInput('Reason'), 'Family event');
    await click(buttonByText('Submit request')!);
    await settle();
    assert.equal(created.length, 1, 'the request form submits once');
    assert.equal(created[0].leaveTypeId, 'lp-ui-type-wd');
    assert.equal(created[0].startDateAD, '2026-03-02');
    assert.equal(created[0].endDateAD, '2026-03-08');
    assert.equal(created[0].startHalfDay, true);
    assert.equal(created[0].endHalfDay, false);
    assert.equal(created[0].reason, 'Family event');
  } finally {
    tree.unmount();
    restore();
  }
});

test('Leave Policy tab runs accrual, carry-forward and delegation actions', async () => {
  const currentYear = new Date().getFullYear();
  const currentMonth = new Date().getMonth() + 1;
  const accrualCalls: any[] = [];
  const carryCalls: any[] = [];
  const delegationCalls: any[] = [];
  const patchCalls: any[] = [];
  const restore = installApiStubs(
    baseStubs({
      runHrLeaveAccrual: async (input: any) => {
        accrualCalls.push(input);
        return { year: input.year, month: input.month, updated: 3 };
      },
      runHrLeaveCarryForward: async (input: any) => {
        carryCalls.push(input);
        return { fromYear: input.fromYear, toYear: input.fromYear + 1, carried: 1, totalDays: 5 };
      },
      createHrLeaveDelegation: async (input: any) => {
        delegationCalls.push(input);
        return { ...delegations[0], ...input, id: 'lp-ui-del-new' };
      },
      updateHrLeaveDelegation: async (id: string, patch: any) => {
        patchCalls.push({ id, patch });
        return { ...delegations[0], isActive: false };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => (tree.container.textContent || '').includes('Leave Policy')));
    const policyTab = Array.from(tree.container.querySelectorAll('button')).find((button) =>
      (button.textContent || '').trim() === 'Leave Policy'
    ) as HTMLButtonElement;
    await click(policyTab);
    await settle();
    const text = tree.container.textContent || '';
    assert.match(text, /Monthly accrual run/);
    assert.match(text, /Year-end carry-forward/);
    assert.match(text, /Manager One/);
    assert.match(text, /Delegate One/);
    assert.match(text, /Active/);

    await click(buttonByText('Run accrual')!);
    await settle();
    assert.equal(accrualCalls.length, 1);
    assert.equal(accrualCalls[0].year, currentYear);
    assert.equal(accrualCalls[0].month, currentMonth);
    assert.equal(accrualCalls[0].branchId, undefined);
    assert.match(
      bodyText(),
      new RegExp(
        `Accrual updated 3 balance row\\(s\\) for ${currentYear}-${String(currentMonth).padStart(2, '0')}`
      )
    );
    await click(buttonByText('OK')!);
    await settle();

    await click(buttonByText('Run carry-forward')!);
    await settle();
    assert.equal(carryCalls.length, 1);
    assert.equal(carryCalls[0].fromYear, currentYear - 1);
    assert.match(
      bodyText(),
      new RegExp(
        `Carry-forward ${currentYear - 1} → ${currentYear}: 1 balance row\\(s\\), 5 day\\(s\\)`
      )
    );
    await click(buttonByText('OK')!);
    await settle();

    await choose(fieldInput('Delegator *'), 'lp-ui-emp-1');
    await choose(fieldInput('Delegate *'), 'lp-ui-emp-2');
    await typeInto(fieldInput('Notes'), 'Coverage');
    await click(buttonByText('Add')!);
    await settle();
    assert.equal(delegationCalls.length, 1);
    assert.equal(delegationCalls[0].delegatorEmployeeId, 'lp-ui-emp-1');
    assert.equal(delegationCalls[0].delegateEmployeeId, 'lp-ui-emp-2');
    assert.equal(delegationCalls[0].notes, 'Coverage');

    await click(buttonByText('Deactivate')!);
    await settle();
    assert.equal(patchCalls.length, 1);
    assert.equal(patchCalls[0].id, 'lp-ui-del-1');
    assert.deepEqual(patchCalls[0].patch, { isActive: false });
  } finally {
    tree.unmount();
    restore();
  }
});

test('balances show accrued, carried, expired and encashment spends days', async () => {
  const encashed: any[] = [];
  const restore = installApiStubs(
    baseStubs({
      createHrLeaveEncashment: async (input: any) => {
        encashed.push(input);
        return { id: 'lp-ui-enc-1', ...input };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Leave Balances') !== undefined));
    await click(buttonByText('Leave Balances')!);
    await settle();
    const text = tree.container.textContent || '';
    assert.match(text, /Accrued/);
    assert.match(text, /Carried/);
    assert.match(text, /Comp-off/);
    assert.match(text, /Encashed/);
    assert.match(text, /expires 2027-03-31/);
    assert.match(text, /1\.0 expired/);
    assert.match(text, /13\.5/);
    assert.match(text, /Policy balance/);
    assert.ok(await settleUntil(() => buttonByText('Encash') !== undefined));
    await click(buttonByText('Encash')!);
    await settle();
    assert.match(bodyText(), /Encash leave balance/);
    assert.match(bodyText(), /13\.0 day\(s\) remaining/);
    await typeInto(fieldInput('Days to encash *'), '2');
    await typeInto(fieldInput('Notes'), 'Annual encashment');
    await click(buttonByText('Encash days')!);
    await settle();
    assert.equal(encashed.length, 1);
    assert.equal(encashed[0].employeeId, 'lp-ui-emp-1');
    assert.equal(encashed[0].leaveTypeId, 'lp-ui-type-wd');
    assert.equal(encashed[0].encashYear, 2026);
    assert.equal(encashed[0].days, 2);
    assert.equal(encashed[0].notes, 'Annual encashment');
  } finally {
    tree.unmount();
    restore();
  }
});
