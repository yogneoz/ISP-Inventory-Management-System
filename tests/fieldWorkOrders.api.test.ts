/**
 * Field capture — technician work orders over the real request path.
 *
 * PROVES, against a real Express app and real PostgreSQL:
 *   1. a technician can raise an order against a subscriber in their branch,
 *      assign it and complete it, and the row persists COMPLETED with a
 *      completion timestamp and the on-site connection details;
 *   2. a completed order cannot be completed or assigned again (409) — the
 *      state rule lives in the UPDATE, so a retry cannot double-write;
 *   3. validation refusals are 400: an unknown kind, a customer outside the
 *      branch, and a malformed scheduled date;
 *   4. authorization: an account without `field-work-order` is refused on both
 *      read and write, and a branch account cannot read or complete another
 *      branch's order (403).
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix, setUsers } from '../server/src/state/runtimeState';

dotenv.config();

const BRANCH = 'WO-TEST-BR';
const OTHER_BRANCH = 'WO-TEST-OTHER';
const CUSTOMER = 'WO-TEST-CUS';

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
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (work-order writes)';

const TECH = {
  id: 'wo-tech', email: 'wo-tech@example.com', name: 'Field Tech',
  role: 'FIELD_TECHNICIAN', branchId: BRANCH, allowedBranchIds: [], canSwitchUser: false,
} as any;
const OUTSIDER = {
  id: 'wo-outsider', email: 'wo-outsider@example.com', name: 'Other Branch',
  role: 'BRANCH_MANAGER', branchId: OTHER_BRANCH, allowedBranchIds: [OTHER_BRANCH], canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'wo-auditor', email: 'wo-auditor@example.com', name: 'Auditor',
  role: 'AUDITOR', branchId: BRANCH, allowedBranchIds: [], canSwitchUser: false,
} as any;
const MANAGER = {
  id: 'wo-manager', email: 'wo-manager@example.com', name: 'Branch Manager',
  role: 'BRANCH_MANAGER', branchId: BRANCH, allowedBranchIds: [BRANCH], canSwitchUser: false,
} as any;
/** A technician login with no `employees.user_id` link: it has no queue to read. */
const UNLINKED_TECH = {
  id: 'wo-tech-unlinked', email: 'wo-tech-unlinked@example.com', name: 'Unlinked Tech',
  role: 'FIELD_TECHNICIAN', branchId: BRANCH, allowedBranchIds: [], canSwitchUser: false,
} as any;
const TECH_EMPLOYEE = 'wo-emp-tech';
const OTHER_TECH_EMPLOYEE = 'wo-emp-other';
const DEPARTED_EMPLOYEE = 'wo-emp-departed';
const INACTIVE_EMPLOYEE = 'wo-emp-inactive';
const LEAVING_EMPLOYEE = 'wo-emp-leaving';

let server: http.Server | null = null;
let port = 0;

