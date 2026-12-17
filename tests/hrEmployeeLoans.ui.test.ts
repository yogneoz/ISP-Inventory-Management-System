/**
 * P2-3 employee loan ledger UI — Payroll screen.
 *
 * Direct mount with stubbed API: open the Loans modal, add a loan, and record
 * a repayment on the ACTIVE row.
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
  id: 'lnui-emp-1',
  employeeCode: 'LNUI-1',
  name: 'Loan UI Employee',
  branchId: 'WH001',
  isActive: true,
  monthlySalary: 60000,
} as any;

const activeLoan = {
  id: 'lnui-loan-1',
  loanNo: 'HRLOAN-202612-ABC123',
  employeeId: 'lnui-emp-1',
  employeeCode: 'LNUI-1',
  employeeName: 'Loan UI Employee',
  branchId: 'WH001',
  branchName: 'Head Office',
  kind: 'LOAN',
  principalAmount: 30000,
  installmentAmount: 5000,
  startPeriodKey: '2026-12',
  remainingBalance: 25000,
  status: 'ACTIVE',
  notes: 'Staff loan',
  createdBy: 'hr@example.com',
  updatedBy: 'hr@example.com',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-15T10:00:00.000Z',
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

test('loans modal creates a loan and records a repayment', async () => {
  const created: any[] = [];
  const repaid: Array<{ id: string; input: any }> = [];
  const restore = installApiStubs({
    getHrSalaryStructures: async () => [],
    getEmployees: async () => [employee],
    getHrStatutoryConfigs: async () => [],
    getHrPayrollRuns: async () => [],
    getHrPayrollPolicy: async () => null,
    getHrPayrollSchedules: async () => [],
    getHrEmployeeLoans: async () => [activeLoan],
    createHrEmployeeLoan: async (input: any) => {
      created.push(input);
      return { ...activeLoan, ...input, id: 'lnui-loan-new' };
    },
    repayHrEmployeeLoan: async (id: any, input: any) => {
      repaid.push({ id, input });
      return { ...activeLoan, remainingBalance: 21000 };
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
    assert.ok(await settleUntil(() => buttonByText('Loans') !== undefined));
    await settle();
    await click(buttonByText('Loans')!);
    await settle();
    assert.match(document.body.textContent || '', /Active loans recover their monthly installment/);
    assert.match(document.body.textContent || '', /LNUI-1 · Loan UI Employee/);
    assert.match(document.body.textContent || '', /HRLOAN-202612-ABC123/);

    await choose(fieldInput('Employee'), 'lnui-emp-1');
    await choose(fieldInput('Kind'), 'ADVANCE');
    await typeInto(fieldInput('Principal (NPR)'), '20000');
    await typeInto(fieldInput('Monthly installment (NPR)'), '5000');
    await typeInto(fieldInput('Start month'), '2027-01');
    await typeInto(fieldInput('Notes'), 'Staff advance');
    await click(buttonByText('Add loan')!);
    await settle();
    assert.equal(created.length, 1);
    assert.equal(created[0].employeeId, 'lnui-emp-1');
    assert.equal(created[0].kind, 'ADVANCE');
    assert.equal(created[0].principalAmount, 20000);
    assert.equal(created[0].installmentAmount, 5000);
    assert.equal(created[0].startPeriodKey, '2027-01');
    assert.equal(created[0].notes, 'Staff advance');

    const repayInput = document.querySelector(
      'input[aria-label="Repayment amount for HRLOAN-202612-ABC123"]'
    ) as HTMLInputElement | null;
    assert.ok(repayInput, 'active loan row has a repayment amount input');
    await typeInto(repayInput!, '4000');
    await click(buttonByText('Repay')!);
    await settle();
    assert.equal(repaid.length, 1);
    assert.equal(repaid[0].id, 'lnui-loan-1');
    assert.equal(repaid[0].input.amount, 4000);
    assert.equal(typeof repaid[0].input.periodKey, 'string');
  } finally {
    tree.unmount();
    restore();
  }
});
