/**
 * F1 Employee Profile dialog — rendered behaviour.
 *
 * Three things the API suite cannot see: a masked response opens the dialog
 * read-only (no save control at all), the repeating blocks really add and
 * remove rows, and the PUT payload carries the edited values with empty
 * scalars normalised to null.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { EmployeeProfileDialog } from '../client/src/features/hr/EmployeeProfileDialog';
import { EmployeeDirectory } from '../client/src/features/hr/EmployeeDirectory';
import { OrgChart } from '../client/src/features/hr/OrgChart';
import type {
  EmployeeRecord,
  HrEmployeeProfileFields,
  HrEmployeeProfileResponse,
  HrOrgCatalogue,
  HrOrgChartEmployee,
} from '../client/src/services/api/hr';
import { mountTree } from './harness/mount';
import { installApiStubs, settleUntil, smokeUser } from './harness/appRouteTreeProbe';


const person = (over: Record<string, unknown>): EmployeeRecord =>
  ({
    id: 'emp-ui',
    employeeCode: 'UI-1',
    name: 'UI Employee',
    branchId: 'WH001',
    userId: null,
    department: null,
    designation: null,
    designationCode: null,
    workStation: null,
    employmentType: null,
    joiningDateAD: null,
    separationDateAD: null,
    personalContact: null,
    internalEmail: null,
    monthlySalary: null,
    isActive: true,
    profilePhoto: null,
    reportingManagerId: null,
    ...over,
  }) as unknown as EmployeeRecord;

const employee = {
  id: 'emp-f1-ui-1',
  employeeCode: 'F1-UI-1',
  name: 'Dialog Employee',
  branchId: 'WH001',
} as unknown as EmployeeRecord;

const emptyFields = (): HrEmployeeProfileFields => ({
  fatherName: null,
  grandfatherName: null,
  permanentAddress: null,
  localAddress: null,
  emergencyContactAddress: null,
  emergencyContactRelation: null,
  bloodGroup: null,
  medicalConditions: null,
  medicalDetails: null,
  accidentDetails: null,
  caseDetails: null,
  declarationDateAD: null,
  declarationName: null,
});

const profileResponse = (
  over: Partial<HrEmployeeProfileResponse> = {}
): HrEmployeeProfileResponse =>
  ({
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
    name: employee.name,
    branchId: employee.branchId,
    masked: false,
    profile: emptyFields(),
    familyMembers: [],
    experience: [],
    qualifications: [],
    references: [],
    branchTransfers: [],
    ...over,
  }) as unknown as HrEmployeeProfileResponse;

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
  const prototype = Object.getPrototypeOf(input) as object;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const choose = async (select: HTMLSelectElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

const mountDialog = () =>
  mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(EmployeeProfileDialog, { employee, canManage: true, onClose: () => undefined })
    )
  );

test('a masked profile opens read-only and cannot save', async () => {
  let saves = 0;
  const restore = installApiStubs({
    getEmployeeProfile: async () =>
      profileResponse({ masked: true, familyMembers: [], experience: [], qualifications: [], references: [] }),
    saveEmployeeProfile: async () => {
      saves += 1;
      return profileResponse();
    },
  });
  const tree = mountDialog();
  try {
    await settle();
    assert.match(bodyText(), /Ask an HR manager for the F1 details/);
    assert.equal(buttonByText('Save profile'), undefined, 'a masked profile must not offer Save');

    const fields = Array.from(
      document.querySelectorAll('input, select, textarea')
    ) as (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[];
    assert.ok(fields.length > 0, 'the dialog still shows the form');
    assert.ok(
      fields.every((field) => field.disabled),
      'every field must be disabled for a view-only caller'
    );
    assert.equal(saves, 0);
  } finally {
    tree.unmount();
    restore();
  }
});

test('family rows can be added and removed', async () => {
  const restore = installApiStubs({
    getEmployeeProfile: async () =>
      profileResponse({
        familyMembers: [
          {
            id: 'fam-1',
            name: 'Gita',
            age: 40,
            occupation: 'Teacher',
            relation: 'Mother',
            sortOrder: 1,
          },
        ],
        branchTransfers: [
          {
            id: 'bt-ui-1',
            fromBranchId: 'WH001',
            fromBranchName: 'Kathmandu (Head Office)',
            toBranchId: 'WH002',
            toBranchName: 'Pokhara Branch',
            transferredBy: 'hr@example.com',
            effectiveDateAD: '2026-11-01',
            reason: 'Branch coverage',
            status: 'APPROVED',
            approvedBy: 'manager@example.com',
            approvedAt: '2026-11-02T09:00:00.000Z',
            decisionNote: null,
            createdAt: '2026-11-12T09:00:00.000Z',
          },
        ],
      }),
    saveEmployeeProfile: async () => profileResponse(),
  });
  const tree = mountDialog();
  try {
    await settle();
    const removeButtons = (): number =>
      document.querySelectorAll('button[title="Remove this family member"]').length;

    assert.equal(removeButtons(), 1, 'the stored row renders');
    assert.match(bodyText(), /Kathmandu \(Head Office\) → Pokhara Branch/);
    assert.match(bodyText(), /Branch coverage/);
    assert.match(bodyText(), /Requested by hr@example\.com/);
    await click(buttonByText('Add family member') as HTMLButtonElement);
    assert.equal(removeButtons(), 2, 'a new row is appended');

    await click(
      document.querySelectorAll('button[title="Remove this family member"]')[0] as HTMLElement
    );
    assert.equal(removeButtons(), 1, 'the removed row is gone');
    assert.equal(
      (document.querySelector('tbody tr input') as HTMLInputElement).value,
      '',
      'the remaining row is the blank one that was just added'
    );
  } finally {
    tree.unmount();
    restore();
  }
});

test('the employee default cost centre is branch-filtered and saved with the master', async () => {
  let masterArgs: unknown[] = [];
  const restore = installApiStubs({
    getCostCenters: async () => [
      { id: 'cc-own', code: 'CC-1', name: 'Branch centre', branchId: employee.branchId, active: true },
      { id: 'cc-other', code: 'CC-2', name: 'Other centre', branchId: 'WH002', active: true },
      { id: 'cc-shared', code: 'CC-S', name: 'Shared centre', branchId: null, active: true },
    ],
    getEmployeeProfile: async () => profileResponse(),
    updateEmployee: async (...received: unknown[]) => {
      masterArgs = received;
      return employee;
    },
    saveEmployeeProfile: async () => profileResponse(),
  });
  const tree = mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(EmployeeProfileDialog, {
        employee: { ...employee, defaultCostCenterId: 'cc-own' } as EmployeeRecord,
        canManage: true,
        onClose: () => undefined,
      })
    )
  );
  try {
    await settle();
    const select = document.querySelector(
      'select[aria-label="Employee default cost centre"]'
    ) as HTMLSelectElement | null;
    assert.ok(select, 'the employee default centre is editable');
    assert.equal(select.value, 'cc-own');
    const values = Array.from(select.options).map((option) => option.value);
    assert.ok(values.includes('cc-shared'), 'a shared centre is selectable');
    assert.equal(values.includes('cc-other'), false, 'another branch centre is excluded');

    await choose(select!, 'cc-shared');
    await click(buttonByText('Save profile') as HTMLButtonElement);
    await settle();
    const master = masterArgs[1] as Record<string, unknown>;
    assert.equal(master.defaultCostCenterId, 'cc-shared');
  } finally {
    tree.unmount();
    restore();
  }
});

test('saving sends the edited rows and normalises empty scalars to null', async () => {
  let args: unknown[] = [];
  // The dialog owns the HR master fields too (the merged edit path), so Save
  // also patches the employee record.
  let masterArgs: unknown[] = [];
  const restore = installApiStubs({
    getEmployeeProfile: async () => profileResponse(),
    updateEmployee: async (...received: unknown[]) => {
      masterArgs = received;
      return employee;
    },
    saveEmployeeProfile: async (...received: unknown[]) => {
      args = received;
      return profileResponse({
        familyMembers: [
          { id: 'fam-9', name: 'Sita', age: 30, occupation: null, relation: null, sortOrder: 1 },
        ],
      });
    },
  });
  const tree = mountDialog();
  try {
    await settle();
    await click(buttonByText('Add family member') as HTMLButtonElement);

    const row = Array.from(document.querySelectorAll('tbody tr input')) as HTMLInputElement[];
    await typeInto(row[0], '  Sita  ');
    await typeInto(row[1], '30');

    await click(buttonByText('Save profile') as HTMLButtonElement);
    await settle();

    assert.equal(args.length, 3, 'saveEmployeeProfile(id, payload, branchId)');
    assert.equal(args[0], employee.id);
    assert.equal(args[2], employee.branchId);
    const payload = args[1] as Record<string, any>;
    assert.deepEqual(payload.familyMembers, [
      { name: 'Sita', age: 30, occupation: null, relation: null },
    ]);
    assert.equal(payload.fatherName, null, 'an empty scalar is sent as null');
    assert.deepEqual(payload.experience, []);
    assert.deepEqual(payload.references, []);
    assert.match(bodyText(), /Profile saved/);
    assert.equal(masterArgs[0], employee.id, 'the master update targets the same employee');
    const master = masterArgs[1] as Record<string, unknown>;
    assert.equal(master.monthlySalary, null, 'an empty salary is sent as null, not 0');
    assert.equal(master.tdsApplicable, true, 'a non-SSF employee defaults to TDS applicable');
  } finally {
    tree.unmount();
    restore();
  }
});

test('the new employee form creates only an HR Self Service login and shows the one-time password', async () => {
  let createPayload: Record<string, any> = {};
  const restore = installApiStubs({
    getEmployeeProfile: async () => profileResponse(),
    getCostCenters: async () => [],
    createEmployee: async (...received: unknown[]) => {
      const input = received[0] as Record<string, any>;
      createPayload = input;
      return {
        id: 'emp-created',
        employeeCode: input.employeeCode,
        name: input.name,
        branchId: input.branchId,
        login: {
          email: 'new@example.com',
          role: 'HR_SELF_SERVICE',
          temporaryPassword: 'OneTime#1',
        },
      } as any;
    },
    saveEmployeeProfile: async () => profileResponse({ employeeId: 'emp-created' }),
    updateEmployee: async () => ({ id: 'emp-created', employeeCode: 'SOB-UI-1', name: 'New Login UI', branchId: 'WH001' }),
  });
  const tree = mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(EmployeeProfileDialog, {
        employee: null,
        canManage: true,
        onClose: () => undefined,
        branches: [{ id: 'WH001', name: 'Head Office', isHeadquarters: true }],
        defaultBranchId: 'WH001',
        userOptions: [],
      })
    )
  );
  try {
    await settle();
    assert.match(bodyText(), /Create login \(HR Self Service\)/);
    assert.doesNotMatch(bodyText(), /Login role/);

    const codeInput = document.querySelector('input[placeholder="EMP-0001"]') as HTMLInputElement | null;
    assert.ok(codeInput);
    await typeInto(codeInput!, 'SOB-UI-1');
    const nameLabel = Array.from(document.querySelectorAll('label')).find((label) =>
      (label.textContent || '').includes('Full name')
    );
    const nameInput = nameLabel?.parentElement?.querySelector('input') as HTMLInputElement | null;
    assert.ok(nameInput);
    await typeInto(nameInput!, 'New Login UI');

    const loginLabel = Array.from(document.querySelectorAll('label')).find((label) =>
      (label.textContent || '').includes('Create login (HR Self Service)')
    );
    const checkbox = loginLabel?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    assert.ok(checkbox);
    await click(checkbox!);
    await settle();

    await click(buttonByText('Create employee') as HTMLButtonElement);
    await settle(5);

    assert.equal(createPayload.createLogin, true);
    assert.equal(Object.prototype.hasOwnProperty.call(createPayload, 'loginRole'), false);
    assert.match(bodyText(), /Login created for new@example.com/);
    assert.match(bodyText(), /OneTime#1/);
  } finally {
    tree.unmount();
    restore();
  }
});

test('the reporting manager picker lists active same-branch peers, shows the assigned manager and saves the change', async () => {
  let masterArgs: unknown[] = [];
  const restore = installApiStubs({
    getCostCenters: async () => [],
    getEmployeeProfile: async () => profileResponse(),
    getEmployees: async () => [
      person({ id: 'emp-f1-ui-1', employeeCode: 'F1-UI-1', name: 'Dialog Employee', reportingManagerId: 'mgr-1' }),
      person({ id: 'mgr-1', employeeCode: 'MGR-1', name: 'Manager One' }),
      person({ id: 'mgr-2', employeeCode: 'MGR-2', name: 'Manager Two' }),
      person({ id: 'inactive-1', employeeCode: 'MGR-3', name: 'Inactive Manager', isActive: false }),
    ],
    saveEmployeeProfile: async () => profileResponse(),
    updateEmployee: async (...received: unknown[]) => {
      masterArgs = received;
      return employee;
    },
  });
  const tree = mountTree(
    createElement(
      DialogProvider,
      null,
      createElement(EmployeeProfileDialog, {
        employee: person({ id: 'emp-f1-ui-1', employeeCode: 'F1-UI-1', name: 'Dialog Employee', reportingManagerId: 'mgr-1' }),
        canManage: true,
        onClose: () => undefined,
      })
    )
  );
  try {
    await settle(5);
    const select = document.querySelector('select[aria-label="Reporting manager"]') as HTMLSelectElement | null;
    assert.ok(select, 'the reporting manager picker renders');
    assert.equal(select!.value, 'mgr-1', 'the assigned manager is selected when editing');
    const values = Array.from(select!.options).map((option) => option.value);
    assert.ok(values.includes('mgr-1'));
    assert.ok(values.includes('mgr-2'));
    assert.equal(values.includes('emp-f1-ui-1'), false, 'the employee cannot pick themselves');
    assert.equal(values.includes('inactive-1'), false, 'inactive employees are not eligible');

    await choose(select!, 'mgr-2');
    await click(buttonByText('Save profile') as HTMLButtonElement);
    await settle(5);
    const master = masterArgs[1] as Record<string, unknown>;
    assert.equal(master.reportingManagerId, 'mgr-2');
  } finally {
    tree.unmount();
    restore();
  }
});

test('reporting manager API rejections show as readable field errors instead of a generic dialog', async () => {
  const cases = [
    'An employee cannot report to themselves.',
    'Reporting manager must be an active employee.',
    'Reporting manager must be in the same branch as the employee.',
    'Reporting manager would create a reporting cycle.',
  ];
  for (const message of cases) {
    const restore = installApiStubs({
      getCostCenters: async () => [],
      getEmployeeProfile: async () => profileResponse(),
      getEmployees: async () => [
        person({ id: 'emp-f1-ui-1', employeeCode: 'F1-UI-1', name: 'Dialog Employee' }),
        person({ id: 'mgr-2', employeeCode: 'MGR-2', name: 'Manager Two' }),
      ],
      saveEmployeeProfile: async () => profileResponse(),
      updateEmployee: async () => {
        throw new Error(message);
      },
    });
    const tree = mountTree(
      createElement(
        DialogProvider,
        null,
        createElement(EmployeeProfileDialog, {
          employee: person({ id: 'emp-f1-ui-1', employeeCode: 'F1-UI-1', name: 'Dialog Employee' }),
          canManage: true,
          onClose: () => undefined,
        })
      )
    );
    try {
      await settle(5);
      await click(buttonByText('Save profile') as HTMLButtonElement);
      await settle(5);
      const alert = document.querySelector('[role="alert"]');
      assert.ok(alert, 'the field error must render');
      assert.match(alert!.textContent || '', new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.doesNotMatch(bodyText(), /Failed to save the employee/);
    } finally {
      tree.unmount();
      restore();
    }
  }
});

test('the employee directory shows managers, direct reports and one-level chain navigation', async () => {
  const directory = [
    person({ id: 'dir-1', employeeCode: 'DIR-1', name: 'Directory Manager' }),
    person({ id: 'dir-2', employeeCode: 'DIR-2', name: 'Directory Lead', reportingManagerId: 'dir-1' }),
    person({ id: 'dir-3', employeeCode: 'DIR-3', name: 'Directory Staff', reportingManagerId: 'dir-2' }),
  ];
  const restore = installApiStubs({
    getEmployees: async () => directory,
    getEmployeeUserOptions: async () => [],
    getHrOrgMasters: async () => [],
  });
  const tree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [{ id: 'WH001', code: 'WH001', name: 'Head Office', location: 'Kathmandu', phone: '', isHeadquarters: true, active: true }] } },
      createElement(DialogProvider, null, createElement(EmployeeDirectory, { currentUser: smokeUser, dateMode: 'AD' }))
    )
  );
  try {
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Directory Lead')),
      'the directory rows render'
    );
    const text = () => tree.container.textContent || '';
    assert.match(text(), /Reporting manager/);
    assert.match(text(), /Directory Manager \(DIR-1\)/);

    const open = tree.container.querySelector(
      'button[aria-label="Reporting line for Directory Lead"]'
    ) as HTMLButtonElement | null;
    assert.ok(open, 'the hierarchy action renders');
    await click(open!);
    assert.ok(await settleUntil(() => text().includes('Reporting hierarchy')));
    assert.ok(text().includes('Up to manager: Directory Manager (DIR-1)'));
    assert.ok(text().includes('Direct report: Directory Staff (DIR-3)'));

    await click(buttonByText('Direct report: Directory Staff (DIR-3)') as HTMLButtonElement);
    assert.ok(await settleUntil(() => text().includes('Up to manager: Directory Lead (DIR-2)')));
    await click(buttonByText('Up to manager: Directory Lead (DIR-2)') as HTMLButtonElement);
    assert.ok(await settleUntil(() => text().includes('Direct report: Directory Staff (DIR-3)')));
  } finally {
    tree.unmount();
    restore();
  }
});

test('the org chart shows each employee manager and supports up and down hierarchy walk', async () => {
  const catalogue = {
    designations: [
      {
        id: 'des-ceo',
        name: 'Chief Executive Officer',
        code: 'DES-01',
        departmentId: 'dept-1',
        department: 'Executive',
        grade: 'G10',
        careerBand: 'Leadership',
        bandMin: 100000,
        bandMax: 200000,
        reportsToId: null,
        reportsTo: null,
        reportsToLabel: 'Board of Directors',
        dottedLineTo: null,
        branchScope: 'All',
        systemRole: null,
        responsibilities: null,
        phase: null,
        roleStatus: null,
        changeNote: null,
      },
      {
        id: 'des-dev',
        name: 'Developer',
        code: 'DES-02',
        departmentId: 'dept-1',
        department: 'Executive',
        grade: 'G6',
        careerBand: 'Professional',
        bandMin: 40000,
        bandMax: 70000,
        reportsToId: 'des-ceo',
        reportsTo: 'Chief Executive Officer',
        reportsToLabel: null,
        dottedLineTo: null,
        branchScope: 'All',
        systemRole: null,
        responsibilities: null,
        phase: null,
        roleStatus: null,
        changeNote: null,
      },
    ],
    departments: [{ id: 'dept-1', name: 'Executive', code: 'DEPT-1', headId: null, head: null, mandate: null }],
    grades: [],
    clusters: [],
    branchPlan: [],
  } as unknown as HrOrgCatalogue;
  const chartEmployees = [
    {
      id: 'org-1',
      employeeCode: 'ORG-1',
      name: 'Org Boss',
      branchId: 'WH001',
      branchName: 'Head Office',
      department: 'Executive',
      designation: 'Chief Executive Officer',
      designationCode: 'DES-01',
      workStation: null,
      profilePhoto: null,
      designationId: 'des-ceo',
      catalogueDesignation: 'Chief Executive Officer',
      grade: 'G10',
      reportsToId: null,
      reportsTo: null,
      departmentId: 'dept-1',
    },
    {
      id: 'org-2',
      employeeCode: 'ORG-2',
      name: 'Org Dev',
      branchId: 'WH001',
      branchName: 'Head Office',
      department: 'Executive',
      designation: 'Developer',
      designationCode: 'DES-02',
      workStation: null,
      profilePhoto: null,
      designationId: 'des-dev',
      catalogueDesignation: 'Developer',
      grade: 'G6',
      reportsToId: 'des-ceo',
      reportsTo: 'Chief Executive Officer',
      departmentId: 'dept-1',
    },
  ] as unknown as HrOrgChartEmployee[];
  const directory = [
    person({ id: 'org-1', employeeCode: 'ORG-1', name: 'Org Boss', designation: 'Chief Executive Officer' }),
    person({
      id: 'org-2',
      employeeCode: 'ORG-2',
      name: 'Org Dev',
      designation: 'Developer',
      reportingManagerId: 'org-1',
    }),
  ];
  const restore = installApiStubs({
    getHrOrgCatalogue: async () => catalogue,
    getHrOrgChart: async () => chartEmployees,
    getEmployees: async () => directory,
  });
  const tree = mountTree(createElement(OrgChart, { currentUser: smokeUser }));
  try {
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Reporting hierarchy')),
      'the org chart renders its reporting hierarchy'
    );
    const text = () => tree.container.textContent || '';
    assert.match(text(), /Manager: Org Boss/);
    assert.ok(text().includes('Direct report: Org Dev (ORG-2)'));

    await click(buttonByText('Direct report: Org Dev (ORG-2)') as HTMLButtonElement);
    assert.ok(await settleUntil(() => text().includes('Up to manager: Org Boss (ORG-1)')));
    await click(buttonByText('Up to manager: Org Boss (ORG-1)') as HTMLButtonElement);
    assert.ok(await settleUntil(() => text().includes('Direct report: Org Dev (ORG-2)')));
  } finally {
    tree.unmount();
    restore();
  }
});
