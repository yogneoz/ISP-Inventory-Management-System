/**
 * P2-4 final settlement UI — Payroll screen.
 *
 * Direct mount with stubbed API: open the Final settlement modal, save a
 * draft with the full breakdown payload, and finalize it through the dialog.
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
  id: 'fnui-emp-1',
  employeeCode: 'FNUI-1',
  name: 'Final UI Employee',
  branchId: 'WH001',
  isActive: true,
  monthlySalary: 30000,
} as any;

const draftSettlement = {
  id: 'fnui-set-1',
  settlementNo: 'FNS-202612-ABC123',
  employeeId: 'fnui-emp-1',
  employeeCode: 'FNUI-1',
  employeeName: 'Final UI Employee',
  branchId: 'WH001',
  branchName: 'Head Office',
  separationDateAD: '2026-12-17',
  separationDateBS: '2084-09-02 BS',
  joiningDateAD: '2024-12-17',
  joiningDateBS: '2081-09-02 BS',
  serviceYears: 2,
  basicMonthly: 30000,
  noticeDaysRequired: 30,
  noticeDaysServed: 10,
  noticeShortfallDays: 20,
  noticePayAmount: 20000,
  leaveEncashDays: 12,
  leaveEncashAmount: 12000,
  gratuityAmount: 60000,
  otherEarnings: 5000,
  otherDeductions: 2000,
  netSettlement: 55000,
  status: 'DRAFT',
  notes: 'Exit settlement',
  finalizedBy: null,
  finalizedAt: null,
  createdBy: 'hr@example.com',
  updatedBy: 'hr@example.com',
  createdAt: '2026-12-17T10:00:00.000Z',
  updatedAt: '2026-12-17T10:00:00.000Z',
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

test('final settlement modal saves a draft and finalizes it', async () => {
  const created: any[] = [];
  const finalized: string[] = [];
  const restore = installApiStubs({
    getHrSalaryStructures: async () => [],
    getEmployees: async () => [employee],
    getHrStatutoryConfigs: async () => [],
    getHrPayrollRuns: async () => [],
    getHrPayrollPolicy: async () => null,
    getHrPayrollSchedules: async () => [],
    getHrEmployeeLoans: async () => [],
    getHrFinalSettlements: async () => [draftSettlement],
    createHrFinalSettlement: async (input: any) => {
      created.push(input);
      return { ...draftSettlement, ...input, id: 'fnui-set-new' };
    },
    finalizeHrFinalSettlement: async (id: any) => {
      finalized.push(String(id));
      return { ...draftSettlement, status: 'FINALIZED' };
    },
  });
  const tree = mountTree(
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
  try {
    assert.ok(await settleUntil(() => buttonByText('Final settlement') !== undefined));
    await settle();
    await click(buttonByText('Final settlement')!);
    await settle();
    assert.match(document.body.textContent || '', /Notice recovery is basic \/ 30 × shortfall days/);
    assert.match(document.body.textContent || '', /FNS-202612-ABC123/);

    await choose(fieldInput('Employee'), 'fnui-emp-1');
    await typeInto(fieldInput('Separation date'), '2026-12-17');
    await typeInto(fieldInput('Basic monthly (NPR)'), '30000');
    await typeInto(fieldInput('Notice days served'), '10');
    await typeInto(fieldInput('Leave encash days'), '12');
    await typeInto(fieldInput('Other earnings'), '5000');
    await typeInto(fieldInput('Other deductions'), '2000');
    await typeInto(fieldInput('Notes'), 'Exit settlement');
    await click(buttonByText('Save settlement')!);
    await settle();
    assert.equal(created.length, 1);
    assert.equal(created[0].employeeId, 'fnui-emp-1');
    assert.equal(created[0].separationDateAD, '2026-12-17');
    assert.equal(created[0].basicMonthly, 30000);
    assert.equal(created[0].noticeDaysServed, 10);
    assert.equal(created[0].leaveEncashDays, 12);
    assert.equal(created[0].otherEarnings, 5000);
    assert.equal(created[0].otherDeductions, 2000);
    assert.equal(created[0].notes, 'Exit settlement');

    await click(buttonByText('Finalize')!);
    await settle();
    const confirm = buttonByText('Finalize settlement');
    assert.ok(confirm, 'confirm dialog opens for finalize');
    await click(confirm!);
    await settle();
    assert.deepEqual(finalized, ['fnui-set-1']);
  } finally {
    tree.unmount();
    restore();
  }
});
