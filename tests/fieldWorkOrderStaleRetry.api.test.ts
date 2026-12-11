/**
 * The stale-version contract, on the real wire.
 *
 * PROVES, against a real Express app, real PostgreSQL and the real client API
 * module:
 *   1. `PATCH …/assign` and `POST …/complete` refuse an outdated `row_version`
 *      with **409 { code: 'STALE_VERSION', rowVersion: <current> }**, write
 *      nothing, and accept the version a reloaded `GET …/:id` returns;
 *   2. the work-order screen's reload-and-retry path is driven by that real
 *      refusal — not a hand-written error object — keeps the values the user
 *      typed and succeeds on the second save against the version it reloaded.
 *
 * Only the custody roster and customer picker are stubbed: they are not part of
 * this contract, and the screen's assign/complete/read calls go over HTTP to the
 * app under test, through `fetchJson`'s real error handling.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { act, createElement } from 'react';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setUsers } from '../server/src/state/runtimeState';
import { mountTree } from './harness/mount';
import type { MountedTree } from './harness/mount';
import { FieldWorkOrders } from '../client/src/features/sales/FieldWorkOrders';
import { api } from '../client/src/services/api';
import { setAuthToken } from '../client/src/services/api/http';

dotenv.config();

const BRANCH = 'WO-STALE-BR';
const CUSTOMER = 'WO-STALE-CUS';
const EMPLOYEE_ID = 'wo-stale-tech';
const OTHER_EMPLOYEE_ID = 'wo-stale-tech-2';

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 4, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (work-order version contract)';

const TECH = {
  id: 'wo-stale-tech-user', email: 'wo-stale@example.com', name: 'Stale Tester',
  role: 'FIELD_TECHNICIAN', branchId: BRANCH, allowedBranchIds: [], canSwitchUser: false,
} as any;
/**
 * The screen is the dispatch board as well as a technician's queue, and a
 * technician's list is now scoped to their own visits — so the screen under
 * test is driven by the office account that raises and dispatches the job.
 */
