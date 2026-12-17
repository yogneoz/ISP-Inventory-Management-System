/**
 * P2-9 employee benefits and insurance UI — Employee Directory dialog.
 *
 * Direct mount with stubbed API: open the benefits dialog from the directory,
 * add a record, and end the active record.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { EmployeeDirectory } from '../client/src/features/hr/EmployeeDirectory';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';
import { mountTree } from './harness/mount';

const branch = {
  id: 'WH001',
  code: 'WH001',
  name: 'Head Office',
  location: 'Kathmandu',
  phone: '',
  isHeadquarters: true,
  active: true,
} as any;
const employee = {
  id: 'ben-ui-emp-1',
  employeeCode: 'BEN-UI-1',
  name: 'Benefit UI Employee',
  branchId: 'WH001',
  isActive: true,
  reportingManagerId: null,
} as any;

const activeBenefit = {
  id: 'ben-ui-1',
  employeeId: 'ben-ui-emp-1',
  employeeCode: 'BEN-UI-1',
  employeeName: 'Benefit UI Employee',
  branchId: 'WH001',
  branchName: 'Head Office',
  benefitType: 'HEALTH_INSURANCE',
  planName: 'Gold Health Plan',
  provider: 'Nepal Insurance',
  policyNumber: 'POL-100',
  coverageAmount: 500000,
  employeeContribution: 1500,
  employerContribution: 3000,
  startDateAD: '2026-01-01',
  endDateAD: null,
  status: 'ACTIVE',
  notes: 'Family cover',
  createdBy: 'hr@example.com',
  updatedBy: 'hr@example.com',
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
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
  const input = label!.parentElement?.querySelector('input, select, textarea');
  assert.ok(input, `input not found near label: ${labelText}`);
  return input;
};

test('benefits dialog lists records, adds a record and ends an active one', async () => {
  const created: any[] = [];
  const endedIds: string[] = [];
  const restore = installApiStubs({
    getEmployees: async () => [employee],
    getEmployeeUserOptions: async () => [],
    getHrOrgMasters: async () => [],
    getHrEmployeeBenefits: async () => [activeBenefit],
    createHrEmployeeBenefit: async (input: any) => {
      created.push(input);
      return { ...activeBenefit, ...input, id: 'ben-ui-new' };
    },
    endHrEmployeeBenefit: async (id: any) => {
      endedIds.push(id);
      return { ...activeBenefit, status: 'ENDED', endDateAD: '2026-12-17' };
    },
  });
  const tree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [branch] } as any },
      createElement(
        DialogProvider,
        null,
        createElement(EmployeeDirectory, {
          currentUser: { ...smokeUser, branchId: 'WH001' } as any,
          dateMode: 'AD',
        })
      )
    )
  );
  try {
    assert.ok(await settleUntil(() => (tree.container.textContent || '').includes('Benefit UI Employee')));
    await settle();
    const open = tree.container.querySelector(
      'button[title="Benefits for Benefit UI Employee"]'
    ) as HTMLButtonElement | null;
    assert.ok(open, 'the directory row has a benefits action');
    await click(open!);
    await settle();
    assert.match(document.body.textContent || '', /Benefits & insurance/);
    assert.match(document.body.textContent || '', /Gold Health Plan/);
    assert.match(document.body.textContent || '', /Health insurance/);
    assert.match(document.body.textContent || '', /Nepal Insurance/);
    assert.match(document.body.textContent || '', /POL-100/);
    assert.match(document.body.textContent || '', /Active/);

    await choose(fieldInput('Benefit type'), 'LIFE_INSURANCE');
    await typeInto(fieldInput('Plan name'), 'Life Cover');
    await typeInto(fieldInput('Provider'), 'Himalayan Life');
    await typeInto(fieldInput('Policy / member no'), 'POL-200');
    await typeInto(fieldInput('Coverage amount (NPR)'), '1000000');
    await typeInto(fieldInput('Employee contribution (NPR)'), '500');
    await typeInto(fieldInput('Employer contribution (NPR)'), '1000');
    await typeInto(fieldInput('Start date (AD)'), '2026-04-01');
    await typeInto(fieldInput('End date (AD)'), '2027-03-31');
    await typeInto(fieldInput('Notes (optional)'), 'Annual cover');
    await click(buttonByText('Add benefit')!);
    await settle();
    assert.equal(created.length, 1);
    assert.equal(created[0].employeeId, 'ben-ui-emp-1');
    assert.equal(created[0].benefitType, 'LIFE_INSURANCE');
    assert.equal(created[0].planName, 'Life Cover');
    assert.equal(created[0].provider, 'Himalayan Life');
    assert.equal(created[0].policyNumber, 'POL-200');
    assert.equal(created[0].coverageAmount, 1000000);
    assert.equal(created[0].employeeContribution, 500);
    assert.equal(created[0].employerContribution, 1000);
    assert.equal(created[0].startDateAD, '2026-04-01');
    assert.equal(created[0].endDateAD, '2027-03-31');
    assert.equal(created[0].notes, 'Annual cover');

    const endButton = document.querySelector(
      'button[aria-label="End Gold Health Plan"]'
    ) as HTMLButtonElement | null;
    assert.ok(endButton, 'active record has an End action');
    await click(endButton!);
    await settle();
    assert.deepEqual(endedIds, ['ben-ui-1']);
  } finally {
    tree.unmount();
    restore();
  }
});
