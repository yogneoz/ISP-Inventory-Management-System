/**
 * The work-order screen sends the row_version it loaded.
 *
 * PROVES, against the mounted screen and a stubbed API:
 *   1. assign and complete carry `rowVersion` from the row the screen is
 *      showing — the same number the phone would complete against, so a web
 *      dispatcher and a technician cannot both win on a stale copy;
 *   2. a 409 the server tags `STALE_VERSION` is not a generic error: the screen
 *      says the order changed and offers a refresh that reloads the list.
 *
 * The first assertion fails on a screen that never sends the version; the
 * second fails on a screen that drops the code and shows the raw message.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { mountTree } from './harness/mount';
import { FieldWorkOrders } from '../client/src/features/sales/FieldWorkOrders';
import { api } from '../client/src/services/api';

const user = {
  id: 'w1-user',
  email: 'wo@example.com',
  name: 'Branch Manager',
  role: 'BRANCH_MANAGER',
  branchId: 'b1',
} as any;

const ORDER = {
  id: 'w1',
  work_order_no: 'WO-1001',
  branch_id: 'b1',
  customer_id: 'c1',
  customer_name: 'Ram Shrestha',
  kind: 'INSTALL',
  status: 'OPEN',
  technician_id: null,
  technician_name: null,
  scheduled_date_ad: '2026-11-20',
  scheduled_date_bs: '2083-08-07 BS',
  ont_serial: null,
  router_serial: null,
  ip_address: null,
  plan_name: null,
  notes: '',
  completion_notes: null,
  completed_at: null,
  row_version: 4,
};

const EMPLOYEE = { id: 'tech-1', employee_code: 'E1', name: 'Sita Technician', department: null, branch_id: 'b1' };

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const setNativeValue = (element: HTMLElement, value: string, prototype: any, event: 'input' | 'change') => {
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!;
  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new window.Event(event, { bubbles: true }));
  });
};

const chooseOption = (root: HTMLElement, value: string) => {
  // The status filter is also a <select>; the dialog's is the one being edited.
  const select = (root.querySelector('[role="dialog"] select') ||
    root.querySelector('select')) as HTMLSelectElement | null;
  assert.ok(select, 'expected the technician select');
  setNativeValue(select, value, window.HTMLSelectElement.prototype, 'change');
};

const typeInto = (input: HTMLInputElement, value: string) => {
  setNativeValue(input, value, window.HTMLInputElement.prototype, 'input');
};

const clickButton = (root: HTMLElement, text: string) => {
  const button = [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text);
  assert.ok(button, `expected a "${text}" button`);
  act(() => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  });
};

describe('the work-order screen sends the version it loaded', () => {
  let mounted: ReturnType<typeof mountTree> | null = null;
  const real = {
    list: api.getFieldWorkOrders,
    roster: api.getCustodyEmployees,
    customers: api.getCustomers,
    assign: api.assignFieldWorkOrder,
    complete: api.completeFieldWorkOrder,
    one: api.getFieldWorkOrder,
  };
  const calls = {
    assign: [] as Array<{ id: string; input: any }>,
    complete: [] as Array<{ id: string; input: any }>,
    loads: 0,
  };

  beforeEach(() => {
    calls.assign.length = 0;
    calls.complete.length = 0;
    calls.loads = 0;
    api.getFieldWorkOrders = (async () => {
      calls.loads += 1;
      return [ORDER];
    }) as any;
    api.getCustodyEmployees = (async () => [EMPLOYEE]) as any;
    api.getCustomers = (async () => []) as any;
    // The reload after a stale refusal: the same order, one version newer.
    api.getFieldWorkOrder = (async () => ({ ...ORDER, row_version: 9 })) as any;
    api.assignFieldWorkOrder = (async (id: string, input: any) => {
      calls.assign.push({ id, input });
      return { ...ORDER, status: 'ASSIGNED', row_version: 5 };
    }) as any;
    api.completeFieldWorkOrder = (async (id: string, input: any) => {
      calls.complete.push({ id, input });
      return { ...ORDER, status: 'COMPLETED', row_version: 5 };
    }) as any;
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = null;
    api.getFieldWorkOrders = real.list;
    api.getCustodyEmployees = real.roster;
    api.getCustomers = real.customers;
    api.assignFieldWorkOrder = real.assign;
    api.completeFieldWorkOrder = real.complete;
    api.getFieldWorkOrder = real.one;
  });

  const open = async () => {
    mounted = mountTree(
      createElement(FieldWorkOrders, { selectedBranchId: 'b1', dateMode: 'AD', currentUser: user })
    );
    await settle();
    return mounted;
  };

  test('assign and complete carry the row_version the screen is showing', async () => {
    const tree = await open();

    clickButton(tree.container, 'Assign');
    await settle();
    clickButton(tree.container, 'Save');
    await settle();
    assert.equal(calls.assign.length, 1, 'the assign request ran');
    assert.equal(
      calls.assign[0].input.rowVersion,
      4,
      `assign must send the loaded row_version (sent ${JSON.stringify(calls.assign[0].input)})`
    );

    clickButton(tree.container, 'Complete');
    await settle();
    clickButton(tree.container, 'Complete visit');
    await settle();
    assert.equal(calls.complete.length, 1, 'the completion request ran');
    assert.equal(
      calls.complete[0].input.rowVersion,
      4,
      `complete must send the loaded row_version (sent ${JSON.stringify(calls.complete[0].input)})`
    );
  });

  test('a stale version says the order changed and offers a refresh', async () => {
    api.completeFieldWorkOrder = (async () => {
      const error = new Error('This work order changed since it was loaded; refresh it and try again.');
      (error as any).status = 409;
      (error as any).body = { message: error.message, code: 'STALE_VERSION', rowVersion: 9 };
      throw error;
    }) as any;

    const tree = await open();
    clickButton(tree.container, 'Complete');
    await settle();
    clickButton(tree.container, 'Complete visit');
    await settle();

    const alert = tree.container.querySelector('[role="alert"]');
    assert.ok(alert, 'the refusal must be visible, never silent');
    const text = alert!.textContent || '';
    assert.match(text, /changed since you opened it/i, `the banner explains the conflict, got: ${text}`);
    assert.match(text, /refresh/i, 'the banner offers a refresh');

    const loadsBefore = calls.loads;
    clickButton(alert as HTMLElement, 'Refresh');
    await settle();
    assert.equal(calls.loads, loadsBefore + 1, 'Refresh reloads the list from the server');
    assert.equal(tree.container.querySelector('[role="alert"]'), null, 'the banner clears once refreshed');
  });

  /**
   * A refused write must not cost the user their typing. The screen reloads the
   * one order, keeps the dialog (and the form state) exactly as it was, and the
   * next save goes out against the reloaded version — one click, no retyping.
   */
  test('a stale assign keeps the entries and the retry succeeds against the reloaded version', async () => {
    let attempts = 0;
    api.assignFieldWorkOrder = (async (id: string, input: any) => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('This work order changed since it was loaded; refresh it and try again.');
        (error as any).status = 409;
        (error as any).body = { message: error.message, code: 'STALE_VERSION', rowVersion: 9 };
        throw error;
      }
      calls.assign.push({ id, input });
      return { ...ORDER, status: 'ASSIGNED', technician_id: 'tech-1', row_version: 10 };
    }) as any;

    const tree = await open();

    clickButton(tree.container, 'Assign');
    await settle();
    chooseOption(tree.container, 'tech-1');
    clickButton(tree.container, 'Save');
    await settle();

    const alert = tree.container.querySelector('[role="alert"]');
    assert.ok(alert, 'the refusal banner is shown');
    assert.match(alert!.textContent || '', /changed since you opened it/i);

    const dialog = tree.container.querySelector('[role="dialog"]');
    assert.ok(dialog, 'the dialog stays open so the entries are not lost');
    const select = dialog!.querySelector('select') as HTMLSelectElement;
    assert.equal(select.value, 'tech-1', 'the chosen technician is still selected');
    assert.match(dialog!.textContent || '', /version 9/i, 'the dialog names the version it reloaded');

    clickButton(tree.container, 'Save');
    await settle();
    assert.equal(calls.assign.length, 1, 'the retry ran');
    assert.equal(calls.assign[0].input.rowVersion, 9, 'the retry sends the reloaded version');
    assert.equal(calls.assign[0].input.technicianId, 'tech-1', 'the retry keeps the chosen technician');
    assert.equal(tree.container.querySelector('[role="dialog"]'), null, 'success closes the dialog');
  });

  test('a stale completion keeps the notes and the retry succeeds against the reloaded version', async () => {
    let attempts = 0;
    api.completeFieldWorkOrder = (async (id: string, input: any) => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('This work order changed since it was loaded; refresh it and try again.');
        (error as any).status = 409;
        (error as any).body = { message: error.message, code: 'STALE_VERSION', rowVersion: 9 };
        throw error;
      }
      calls.complete.push({ id, input });
      return { ...ORDER, status: 'COMPLETED', row_version: 10 };
    }) as any;

    const tree = await open();

    clickButton(tree.container, 'Complete');
    await settle();
    const notes = tree.container.querySelector('input[placeholder="What was done on site"]') as HTMLInputElement;
    assert.ok(notes, 'the completion notes field is there');
    typeInto(notes, 'Replaced the drop cable run');
    clickButton(tree.container, 'Complete visit');
    await settle();

    const dialog = tree.container.querySelector('[role="dialog"]');
    assert.ok(dialog, 'the dialog stays open after the refusal');
    const keptNotes = dialog!.querySelector('input[placeholder="What was done on site"]') as HTMLInputElement;
    assert.equal(keptNotes.value, 'Replaced the drop cable run', 'the typed notes survive the refusal');
    assert.match(dialog!.textContent || '', /version 9/i, 'the dialog names the reloaded version');

    clickButton(tree.container, 'Complete visit');
    await settle();
    assert.equal(calls.complete.length, 1, 'the retry ran');
    assert.equal(calls.complete[0].input.rowVersion, 9, 'the retry sends the reloaded version');
    assert.equal(calls.complete[0].input.completionNotes, 'Replaced the drop cable run', 'the notes are sent');
    assert.equal(tree.container.querySelector('[role="dialog"]'), null, 'success closes the dialog');
  });
});
