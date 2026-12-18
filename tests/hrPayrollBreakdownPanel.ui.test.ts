/**
 * Statutory breakdown detail panel — Payroll & Salary screen.
 *
 * Direct mount against the real component with stubbed API reads:
 * row selection opens the panel with the employee heading, close clears the
 * selection and highlight, and the panel keeps its narrow-screen bottom-sheet
 * classes alongside the desktop side-panel classes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { Payroll } from '../client/src/features/hr/Payroll';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';
import { inAct, mountTree } from './harness/mount';

const branch = { id: 'WH001', name: 'Head Office', active: true } as any;

const sitaRow = {
  id: 'bd-ui-sita',
  employeeId: 'bd-ui-emp-sita',
  employeeCode: 'EMP-004',
  employeeName: 'Sita Gurung',
  branchId: 'WH001',
  branchName: 'Head Office',
  effectiveFrom: '2026-07-17',
  ssfEligible: true,
  tdsApplicable: false,
  overtimeRate: 0,
  tdsMonthly: 0,
  notes: null,
  basicAmount: 48000,
  hraAmount: 32000,
  monthlyGross: 80000,
  components: [],
  createdAt: '2026-07-17T10:00:00.000Z',
  updatedAt: '2026-07-17T10:00:00.000Z',
} as any;

const nishaRow = {
  ...sitaRow,
  id: 'bd-ui-nisha',
  employeeId: 'bd-ui-emp-nisha',
  employeeCode: 'EMP-005',
  employeeName: 'Nisha Karki',
  ssfEligible: false,
  tdsApplicable: true,
  basicAmount: 42000,
  hraAmount: 28000,
  monthlyGross: 70000,
} as any;

const sitaBreakdown = {
  structureId: sitaRow.id,
  employeeId: sitaRow.employeeId,
  employeeCode: sitaRow.employeeCode,
  employeeName: sitaRow.employeeName,
  branchId: 'WH001',
  effectiveFrom: sitaRow.effectiveFrom,
  asOf: '2026-12-18',
  fiscalYear: {
    id: 'fy-2083',
    code: '2083/84',
    startDateAD: '2026-07-17',
    endDateAD: '2027-07-16',
  },
  configId: 'cfg-2083',
  basicAmount: 48000,
  monthlyGross: 80000,
  ssfEligible: true,
  tdsApplicable: false,
  employeeSsfPercent: 11,
  employerSsfPercent: 20,
  employeeSsf: 5280,
  employerSsf: 9600,
  totalSsf: 14880,
  taxableGross: 74720,
  monthlyTds: 0,
  annualTds: 0,
  netAfterStatutory: 74720,
  slabs: [],
  lineItems: [
    { label: 'Basic', code: 'BASIC', kind: 'BASIC', amount: 48000 },
    { label: 'Employee SSF', code: 'SSF_EE', kind: 'DEDUCTION', amount: -5280 },
  ],
} as any;

const nishaBreakdown = {
  ...sitaBreakdown,
  structureId: nishaRow.id,
  employeeId: nishaRow.employeeId,
  employeeCode: nishaRow.employeeCode,
  employeeName: nishaRow.employeeName,
  basicAmount: 42000,
  monthlyGross: 70000,
  ssfEligible: false,
  tdsApplicable: true,
  employeeSsf: 0,
  employerSsf: 0,
  totalSsf: 0,
  taxableGross: 70000,
  monthlyTds: 600,
  annualTds: 7200,
  netAfterStatutory: 69400,
  slabs: [
    {
      lowerBound: 0,
      upperBound: 83333.33,
      ratePercent: 1,
      taxableAmount: 70000,
      tdsAmount: 600,
    },
  ],
  lineItems: [
    { label: 'Basic', code: 'BASIC', kind: 'BASIC', amount: 42000 },
    { label: 'HR allowance', code: 'HRA', kind: 'ALLOWANCE', amount: 28000 },
    { label: 'Monthly TDS', code: 'TDS', kind: 'DEDUCTION', amount: -600 },
  ],
} as any;

const expectClasses = (element: Element, tokens: string[]): void => {
  for (const token of tokens) {
    assert.ok(
      element.classList.contains(token),
      `expected class "${token}" on <${element.tagName.toLowerCase()} class="${element.className}">`
    );
  }
};

const rowByText = (container: HTMLElement, text: string): HTMLTableRowElement => {
  const row = Array.from(container.querySelectorAll<HTMLTableRowElement>('tbody tr')).find(
    (item) => (item.textContent || '').includes(text)
  );
  assert.ok(row, `salary row not found: ${text}`);
  return row!;
};

const expectNoHighlight = (container: HTMLElement): void => {
  for (const row of Array.from(container.querySelectorAll<HTMLTableRowElement>('tbody tr'))) {
    assert.equal(
      row.classList.contains('bg-indigo-50'),
      false,
      `row highlight must clear: ${row.textContent || ''}`
    );
  }
};

const mountPayroll = async (): Promise<{
  tree: ReturnType<typeof mountTree>;
  calls: Array<{ salaryId: string; asOf: string }>;
  restore: () => void;
}> => {
  const calls: Array<{ salaryId: string; asOf: string }> = [];
  const restore = installApiStubs({
    getHrSalaryStructures: async () => [sitaRow, nishaRow],
    getEmployees: async () => [],
    getHrStatutoryConfigs: async () => [],
    getHrPayrollRuns: async () => [],
    getHrPayrollPolicy: async () => null,
    getHrPayrollSchedules: async () => [],
    getHrEmployeeLoans: async () => [],
    getHrFinalSettlements: async () => [],
    getHrSalaryStatutory: async (salaryId: any, asOf: any) => {
      calls.push({ salaryId: String(salaryId), asOf: String(asOf) });
      return salaryId === sitaRow.id ? sitaBreakdown : nishaBreakdown;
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
  assert.ok(
    await settleUntil(() => (tree.container.textContent || '').includes('Sita Gurung')),
    'salary structures must render'
  );
  return { tree, calls, restore };
};

test('statutory breakdown opens on row selection and close clears the selection', async () => {
  const { tree, calls, restore } = await mountPayroll();
  try {
    assert.equal(
      Boolean(document.querySelector('[role="dialog"]')),
      false,
      'no breakdown panel should render before a row is selected'
    );
    assert.equal(document.querySelectorAll('tr[aria-selected="true"]').length, 0);
    assert.equal((tree.container.textContent || '').includes('Selected'), false);
    expectNoHighlight(tree.container);
    assert.match(
      tree.container.textContent || '',
      /Select a row or choose Breakdown to open that employee's statutory breakdown\./
    );
    assert.equal(calls.length, 0, 'no breakdown should load before a row is selected');

    const sitaRowEl = rowByText(tree.container, 'Sita Gurung');
    const nishaRowEl = rowByText(tree.container, 'Nisha Karki');
    assert.match(sitaRowEl.textContent || '', /Included in SSF/);
    assert.match(nishaRowEl.textContent || '', /Applicable/);
    inAct(() => sitaRowEl.click());
    assert.ok(
      await settleUntil(() => Boolean(document.querySelector('[role="dialog"]'))),
      'clicking a salary row must open the statutory breakdown panel'
    );
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    assert.ok(
      await settleUntil(() => (dialog.textContent || '').includes('5,280.00')),
      'the selected employee breakdown must load'
    );

    const heading = 'Statutory breakdown — Sita Gurung (EMP-004)';
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.equal(dialog.getAttribute('aria-label'), heading);
    assert.equal((dialog.querySelector('h2')?.textContent || '').trim(), heading);
    assert.equal(sitaRowEl.getAttribute('aria-selected'), 'true');
    assert.ok((sitaRowEl.textContent || '').includes('Selected'));
    assert.equal(sitaRowEl.classList.contains('bg-indigo-50'), true);
    assert.notEqual(nishaRowEl.getAttribute('aria-selected'), 'true');
    assert.equal((nishaRowEl.textContent || '').includes('Selected'), false);
    assert.equal(nishaRowEl.classList.contains('bg-indigo-50'), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].salaryId, sitaRow.id);
    assert.match(calls[0].asOf, /^\d{4}-\d{2}-\d{2}$/);

    const nishaBreakdownButton = Array.from(
      nishaRowEl.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => (button.textContent || '').trim() === 'Breakdown');
    assert.ok(nishaBreakdownButton, 'the Breakdown action must be present');
    inAct(() => nishaBreakdownButton!.click());
    assert.ok(
      await settleUntil(
        () =>
          (dialog.querySelector('h2')?.textContent || '').trim() ===
            'Statutory breakdown — Nisha Karki (EMP-005)' &&
          (dialog.textContent || '').includes('70,000.00')
      ),
      'choosing Breakdown must switch the heading and employee numbers'
    );
    assert.doesNotMatch(dialog.textContent || '', /5,280\.00/);
    assert.equal(nishaRowEl.getAttribute('aria-selected'), 'true');
    assert.ok((nishaRowEl.textContent || '').includes('Selected'));
    assert.equal(nishaRowEl.classList.contains('bg-indigo-50'), true);
    assert.notEqual(sitaRowEl.getAttribute('aria-selected'), 'true');
    assert.equal((sitaRowEl.textContent || '').includes('Selected'), false);
    assert.equal(sitaRowEl.classList.contains('bg-indigo-50'), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].salaryId, nishaRow.id);

    const closeButton = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Close statutory breakdown"]'
    );
    assert.ok(closeButton, 'the panel must have a close button');
    inAct(() => closeButton!.click());
    assert.ok(
      await settleUntil(() => !document.querySelector('[role="dialog"]')),
      'the close button must close the statutory breakdown panel'
    );
    assert.equal(
      Boolean(document.querySelector('[role="dialog"]')),
      false,
      'the close button must remove the dialog'
    );
    assert.equal(document.querySelectorAll('tr[aria-selected="true"]').length, 0);
    assert.equal((tree.container.textContent || '').includes('Selected'), false);
    expectNoHighlight(tree.container);

    inAct(() => sitaRowEl.click());
    assert.ok(await settleUntil(() => Boolean(document.querySelector('[role="dialog"]'))));
    const reopened = document.querySelector('[role="dialog"]') as HTMLElement;
    const reopenedClose = reopened.querySelector<HTMLButtonElement>(
      'button[aria-label="Close statutory breakdown"]'
    );
    assert.ok(reopenedClose);
    inAct(() => {
      reopenedClose!.focus();
      reopenedClose!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    assert.ok(
      await settleUntil(() => !document.querySelector('[role="dialog"]')),
      'Escape must close the statutory breakdown panel'
    );
    assert.equal(
      Boolean(document.querySelector('[role="dialog"]')),
      false,
      'Escape must remove the dialog'
    );
    assert.equal(document.querySelectorAll('tr[aria-selected="true"]').length, 0);
    assert.equal((tree.container.textContent || '').includes('Selected'), false);
    expectNoHighlight(tree.container);
  } finally {
    tree.unmount();
    restore();
  }
});

test('statutory breakdown uses a full-width bottom sheet on narrow screens', async () => {
  const { tree, restore } = await mountPayroll();
  try {
    inAct(() => rowByText(tree.container, 'Sita Gurung').click());
    assert.ok(await settleUntil(() => Boolean(document.querySelector('[role="dialog"]'))));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const overlay = dialog.parentElement as HTMLElement;
    assert.ok(overlay, 'the panel must sit inside its overlay');

    expectClasses(overlay, [
      'fixed',
      'inset-0',
      'z-50',
      'flex',
      'items-end',
      'justify-center',
      'sm:items-stretch',
      'sm:justify-end',
    ]);
    expectClasses(dialog, [
      'relative',
      'z-10',
      'flex',
      'flex-col',
      'w-full',
      'max-h-[85dvh]',
      'overflow-hidden',
      'rounded-t-2xl',
      'sm:h-full',
      'sm:max-h-none',
      'sm:w-[460px]',
      'sm:max-w-[calc(100vw-2rem)]',
      'sm:rounded-none',
      'sm:rounded-l-2xl',
    ]);

    const handle = dialog.children[0] as HTMLElement;
    assert.ok(handle, 'the bottom sheet must have a drag handle');
    assert.equal(handle.getAttribute('aria-hidden'), 'true');
    expectClasses(handle, [
      'mx-auto',
      'mt-2',
      'h-1',
      'w-10',
      'shrink-0',
      'rounded-full',
      'sm:hidden',
    ]);

    const body = dialog.children[2] as HTMLElement;
    assert.ok(body, 'the bottom sheet must have a scrollable body');
    expectClasses(body, [
      'min-h-0',
      'flex-1',
      'overflow-y-auto',
      'overflow-x-hidden',
      'p-4',
    ]);
  } finally {
    tree.unmount();
    restore();
  }
});
