/**
 * People & HR → Expense Claims UI.
 *
 * Static wiring checks pin the route, path, permission, preload and sidebar
 * entry. Direct mounts with stubbed API cover submitting a claim, approving a
 * pending claim and rejecting one with a reason.
 */
import { test } from 'node:test';
import { readScreenRoutes } from './harness/screenRouteSource';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { ExpenseClaims } from '../client/src/features/hr/ExpenseClaims';
import type { EmployeeRecord, HrExpenseClaimRecord } from '../client/src/services/api/hr';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';
import { mountTree } from './harness/mount';

const employee = {
  id: 'claim-ui-emp-1',
  employeeCode: 'CLM-UI-1',
  name: 'Claim UI Employee',
  branchId: 'WH001',
  isActive: true,
} as EmployeeRecord;

const submittedClaim: HrExpenseClaimRecord = {
  id: 'claim-ui-1',
  employeeId: employee.id,
  employeeCode: employee.employeeCode,
  employeeName: employee.name,
  branchId: 'WH001',
  branchName: 'Head Office',
  category: 'TRAVEL',
  amount: 1250.5,
  currency: 'NPR',
  ticketCode: 'TCK-UI-1',
  description: 'Site visit fuel',
  receiptAttached: true,
  status: 'SUBMITTED',
  submittedAt: '2026-12-17T09:00:00.000Z',
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  accountingOutboxStatus: 'PENDING_APPROVAL',
  journalNo: null,
};

const typeInto = (input: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const choose = (select: HTMLSelectElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')?.set;
  act(() => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

const fieldInput = (labelText: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement => {
  const labels = Array.from(document.querySelectorAll('label'));
  const label =
    labels.find((node) => (node.textContent || '').trim() === labelText) ||
    labels.find((node) => (node.textContent || '').trim().startsWith(labelText));
  assert.ok(label, `field label not found: ${labelText}`);
  const input = label!.parentElement?.querySelector('input, select, textarea');
  assert.ok(input, `input not found near label: ${labelText}`);
  return input as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
};

const buttonByText = (label: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll('button')).find(
    (button) => (button.textContent || '').trim() === label
  ) as HTMLButtonElement | undefined;

const click = (element: HTMLElement): void => {
  act(() => {
    element.click();
  });
};

const mountScreen = () =>
  mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(ExpenseClaims, {
        currentUser: smokeUser,
        selectedBranchId: 'WH001',
      })
    )
  );

test('expense claims are route, nav, path, permission and preload wired', () => {
  const screen = readFileSync('client/src/features/hr/ExpenseClaims.tsx', 'utf8');
  assert.match(screen, /useActivationKey\('hr-expense-claims'\)/);
  assert.match(screen, /getHrExpenseClaims/);
  assert.match(screen, /createHrExpenseClaim/);
  assert.match(screen, /approveHrExpenseClaim/);
  assert.match(screen, /rejectHrExpenseClaim/);
  assert.match(screen, /isOperationAllowed\('hr-employee-view'/);

  const app = readScreenRoutes();
  assert.match(app, /screenRoute\('hr-expense-claims'/);
  assert.match(app, /<ExpenseClaims\s+currentUser=\{currentUser\}/);
  const paths = readFileSync('client/src/routes/appPaths.ts', 'utf8');
  assert.match(paths, /'hr-expense-claims': '\/people\/expense-claims'/);
  const tabs = readFileSync('client/src/routes/tabPermissions.ts', 'utf8');
  assert.match(tabs, /'hr-expense-claims': HR_VIEW/);
  const preload = readFileSync('client/src/screenPreload.ts', 'utf8');
  assert.match(
    preload,
    /'hr-expense-claims': \(\) => import\('\.\/features\/hr\/ExpenseClaims'\)/
  );
  const sidebar = readFileSync('client/src/components/layout/Sidebar.tsx', 'utf8');
  assert.match(sidebar, /label: 'Expense Claims'/);
  const lazy = readFileSync('client/src/routes/lazyScreens.ts', 'utf8');
  assert.match(lazy, /export const ExpenseClaims = React\.lazy/);
});

test('submits a claim and approves a pending claim from the register', async () => {
  const rows: HrExpenseClaimRecord[] = [{ ...submittedClaim }];
  const created: any[] = [];
  const approved: any[] = [];
  const restore = installApiStubs({
    getEmployees: async () => [employee],
    getHrExpenseClaims: async () => rows.map((row) => ({ ...row })),
    createHrExpenseClaim: async (input: any) => {
      created.push(input);
      const record: HrExpenseClaimRecord = {
        ...submittedClaim,
        id: 'claim-ui-new',
        category: String(input.category || 'GENERAL'),
        amount: Number(input.amount),
        currency: String(input.currency || 'NPR'),
        ticketCode: input.ticketCode || null,
        description: input.description || '',
        receiptAttached: Boolean(input.receiptAttached),
        status: 'SUBMITTED',
        submittedAt: '2026-12-17T10:00:00.000Z',
        accountingOutboxStatus: 'PENDING_APPROVAL',
      };
      rows.unshift(record);
      return record;
    },
    approveHrExpenseClaim: async (id: any, note: any) => {
      approved.push({ id, note });
      const row = rows.find((item) => item.id === id)!;
      row.status = 'APPROVED';
      row.decidedAt = '2026-12-17T11:00:00.000Z';
      row.decidedBy = 'smoke@example.com';
      row.decisionNote = note || null;
      row.accountingOutboxStatus = 'QUEUED';
      return {
        id,
        status: 'APPROVED',
        accountingOutboxStatus: 'QUEUED',
        decidedAt: row.decidedAt,
        decidedBy: row.decidedBy,
        decisionNote: note || null,
        delegated: false,
      };
    },
    rejectHrExpenseClaim: async () => {
      throw new Error('reject must not be called in this test');
    },
  });
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => (tree.container.textContent || '').includes('Site visit fuel')));
    assert.match(tree.container.textContent || '', /Submitted/);
    assert.match(tree.container.textContent || '', /Posting: Pending approval/);

    choose(fieldInput('Employee') as HTMLSelectElement, employee.id);
    choose(fieldInput('Category') as HTMLSelectElement, 'FOOD');
    typeInto(fieldInput('Amount') as HTMLInputElement, '750.25');
    typeInto(fieldInput('Ticket code (optional)') as HTMLInputElement, 'TCK-UI-2');
    typeInto(fieldInput('Description') as HTMLInputElement, 'Team offsite lunch');
    const receipt = fieldInput('Receipt attached') as HTMLInputElement;
    click(receipt);

    const submit = buttonByText('Submit claim');
    assert.ok(submit, 'the form must expose Submit claim');
    click(submit!);
    assert.ok(await settleUntil(() => created.length === 1), 'submitting must call the API');
    assert.equal(created[0].employeeId, employee.id);
    assert.equal(created[0].category, 'FOOD');
    assert.equal(created[0].amount, 750.25);
    assert.equal(created[0].currency, 'NPR');
    assert.equal(created[0].ticketCode, 'TCK-UI-2');
    assert.equal(created[0].description, 'Team offsite lunch');
    assert.equal(created[0].receiptAttached, true);
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Team offsite lunch')),
      'the new claim must appear after the reload'
    );

    const approveButton = tree.container.querySelector(
      'button[data-testid="expense-claim-approve-claim-ui-1"]'
    ) as HTMLButtonElement | null;
    assert.ok(approveButton, 'a submitted claim must expose Approve');
    click(approveButton!);
    assert.ok(await settleUntil(() => Boolean(buttonByText('Approve claim'))));
    click(buttonByText('Approve claim')!);
    assert.ok(await settleUntil(() => approved.length === 1), 'confirming must call the approve API');
    assert.equal(approved[0].id, 'claim-ui-1');
    assert.equal(approved[0].note, null);
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Queued for posting')),
      'the approved claim must show the queued posting state'
    );
  } finally {
    tree.unmount();
    restore();
  }
});