const DISPATCHER = {
  id: 'wo-stale-dispatch-user', email: 'wo-stale-dispatch@example.com', name: 'Stale Dispatcher',
  role: 'BRANCH_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;

const realFetch = globalThis.fetch;
let server: http.Server | null = null;
let port = 0;
let mounted: MountedTree | null = null;

/** The wire, untouched by the screen's fetch shim: real socket, real app. */
async function call(path: string, token: string, init: RequestInit = {}) {
  const response = await realFetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function createOrder(token: string): Promise<any> {
  const created = await call('/api/field-work-orders', token, {
    method: 'POST',
    body: JSON.stringify({
      branchId: BRANCH,
      customerId: CUSTOMER,
      kind: 'INSTALL',
      scheduledDateAd: '2026-11-20',
      notes: 'stale-version contract',
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

async function assign(token: string, id: string, rowVersion: number | undefined, technicianId = EMPLOYEE_ID) {
  return call(`/api/field-work-orders/${id}/assign`, token, {
    method: 'PATCH',
    body: JSON.stringify(technicianId ? { technicianId, rowVersion } : { rowVersion }),
  });
}

async function complete(token: string, id: string, rowVersion: number | undefined, notes = 'finished on site') {
  return call(`/api/field-work-orders/${id}/complete`, token, {
    method: 'POST',
    body: JSON.stringify({ completionNotes: notes, rowVersion }),
  });
}

async function detail(token: string, id: string) {
  const read = await call(`/api/field-work-orders/${id}`, token);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  return read.body;
}

const flush = async (ms = 0) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

const waitFor = async (label: string, predicate: () => boolean) => {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (predicate()) return;
    await flush(10);
  }
  assert.fail(`timed out waiting for ${label}`);
};

const buttonByText = (root: ParentNode, text: string): HTMLButtonElement | null =>
  [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text) || null;

const clickButton = (root: ParentNode, text: string) => {
  const button = buttonByText(root, text);
  assert.ok(button, `expected a "${text}" button`);
  act(() => {
    button!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  });
};

const rowFor = (root: ParentNode, workOrderNo: string): HTMLElement => {
  const row = [...root.querySelectorAll('tr')].find((el) => el.textContent?.includes(workOrderNo));
  assert.ok(row, `expected the ${workOrderNo} row`);
  return row as HTMLElement;
};

const typeInto = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
};

/** Opens the screen against the running app: every work-order call is real HTTP. */
async function openScreen() {
  mounted = mountTree(createElement(FieldWorkOrders, { selectedBranchId: BRANCH, dateMode: 'AD', currentUser: DISPATCHER }));
  await waitFor('the work-order list', () => (mounted!.container.textContent || '').includes('WO-'));
  return mounted;
}

describe('work-order stale version, on the real HTTP surface', { skip: skipNoDb }, () => {
  const realApi = {
    roster: api.getCustodyEmployees,
    customers: api.getCustomers,
  };

  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'WOST', 'Stale version branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, is_demo)
       VALUES ($1, $1, 'Stale version customer', '9800000001', $2, FALSE)
       ON CONFLICT (id) DO NOTHING`,
      [CUSTOMER, BRANCH]
    );
    // Assign names a person from the employee register, so the refusal contract
    // is exercised by the same lookup production uses.
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, department)
       VALUES ($1, 'WST1', 'Sita Stale', $2, 'Field')
       ON CONFLICT (id) DO NOTHING`,
      [EMPLOYEE_ID, BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, department)
       VALUES ($1, 'WST2', 'Gita Stale', $2, 'Field')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_EMPLOYEE_ID, BRANCH]
    );

    setUsers([TECH, DISPATCHER]);
    setPermissionMatrix({ 'field-work-order': { FIELD_TECHNICIAN: true, BRANCH_MANAGER: true } } as any);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;

    // The screen's api module calls relative URLs; point them at the live app so
    // the client path is driven by real responses, real 409s and real storage.
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url || String(input);
      return realFetch(url.startsWith('http') ? url : `http://127.0.0.1:${port}${url}`, init);
    }) as any;
    setAuthToken(issueAuthToken(DISPATCHER));

    // Not part of the contract under test: the roster picker and the customer
    // directory. Everything the stale path touches is real.
    api.getCustodyEmployees = (async () => [
      { id: EMPLOYEE_ID, employee_code: 'WST1', name: 'Sita Stale', department: 'Field', branch_id: BRANCH },
    ]) as any;
    api.getCustomers = (async () => []) as any;
  });

  after(async () => {
    mounted?.unmount();
    mounted = null;
    api.getCustodyEmployees = realApi.roster;
    api.getCustomers = realApi.customers;
    globalThis.fetch = realFetch;
    setAuthToken(null);
    if (server) await new Promise<void>((resolve) => { (server as any).closeAllConnections?.(); server!.close(() => resolve()); });
    if (pool) {
      await pool.query(`DELETE FROM field_work_orders WHERE branch_id = $1`, [BRANCH]);
      await pool.query(`DELETE FROM employees WHERE id = ANY($1::text[])`, [[EMPLOYEE_ID, OTHER_EMPLOYEE_ID]]);
      await pool.query(`DELETE FROM customer_records WHERE id = $1`, [CUSTOMER]);
      await pool.query(`DELETE FROM branches WHERE id = $1`, [BRANCH]);
      await pool.end();
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('assign refuses a stale version with 409 STALE_VERSION and accepts the reloaded one', async () => {
    const token = issueAuthToken(TECH);
    const order = await createOrder(token);
    assert.equal(order.row_version, 1, 'a new order starts at version 1');

    const loaded = await detail(token, order.id);
    assert.equal(loaded.row_version, 1);

    const first = await assign(token, order.id, loaded.row_version);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.row_version, 2, 'a successful assign advances the version');

    // The writer still holds version 1: the server must refuse, name the
    // current version, and leave the row alone.
    const refused = await assign(token, order.id, 1, OTHER_EMPLOYEE_ID);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'STALE_VERSION', 'the refusal carries the machine-readable code');
    assert.equal(refused.body.rowVersion, 2, 'the refusal names the row version the writer must retry with');

    const unchanged = await detail(token, order.id);
    assert.equal(unchanged.row_version, 2, 'a refused assign mutates nothing');
    assert.equal(unchanged.technician_id, EMPLOYEE_ID, 'a refused assign keeps the technician it had, not the one it was given');

    const retried = await assign(token, order.id, refused.body.rowVersion);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.row_version, 3);
    assert.equal(retried.body.technician_id, EMPLOYEE_ID);
  });

  test('complete refuses a stale version with 409 STALE_VERSION and accepts the reloaded one', async () => {
    const token = issueAuthToken(TECH);
    const order = await createOrder(token);
    const assigned = await assign(token, order.id, order.row_version);
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    assert.equal(assigned.body.row_version, 2);

    const loaded = await detail(token, order.id);
    assert.equal(loaded.row_version, 2);

    // Move the row on: the completion the client holds is now outdated.
    const moved = await assign(token, order.id, 2);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.row_version, 3);

    const refused = await complete(token, order.id, loaded.row_version, 'from a stale screen');
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'STALE_VERSION');
    assert.equal(refused.body.rowVersion, 3, 'the refusal names the current version');

    const stillOpen = await detail(token, order.id);
    assert.equal(stillOpen.status, 'ASSIGNED', 'a refused completion does not close the order');
    assert.equal(stillOpen.row_version, 3);
    assert.equal(stillOpen.completed_at, null, 'a refused completion writes no completion stamp');

    const retried = await complete(token, order.id, refused.body.rowVersion, 'finished at the reloaded version');
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.status, 'COMPLETED');
    assert.equal(retried.body.row_version, 4);
    assert.equal(retried.body.completion_notes, 'finished at the reloaded version');
  });

  /**
   * The screen's own path: a real 409 arrives, `fetchJson` attaches the parsed
   * body, the screen reloads `GET …/:id`, keeps the dialog and the chosen
   * technician, and the second save — carrying the reloaded version — wins.
   */
  test('the screen recovers a stale assign in place against the real refusal', async () => {
    const token = issueAuthToken(TECH);
    const order = await createOrder(token);
    const tree = await openScreen();
    const rowText = () => (mounted!.container.textContent || '');
    assert.ok(rowText().includes(order.work_order_no), 'the fresh order is on the board');

    // Another writer moves the row on after this screen loaded it.
    const moved = await assign(token, order.id, 1);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));

    const row = rowFor(tree.container, order.work_order_no);
    clickButton(row, 'Assign');
    await waitFor('the assign dialog', () => !!tree.container.querySelector('[role="dialog"]'));
    const select = tree.container.querySelector('[role="dialog"] select') as HTMLSelectElement;
    assert.ok(select, 'the technician picker is rendered');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, EMPLOYEE_ID);
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });

    clickButton(tree.container, 'Save');
    await waitFor('the refusal banner', () => !!tree.container.querySelector('[role="alert"]'));
    // The banner is immediate; the reloaded version lands in the dialog once the
    // single-order GET returns.
    await waitFor('the dialog to name the reloaded version', () =>
      /version 2/i.test(tree.container.querySelector('[role="dialog"]')?.textContent || '')
    );

    const banner = tree.container.querySelector('[role="alert"]') as HTMLElement;
    assert.match(banner.textContent || '', /changed since you opened it/i, 'the refusal is explained, not swallowed');
    const dialog = tree.container.querySelector('[role="dialog"]') as HTMLElement | null;
    assert.ok(dialog, 'the dialog stays open so the choice is not retyped');
    assert.match(dialog!.textContent || '', /version 2/i, 'the dialog names the version the reload returned');
    assert.equal((dialog!.querySelector('select') as HTMLSelectElement).value, EMPLOYEE_ID, 'the technician is still chosen');

    await waitFor('the save button to leave its busy state', () => !!buttonByText(tree.container, 'Save'));
    clickButton(tree.container, 'Save');
    await waitFor('the dialog to close after the retry', () => !tree.container.querySelector('[role="dialog"]'));

    const stored = await pool!.query(
      `SELECT status, technician_id, row_version FROM field_work_orders WHERE id = $1`,
      [order.id]
    );
    assert.equal(stored.rows[0].status, 'ASSIGNED');
    assert.equal(stored.rows[0].technician_id, EMPLOYEE_ID);
    assert.equal(stored.rows[0].row_version, 3, 'the retry wrote against the reloaded version');
  });

  test('the screen recovers a stale completion in place against the real refusal', async () => {
    const token = issueAuthToken(TECH);
    const order = await createOrder(token);
    const assigned = await assign(token, order.id, 1);
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    const tree = await openScreen();
    const row = rowFor(tree.container, order.work_order_no);
    assert.ok(row.textContent?.includes('ASSIGNED'), 'the board shows the assigned order');

    // The row moves on again behind the screen's back.
    const moved = await assign(token, order.id, 2);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));

    clickButton(rowFor(tree.container, order.work_order_no), 'Complete');
    await waitFor('the complete dialog', () => !!tree.container.querySelector('[role="dialog"]'));
    const notes = tree.container.querySelector('input[placeholder="What was done on site"]') as HTMLInputElement;
    assert.ok(notes, 'the completion notes field is rendered');
    typeInto(notes, 'Replaced the drop cable run');

    clickButton(tree.container, 'Complete visit');
    await waitFor('the refusal banner', () => !!tree.container.querySelector('[role="alert"]'));
    await waitFor('the dialog to name the reloaded version', () =>
      /version 3/i.test(tree.container.querySelector('[role="dialog"]')?.textContent || '')
    );

    const banner = tree.container.querySelector('[role="alert"]') as HTMLElement;
    assert.match(banner.textContent || '', /changed since you opened it/i);
    const dialog = tree.container.querySelector('[role="dialog"]') as HTMLElement | null;
    assert.ok(dialog, 'the completion dialog survives the refusal');
    assert.match(dialog!.textContent || '', /version 3/i, 'the dialog names the version the reload returned');
    const keptNotes = dialog!.querySelector('input[placeholder="What was done on site"]') as HTMLInputElement;
    assert.equal(keptNotes.value, 'Replaced the drop cable run', 'the typed notes are kept');

    await waitFor('the complete button to leave its busy state', () => !!buttonByText(tree.container, 'Complete visit'));
    clickButton(tree.container, 'Complete visit');
    await waitFor('the dialog to close after the retry', () => !tree.container.querySelector('[role="dialog"]'));

    const stored = await pool!.query(
      `SELECT status, completion_notes, row_version FROM field_work_orders WHERE id = $1`,
      [order.id]
    );
    assert.equal(stored.rows[0].status, 'COMPLETED');
    assert.equal(stored.rows[0].completion_notes, 'Replaced the drop cable run');
    assert.equal(stored.rows[0].row_version, 4, 'the retry wrote against the reloaded version');
  });
});
