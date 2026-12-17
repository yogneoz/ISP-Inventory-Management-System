/**
 * P2-2 payroll rules UI — Payroll screen.
 *
 * Direct mount against the real component with stubbed API reads/writes:
 * branch policy modal, bonus/arrears schedules modal (create and cancel),
 * off-cycle draft generation, and partial payment amount on a POSTED run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { Payroll } from '../client/src/features/hr/Payroll';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';
import { mountTree } from './harness/mount';

const branch = { id: 'WH001', name: 'Head Office', active: true } as any;
const employee = {
  id: 'prui-emp-1',
  employeeCode: 'PRUI-1',
  name: 'Payrule UI Employee',
  branchId: 'WH001',
  isActive: true,
  monthlySalary: 60000,
} as any;

const policy = {
  branchId: 'WH001',
  prorationBasis: 'WORKING_DAYS',
  overtimeEnabled: true,
  overtimeMultiplier: 2,
  overtimeCapHours: 6,
  updatedBy: 'payrule-hr@example.com',
  updatedAt: '2026-12-01T10:00:00.000Z',
} as any;

const scheduleItem = {
  id: 'prui-sched-1',
  employeeId: 'prui-emp-1',
  employeeCode: 'PRUI-1',
  employeeName: 'Payrule UI Employee',
  branchId: 'WH001',
  branchName: 'Head Office',
  kind: 'BONUS',
  amount: 5000,
  targetPeriodKey: '2026-12',
  notes: 'Festival bonus',
  status: 'PENDING',
  appliedRunId: null,
  createdBy: 'payrule-hr@example.com',
  updatedBy: 'payrule-hr@example.com',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
} as any;

const postedRun = {
  id: 'prui-run-1',
  runNo: 'PR-2084-0001',
  branchId: 'WH001',
  periodKey: '2026-12',
  runDateAD: '2026-12-31',
  runDateBS: '2084-09-16',
  grossTotal: '60000.00',
  tdsTotal: '0.00',
  ssfTotal: '0.00',
  advanceTotal: '0.00',
  loanTotal: '0.00',
  incentiveTotal: '0.00',
  arrearsTotal: '0.00',
  netTotal: '60000.00',
  paidAmountTotal: '10000.00',
  runType: 'REGULAR',
  prorationBasis: 'WORKING_DAYS',
  overtimeMultiplier: 2,
  overtimeCapHours: 6,
  status: 'POSTED',
  journalId: 'jrui-1',
  paidJournalId: null,
  paidDateAD: null,
  paidDateBS: null,
  paymentMethod: null,
  preparedBy: 'hr@example.com',
  preparedAt: '2026-12-20T10:00:00.000Z',
  approvedBy: 'finance@example.com',
  approvedAt: '2026-12-21T10:00:00.000Z',
  postedBy: 'finance@example.com',
  statutoryConfigId: null,
  paidAt: null,
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-22T10:00:00.000Z',
  lines: [
    {
      id: 'prui-line-1',
      runId: 'prui-run-1',
      employeeId: 'prui-emp-1',
      employeeCode: 'PRUI-1',
      employeeName: 'Payrule UI Employee',
      periodKey: '2026-12',
      salaryId: null,
      basicAmount: 36000,
      payableDays: 30,
      lopDays: 0,
      lopDeduction: 0,
      overtimeHours: 0,
      overtimeAmount: 0,
      incentive: 0,
      arrears: 0,
      gross: 60000,
      tds: 0,
      ssf: 0,
      employerSsf: 0,
      advance: 0,
      loan: 0,
      otherDeduction: 0,
      paidAmount: 10000,
      net: 60000,
    },
  ],
} as any;

const settle = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const buttonByText = (label: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll('button')).find(
    (button) => (button.textContent || '').trim() === label
  ) as HTMLButtonElement | undefined;

const allButtonsByText = (label: string): HTMLButtonElement[] =>
  Array.from(document.querySelectorAll('button')).filter(
    (button) => (button.textContent || '').trim() === label
  ) as HTMLButtonElement[];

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

const typeInto = async (
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string
): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const fieldInput = (labelText: string): any => {
  const labels = Array.from(document.querySelectorAll('label'));
  const exact = labels.find((node) => (node.textContent || '').trim() === labelText);
  const label =
    exact ||
    labels.find((node) => (node.textContent || '').trim().startsWith(labelText));
  assert.ok(label, `field label not found: ${labelText}`);
  const input = label!.querySelector('input, select, textarea');
  assert.ok(input, `input not found in label: ${labelText}`);
  return input;
};

const baseStubs = (overrides: Record<string, (...args: any[]) => Promise<any>> = {}) => ({
  getHrSalaryStructures: async () => [],
  getEmployees: async () => [employee],
  getHrStatutoryConfigs: async () => [],
  getHrPayrollRuns: async () => [postedRun],
  getHrPayrollRun: async () => postedRun,
  getHrPayrollPolicy: async () => policy,
  getHrPayrollSchedules: async () => [scheduleItem],
  ...overrides,
});

const mountScreen = () =>
  mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(
        BootstrapDataProvider,
        { initial: { branches: [branch] } as any },
        createElement(Payroll, {
          currentUser: { ...smokeUser, branchId: 'WH001' } as any,
          fiscalYears: [],
        })
      )
    )
  );

test('payroll policy modal loads saved rules and sends the edited values', async () => {
  const saved: any[] = [];
  const restore = installApiStubs(
    baseStubs({
      saveHrPayrollPolicy: async (input: any) => {
        saved.push(input);
        return { ...policy, ...input };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Payroll rules') !== undefined));
    await settle();
    await click(buttonByText('Payroll rules')!);
    await settle();
    assert.match(document.body.textContent || '', /these rules apply to the next generated draft/);
    const basis = fieldInput('Proration basis') as HTMLSelectElement;
    assert.equal(basis.value, 'WORKING_DAYS');
    await choose(basis, 'FIXED_30');
    await click(fieldInput('Overtime enabled'));
    await typeInto(fieldInput('Overtime multiplier'), '1.5');
    await typeInto(fieldInput('Monthly overtime cap (hours)'), '8');
    await click(buttonByText('Save policy')!);
    await settle();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].branchId, 'WH001');
    assert.equal(saved[0].prorationBasis, 'FIXED_30');
    assert.equal(saved[0].overtimeEnabled, false);
    assert.equal(saved[0].overtimeMultiplier, 1.5);
    assert.equal(saved[0].overtimeCapHours, 8);
    assert.equal(buttonByText('Save policy'), undefined, 'modal closes after save');
  } finally {
    tree.unmount();
    restore();
  }
});

test('schedules modal lists pending items, creates a schedule and cancels one', async () => {
  const created: any[] = [];
  const cancelled: string[] = [];
  const restore = installApiStubs(
    baseStubs({
      createHrPayrollSchedule: async (input: any) => {
        created.push(input);
        return { ...scheduleItem, ...input, id: 'prui-sched-new', amount: input.amount };
      },
      cancelHrPayrollSchedule: async (id: string) => {
        cancelled.push(id);
        return { ...scheduleItem, status: 'CANCELLED' };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Schedules') !== undefined));
    await settle();
    await click(buttonByText('Schedules')!);
    await settle();
    assert.match(document.body.textContent || '', /Pending items join the regular draft/);
    assert.match(document.body.textContent || '', /Festival bonus/);
    assert.match(document.body.textContent || '', /5000|5,000/);

    await choose(fieldInput('Employee'), 'prui-emp-1');
    await choose(fieldInput('Kind'), 'ARREARS');
    await typeInto(fieldInput('Amount'), '2500');
    await typeInto(fieldInput('Target month'), '2027-01');
    await typeInto(fieldInput('Notes'), 'Back pay');
    await click(buttonByText('Add schedule')!);
    await settle();
    assert.equal(created.length, 1);
    assert.equal(created[0].employeeId, 'prui-emp-1');
    assert.equal(created[0].kind, 'ARREARS');
    assert.equal(created[0].amount, 2500);
    assert.equal(created[0].targetPeriodKey, '2027-01');
    assert.equal(created[0].notes, 'Back pay');

    const cancelButtons = allButtonsByText('Cancel');
    assert.ok(cancelButtons.length >= 1, 'pending schedule has a cancel action');
    await click(cancelButtons[cancelButtons.length - 1]);
    await settle();
    const confirmButton = buttonByText('Cancel schedule');
    assert.ok(confirmButton, 'confirm dialog opens for schedule cancel');
    await click(confirmButton!);
    await settle();
    assert.deepEqual(cancelled, ['prui-sched-1']);
  } finally {
    tree.unmount();
    restore();
  }
});

test('off-cycle draft generation and partial payment send their payloads', async () => {
  const draftInputs: any[] = [];
  const payments: Array<{ id: string; input: any }> = [];
  const restore = installApiStubs(
    baseStubs({
      createHrPayrollRunDraft: async (input: any) => {
        draftInputs.push(input);
        return { ...postedRun, id: 'prui-oc-1', runType: 'OFF_CYCLE', runNo: 'DRAFT-OC-1' };
      },
      payHrPayrollRun: async (id: string, input: any) => {
        payments.push({ id, input });
        return { ...postedRun, paidAmountTotal: 11000 };
      },
    })
  );
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => buttonByText('Generate draft') !== undefined));
    await settle();
    const runType = fieldInput('Run type') as HTMLSelectElement;
    await choose(runType, 'OFF_CYCLE');
    await settle();
    assert.ok(buttonByText('Generate off-cycle'));
    await click(buttonByText('Generate off-cycle')!);
    await settle();
    assert.equal(draftInputs.length, 1);
    assert.equal(draftInputs[0].branchId, 'WH001');
    assert.equal(draftInputs[0].runType, 'OFF_CYCLE');
    assert.equal(typeof draftInputs[0].periodKey, 'string');

    assert.match(document.body.textContent || '', /Paid/);
    await typeInto(fieldInput('Amount (blank = full)'), '1000');
    const rowPay = allButtonsByText('Pay');
    assert.ok(rowPay.length >= 1, 'POSTED run has a Pay action');
    await click(rowPay[0]);
    await settle();
    const confirmPay = allButtonsByText('Pay');
    assert.ok(confirmPay.length >= 2, 'confirm dialog opens for payment');
    await click(confirmPay[confirmPay.length - 1]);
    await settle();
    assert.equal(payments.length, 1);
    assert.equal(payments[0].id, 'prui-run-1');
    assert.equal(payments[0].input.paymentMethod, 'CASH');
    assert.equal(payments[0].input.amount, 1000);
  } finally {
    tree.unmount();
    restore();
  }
});