async function call(path: string, token: string, init: RequestInit = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

describe('field work orders (API)', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'WO1', 'Work order branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'WO2', 'Other work order branch', 'Pokhara')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, is_demo)
       VALUES ($1, $1, 'Work order customer', '9800000000', $2, FALSE)
       ON CONFLICT (id) DO NOTHING`,
      [CUSTOMER, BRANCH]
    );
    // The employee link is a real foreign key (`employees.user_id`), so the
    // technician's login needs a row in `users` as well as the in-memory one.
    await pool!.query(
      `INSERT INTO users (id, email, password, name, role, branch_id, status)
       VALUES ($1, $2, 'test-only', 'Field Tech', 'FIELD_TECHNICIAN', $3, 'active')
       ON CONFLICT (id) DO NOTHING`,
      [TECH.id, TECH.email, BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, user_id, is_active)
       VALUES ($1, 'WO-EMP-1', 'Field Tech', $2, $3, TRUE)
       ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, branch_id = EXCLUDED.branch_id`,
      [TECH_EMPLOYEE, BRANCH, TECH.id]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, is_active)
       VALUES ($1, 'WO-EMP-2', 'Second Tech', $2, TRUE)
       ON CONFLICT (id) DO UPDATE SET branch_id = EXCLUDED.branch_id`,
      [OTHER_TECH_EMPLOYEE, BRANCH]
    );
    // A visit is new work, so the person it names must still be at the branch:
    // one leaver, one deactivated account, and one working out notice.
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, is_active, separation_date_ad)
       VALUES ($1, 'WO-EMP-3', 'Gone Tech', $3, TRUE, '2020-01-31'::date),
              ($2, 'WO-EMP-4', 'Inactive Tech', $3, FALSE, NULL)
       ON CONFLICT (id) DO UPDATE
         SET is_active = EXCLUDED.is_active, separation_date_ad = EXCLUDED.separation_date_ad`,
      [DEPARTED_EMPLOYEE, INACTIVE_EMPLOYEE, BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, is_active, separation_date_ad)
       VALUES ($1, 'WO-EMP-5', 'Leaving Soon', $2, TRUE, '2099-12-31'::date)
       ON CONFLICT (id) DO UPDATE SET separation_date_ad = EXCLUDED.separation_date_ad`,
      [LEAVING_EMPLOYEE, BRANCH]
    );
    setUsers([TECH, OUTSIDER, AUDITOR, MANAGER, UNLINKED_TECH]);
    setPermissionMatrix({
      'field-work-order': { FIELD_TECHNICIAN: true, BRANCH_MANAGER: true, AUDITOR: false },
    } as any);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => { (server as any).closeAllConnections?.(); server!.close(() => resolve()); });
    if (pool) {
      await pool.query('DELETE FROM field_work_orders WHERE branch_id = ANY($1::text[])', [[BRANCH, OTHER_BRANCH]]);
      await pool.query('DELETE FROM customer_records WHERE id = $1', [CUSTOMER]);
      await pool.query('DELETE FROM employees WHERE id = ANY($1::text[])', [
        [TECH_EMPLOYEE, OTHER_TECH_EMPLOYEE, DEPARTED_EMPLOYEE, INACTIVE_EMPLOYEE, LEAVING_EMPLOYEE],
      ]);
      await pool.query('DELETE FROM users WHERE id = $1', [TECH.id]);
      await pool.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH, OTHER_BRANCH]]);
    }
    setUsers([]);
    setPermissionMatrix({});
  });

  test('a technician raises, assigns and completes a visit against a subscriber', async () => {
    const token = issueAuthToken(TECH);
    const created = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({
        branchId: BRANCH,
        customerId: CUSTOMER,
        kind: 'install',
        scheduledDateAd: '2026-11-20',
        notes: 'New FTTH drop',
      }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.match(created.body.work_order_no, /^WO-\d{6}-\d{4}$/);
    assert.equal(created.body.status, 'OPEN');
    assert.equal(created.body.customer_name, 'Work order customer');
    assert.equal(created.headers.get('cache-control'), 'private, no-store');
    const id = created.body.id;

    const assigned = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: TECH_EMPLOYEE, technicianName: 'Field Tech' }),
    });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.body.status, 'ASSIGNED');

    const completed = await call(`/api/field-work-orders/${id}/complete`, token, {
      method: 'POST',
      body: JSON.stringify({
        completionNotes: 'Installed ONT, customer online.',
        ontSerial: 'ONT-12345',
        ipAddress: '10.10.20.31',
        planName: '100 Mbps',
      }),
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.status, 'COMPLETED');
    assert.ok(completed.body.completed_at, 'completion stamp is written');
    assert.equal(completed.body.ont_serial, 'ONT-12345');

    const persisted = await pool!.query(
      `SELECT status, completion_notes, completed_at FROM field_work_orders WHERE id = $1`,
      [id]
    );
    assert.equal(persisted.rows[0].status, 'COMPLETED');
    assert.ok(persisted.rows[0].completed_at);
  });

  test('a completed visit cannot be completed or reassigned again', async () => {
    const token = issueAuthToken(TECH);
    const list = await call('/api/field-work-orders?status=COMPLETED', token);
    assert.equal(list.status, 200);
    const id = list.body[0].id;
    const again = await call(`/api/field-work-orders/${id}/complete`, token, {
      method: 'POST',
      body: JSON.stringify({ completionNotes: 'second attempt' }),
    });
    assert.equal(again.status, 409);
    const assign = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianName: 'Someone Else' }),
    });
    assert.equal(assign.status, 409);
  });

  test('validation refuses an unknown kind, a foreign customer and a bad date', async () => {
    const token = issueAuthToken(TECH);
    const badKind = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'TELEPORT', scheduledDateAd: '2026-11-20' }),
    });
    assert.equal(badKind.status, 400);
    const badCustomer = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: 'NO-SUCH-CUSTOMER', kind: 'SERVICE', scheduledDateAd: '2026-11-20' }),
    });
    assert.equal(badCustomer.status, 400);
    const badDate = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '20-11-2026' }),
    });
    assert.equal(badDate.status, 400);
    const stillEmpty = await pool!.query(`SELECT count(*)::int AS n FROM field_work_orders WHERE kind = 'TELEPORT'`);
    assert.equal(stillEmpty.rows[0].n, 0);
  });

  test('permission and branch scope are enforced on reads and writes', async () => {
    const techToken = issueAuthToken(TECH);
    const created = await call('/api/field-work-orders', techToken, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-21' }),
    });
    assert.equal(created.status, 201);
    const id = created.body.id;

    const noPerm = await call('/api/field-work-orders', issueAuthToken(AUDITOR));
    assert.equal(noPerm.status, 403);
    const noPermWrite = await call('/api/field-work-orders', issueAuthToken(AUDITOR), {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-21' }),
    });
    assert.equal(noPermWrite.status, 403);

    const outsider = issueAuthToken(OUTSIDER);
    const crossRead = await call(`/api/field-work-orders/${id}`, outsider);
    assert.equal(crossRead.status, 403);
    const crossComplete = await call(`/api/field-work-orders/${id}/complete`, outsider, {
      method: 'POST',
      body: JSON.stringify({ completionNotes: 'not mine' }),
    });
    assert.equal(crossComplete.status, 403);
    const crossBranchCreate = await call('/api/field-work-orders', outsider, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-21' }),
    });
    assert.equal(crossBranchCreate.status, 403);

    const outsiderList = await call('/api/field-work-orders', outsider);
    assert.equal(outsiderList.status, 200);
    assert.equal(outsiderList.body.length, 0, 'the list is branch-scoped, not filtered after the fact');
  });

  /**
   * The phone downloads a job with its `row_version` and completes against it.
   * The web dispatch/complete/cancel writes run on the same row, so each has to
   * advance the version — otherwise a phone holding version 1 still matches
   * after a dispatcher reassigned the job, and a stale completion lands
   * silently. A caller that sends the version it loaded gets a 409 instead.
   */
  test('a stale rowVersion is refused instead of overwriting the newer row', async () => {
    const token = issueAuthToken(TECH);
    const created = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-22' }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.row_version, 1, 'a new order starts at version 1');
    const id = created.body.id;

    const assigned = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: TECH_EMPLOYEE, technicianName: 'Field Tech' }),
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    assert.equal(assigned.body.row_version, 2, 'a web assignment advances the version the phone downloaded');

    const staleAssign = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianName: 'Field Tech', rowVersion: 1 }),
    });
    assert.equal(staleAssign.status, 409, JSON.stringify(staleAssign.body));
    assert.equal(staleAssign.body.code, 'STALE_VERSION');
    assert.equal(staleAssign.body.rowVersion, 2, 'the conflict names the version the row is actually at');

    const untouched = await pool!.query(`SELECT row_version FROM field_work_orders WHERE id = $1`, [id]);
    assert.equal(untouched.rows[0].row_version, 2, 'the refused write changed nothing');

    const currentAssign = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianName: 'Field Tech', rowVersion: 2 }),
    });
    assert.equal(currentAssign.status, 200, JSON.stringify(currentAssign.body));
    assert.equal(currentAssign.body.row_version, 3);

    const staleComplete = await call(`/api/field-work-orders/${id}/complete`, token, {
      method: 'POST',
      body: JSON.stringify({ completionNotes: 'from a stale phone', rowVersion: 1 }),
    });
    assert.equal(staleComplete.status, 409, JSON.stringify(staleComplete.body));
    assert.equal(staleComplete.body.code, 'STALE_VERSION');

    const completed = await call(`/api/field-work-orders/${id}/complete`, token, {
      method: 'POST',
      body: JSON.stringify({ completionNotes: 'finished at the current version', rowVersion: 3 }),
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.row_version, 4, 'completion advances the version too');

    const cancellable = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'DISCONNECT', scheduledDateAd: '2026-11-22' }),
    });
    assert.equal(cancellable.status, 201, JSON.stringify(cancellable.body));
    const cancelId = cancellable.body.id;
    const staleCancel = await call(`/api/field-work-orders/${cancelId}/cancel`, token, {
      method: 'POST',
      body: JSON.stringify({ rowVersion: 9 }),
    });
    assert.equal(staleCancel.status, 409, JSON.stringify(staleCancel.body));
    assert.equal(staleCancel.body.code, 'STALE_VERSION');
    const cancelled = await call(`/api/field-work-orders/${cancelId}/cancel`, token, {
      method: 'POST',
      body: JSON.stringify({ rowVersion: 1 }),
    });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.row_version, 2, 'cancellation advances the version as well');
  });

  /**
   * The insert has always persisted `scheduled_date_bs` next to the AD date, but
   * the projection dropped it, so every list and export carried only half of a
   * dual-dated order. The response returns the stored value unchanged — not a
   * re-derivation in the browser.
   */
  test('list and detail rows carry the BS date persisted with the order', async () => {
    const token = issueAuthToken(TECH);
    const created = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'INSTALL', scheduledDateAd: '2026-11-23' }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const assigned = await call(`/api/field-work-orders/${created.body.id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: TECH_EMPLOYEE, technicianName: 'Field Tech' }),
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    const stored = await pool!.query(
      `SELECT scheduled_date_ad, scheduled_date_bs FROM field_work_orders WHERE id = $1`,
      [created.body.id]
    );
    const bs = String(stored.rows[0].scheduled_date_bs ?? '');
    assert.ok(bs.trim(), 'the insert persisted a BS date');

    const detail = await call(`/api/field-work-orders/${created.body.id}`, token);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.scheduled_date_bs, bs, 'the detail returns the stored BS date');

    const list = await call('/api/field-work-orders', token);
    assert.equal(list.status, 200);
    const row = list.body.find((entry: any) => entry.id === created.body.id);
    assert.ok(row, 'the new order is in the list');
    assert.equal(row.scheduled_date_bs, bs, 'the list returns the stored BS date');
    if (/^\d{4}-\d{2}-\d{2}$/.test(bs)) {
      assert.notEqual(bs, stored.rows[0].scheduled_date_ad, 'BS is the calendar date, not a copy of the AD date');
    }
  });
  /**
   * The queue a technician opens is their own, not the branch's. The scope comes
   * from the employee record the login is linked to (`employees.user_id`), so a
   * browser cannot widen it by naming a colleague, and the office keeps the
   * branch list with an optional technician filter.
   */
  test("a technician reads only their own queue and cannot name a colleague's", async () => {
    const token = issueAuthToken(TECH);
    const mine = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-24' }),
    });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    const assignedMine = await call(`/api/field-work-orders/${mine.body.id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: TECH_EMPLOYEE, technicianName: 'Field Tech' }),
    });
    assert.equal(assignedMine.status, 200, JSON.stringify(assignedMine.body));

    const theirs = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-24' }),
    });
    assert.equal(theirs.status, 201, JSON.stringify(theirs.body));
    const assignedTheirs = await call(`/api/field-work-orders/${theirs.body.id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: OTHER_TECH_EMPLOYEE, technicianName: 'Second Tech' }),
    });
    assert.equal(assignedTheirs.status, 200, JSON.stringify(assignedTheirs.body));

    const queue = await call('/api/field-work-orders', token);
    assert.equal(queue.status, 200);
    const ids = queue.body.map((row: any) => row.id);
    assert.ok(ids.includes(mine.body.id), "the caller's own visit is in the queue");
    assert.ok(!ids.includes(theirs.body.id), "a colleague's visit is not");
    assert.ok(
      queue.body.every((row: any) => row.technician_id === TECH_EMPLOYEE),
      'every row belongs to the caller'
    );

    const peek = await call(`/api/field-work-orders?technicianId=${OTHER_TECH_EMPLOYEE}`, token);
    assert.equal(peek.status, 403, 'a technician cannot ask for another queue');
    assert.match(peek.body.message, /own queue/);
  });

  test('the office keeps the branch list and can narrow it to one technician', async () => {
    const token = issueAuthToken(MANAGER);
    const all = await call('/api/field-work-orders', token);
    assert.equal(all.status, 200);
    const technicians = new Set(all.body.map((row: any) => row.technician_id));
    assert.ok(technicians.has(TECH_EMPLOYEE), 'the branch list carries the first technician');
    assert.ok(technicians.has(OTHER_TECH_EMPLOYEE), 'and the second');

    const narrowed = await call(`/api/field-work-orders?technicianId=${OTHER_TECH_EMPLOYEE}`, token);
    assert.equal(narrowed.status, 200);
    assert.ok(narrowed.body.length > 0);
    assert.ok(narrowed.body.every((row: any) => row.technician_id === OTHER_TECH_EMPLOYEE));
  });

  test('a technician login with no employee record has no queue', async () => {
    const res = await call('/api/field-work-orders', issueAuthToken(UNLINKED_TECH));
    assert.equal(res.status, 403);
    assert.match(res.body.message, /employee record/);
  });

  /**
   * A visit is new work. The person it names must still be at the branch: an
   * inactive account or a separation date already passed is refused on create
   * and on reassignment, and leaves the row untouched; someone working out their
   * notice is still on the roster and stays assignable.
   */
  test('a visit cannot be dispatched to an employee who has left', async () => {
    const token = issueAuthToken(MANAGER);
    const created = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({ branchId: BRANCH, customerId: CUSTOMER, kind: 'SERVICE', scheduledDateAd: '2026-11-25' }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;

    const departed = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: DEPARTED_EMPLOYEE, technicianName: 'Gone Tech' }),
    });
    assert.equal(departed.status, 400, JSON.stringify(departed.body));
    assert.match(departed.body.message, /has left/);

    const inactive = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: INACTIVE_EMPLOYEE, technicianName: 'Inactive Tech' }),
    });
    assert.equal(inactive.status, 400, JSON.stringify(inactive.body));
    assert.match(inactive.body.message, /inactive/);

    const untouched = await pool!.query('SELECT status, technician_id FROM field_work_orders WHERE id = $1', [id]);
    assert.equal(untouched.rows[0].status, 'OPEN', 'a refused assignment leaves the visit open');
    assert.equal(untouched.rows[0].technician_id, null, 'and names nobody');

    const creating = await call('/api/field-work-orders', token, {
      method: 'POST',
      body: JSON.stringify({
        branchId: BRANCH,
        customerId: CUSTOMER,
        kind: 'SERVICE',
        scheduledDateAd: '2026-11-25',
        technicianId: DEPARTED_EMPLOYEE,
      }),
    });
    assert.equal(creating.status, 400, JSON.stringify(creating.body));
    assert.match(creating.body.message, /has left/);
    const none = await pool!.query('SELECT count(*)::int AS n FROM field_work_orders WHERE technician_id = $1', [
      DEPARTED_EMPLOYEE,
    ]);
    assert.equal(none.rows[0].n, 0, 'a refused create writes no row');

    const leaving = await call(`/api/field-work-orders/${id}/assign`, token, {
      method: 'PATCH',
      body: JSON.stringify({ technicianId: LEAVING_EMPLOYEE, technicianName: 'Leaving Soon' }),
    });
    assert.equal(leaving.status, 200, JSON.stringify(leaving.body));
    assert.equal(leaving.body.technician_id, LEAVING_EMPLOYEE, 'a future separation date is still on the roster');
  });

});