test('rejects a pending claim with a reason', async () => {
  const rows: HrExpenseClaimRecord[] = [{ ...submittedClaim }];
  const rejected: any[] = [];
  const restore = installApiStubs({
    getEmployees: async () => [employee],
    getHrExpenseClaims: async () => rows.map((row) => ({ ...row })),
    createHrExpenseClaim: async () => {
      throw new Error('create must not be called in this test');
    },
    approveHrExpenseClaim: async () => {
      throw new Error('approve must not be called in this test');
    },
    rejectHrExpenseClaim: async (id: any, note: any) => {
      rejected.push({ id, note });
      const row = rows.find((item) => item.id === id)!;
      row.status = 'REJECTED';
      row.decidedAt = '2026-12-17T11:30:00.000Z';
      row.decidedBy = 'smoke@example.com';
      row.decisionNote = note || null;
      row.accountingOutboxStatus = 'CANCELLED';
      return {
        id,
        status: 'REJECTED',
        accountingOutboxStatus: 'CANCELLED',
        decidedAt: row.decidedAt,
        decidedBy: row.decidedBy,
        decisionNote: note || null,
        delegated: false,
      };
    },
  });
  const tree = mountScreen();
  try {
    assert.ok(await settleUntil(() => (tree.container.textContent || '').includes('Site visit fuel')));
    const rejectButton = tree.container.querySelector(
      'button[data-testid="expense-claim-reject-claim-ui-1"]'
    ) as HTMLButtonElement | null;
    assert.ok(rejectButton, 'a submitted claim must expose Reject');
    click(rejectButton!);
    assert.ok(await settleUntil(() => Boolean(document.querySelector('input[placeholder="Reason for rejection"]'))));
    const reasonInput = document.querySelector(
      'input[placeholder="Reason for rejection"]'
    ) as HTMLInputElement;
    typeInto(reasonInput, 'Receipt missing');
    assert.ok(await settleUntil(() => Boolean(buttonByText('Reject claim'))));
    click(buttonByText('Reject claim')!);
    assert.ok(await settleUntil(() => rejected.length === 1), 'confirming must call the reject API');
    assert.equal(rejected[0].id, 'claim-ui-1');
    assert.equal(rejected[0].note, 'Receipt missing');
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Receipt missing')),
      'the decision note must show on the rejected row'
    );
    assert.match(tree.container.textContent || '', /Rejected/);
    assert.match(tree.container.textContent || '', /Posting: Cancelled/);
  } finally {
    tree.unmount();
    restore();
  }
});
