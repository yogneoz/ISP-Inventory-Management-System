/**
 * P2-1 leave policy engine — real HTTP + PostgreSQL.
 *
 * Covers the policy fields on leave types, half-day and working-day day
 * counting (with branch holidays), monthly accrual (idempotent), year-end
 * carry-forward with cap and expiry, comp-off earned from weekend/holiday
 * attendance, encashment spending the balance, and approval delegation.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { purgeAuditLogs } from './support/purgeAuditLogs';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({
      connectionString: testDatabaseConnectionString() ?? undefined,
      max: 4,
      connectionTimeoutMillis: 2000,
    });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const BR = 'lp-branch';
const OTHER_BR = 'lp-other-branch';
const HOLIDAY = '2026-03-04'; // Wednesday

const ADMIN = {
  id: 'lp-admin',
  email: 'lp-admin@example.com',
  name: 'LP Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;

const MANAGER = {
  id: 'lp-manager',
  email: 'lp-manager@example.com',
  name: 'LP Manager',
  role: 'HR_MANAGER',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;

const OFFICER = {
  id: 'lp-officer',
  email: 'lp-officer@example.com',
  name: 'LP Officer',
  role: 'HR_OFFICER',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;

const DELEGATE_USER_ID = 'lp-delegate-user';
const DELEGATE_USER = {
  id: DELEGATE_USER_ID,
  email: 'lp-delegate-user@example.com',
  name: 'LP Delegate User',
  role: 'FRONT_DESK',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;

describe('leave policy engine (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const managerToken = issueAuthToken(MANAGER);
  const officerToken = issueAuthToken(OFFICER);
  const delegateToken = issueAuthToken(DELEGATE_USER);
  const createdTypeIds: string[] = [];

  async function request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    auth?: string | null
  ) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(auth === null ? {} : { authorization: 'Bearer ' + (auth || adminToken) }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* tolerate a non-JSON error body */
    }
    return { status: res.status, json };
  }
  const get = (path: string, auth?: string | null) => request('GET', path, undefined, auth);
  const post = (path: string, body: unknown, auth?: string | null) =>
    request('POST', path, body, auth);
  const patch = (path: string, body: unknown, auth?: string | null) =>
    request('PATCH', path, body, auth);
  const del = (path: string, auth?: string | null) => request('DELETE', path, undefined, auth);

  async function createType(body: Record<string, unknown>, auth?: string | null) {
    const res = await post('/api/hr/leave-types', body, auth);
    if (res.status === 201 && res.json?.id) createdTypeIds.push(res.json.id);
    return res;
  }

  async function balanceFor(employeeId: string, leaveTypeId: string, year: number) {
    const res = await get(
      `/api/hr/leave-balances?branchId=${BR}&employeeId=${employeeId}&leaveTypeId=${leaveTypeId}&year=${year}`
    );
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json[0];
  }

  async function cleanup() {
    if (!pool) return;
    await pool.query(
      "DELETE FROM hr_leave_requests WHERE employee_id LIKE 'lp-emp-%'"
    );
    await pool.query(
      "DELETE FROM hr_leave_encashments WHERE employee_id LIKE 'lp-emp-%'"
    );
    await pool.query("DELETE FROM hr_leave_balances WHERE employee_id LIKE 'lp-emp-%'");
    await pool.query(
      "DELETE FROM hr_leave_delegations WHERE delegator_employee_id LIKE 'lp-emp-%' OR delegate_employee_id LIKE 'lp-emp-%'"
    );
    if (createdTypeIds.length > 0) {
      await pool.query('DELETE FROM hr_leave_types WHERE id = ANY($1::varchar[])', [createdTypeIds]);
    }
    await pool.query("DELETE FROM hr_attendance WHERE branch_id = ANY($1::varchar[])", [[BR, OTHER_BR]]);
    await pool.query("DELETE FROM hr_holidays WHERE branch_id = ANY($1::varchar[])", [[BR, OTHER_BR]]);
    await pool.query("DELETE FROM employees WHERE id LIKE 'lp-emp-%'");
    await pool.query("DELETE FROM users WHERE id LIKE 'lp-%'");
    await pool.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [[BR, OTHER_BR]]);
    await purgeAuditLogs(pool, 'DELETE FROM audit_logs WHERE branch_id = ANY($1::varchar[])', [
      [BR, OTHER_BR],
    ]);
    await purgeAuditLogs(
      pool,
      "DELETE FROM audit_logs WHERE user_email LIKE 'lp-%@example.com'"
    );
  }

  before(async () => {
    await cleanup();
    createdTypeIds.length = 0;
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'LPBR', 'LP Branch', 'Test'), ($2, 'LPOB', 'LP Other Branch', 'Test')`,
      [BR, OTHER_BR]
    );
    await pool!.query(
      `INSERT INTO users (id, email, password, name, role, branch_id, allowed_branch_ids, status)
       VALUES ($1, $2, 'test-not-a-real-hash', $3, $4, $5, ARRAY[$5::varchar]::text[], 'active')`,
      [DELEGATE_USER.id, DELEGATE_USER.email, DELEGATE_USER.name, DELEGATE_USER.role, BR]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, user_id, department)
       VALUES ('lp-emp-1', 'LP-001', 'LP One', $1, NULL, 'Operations'),
              ('lp-emp-3', 'LP-003', 'LP Three', $1, $2, 'Operations'),
              ('lp-emp-other', 'LP-004', 'LP Other', $3, NULL, 'Operations')`,
      [BR, DELEGATE_USER_ID, OTHER_BR]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, user_id, department, reporting_manager_id)
       VALUES ('lp-emp-2', 'LP-002', 'LP Two', $1, NULL, 'Operations', 'lp-emp-1')`,
      [BR]
    );
    await pool!.query(
      `INSERT INTO hr_holidays (id, branch_id, holiday_date_ad, name, is_paid)
       VALUES ('lp-holiday-1', $1, $2::date, 'LP Test Holiday', TRUE)`,
      [BR, HOLIDAY]
    );
    await pool!.query(
      `INSERT INTO hr_attendance (id, employee_id, branch_id, attendance_date_ad, status)
       VALUES ('lp-att-sat', 'lp-emp-1', $1, '2026-03-07', 'PRESENT'),
              ('lp-att-hol', 'lp-emp-1', $1, '2026-03-04', 'PRESENT'),
              ('lp-att-week', 'lp-emp-1', $1, '2026-03-03', 'PRESENT')`,
      [BR]
    );
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));
    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  test('leave type policy fields persist and reject invalid policy shapes', async () => {
    const created = await createType({
      name: 'LP Policy Annual',
      code: 'LP-POL-ANNUAL',
      annualQuotaDays: 15,
      isPaid: true,
      accrualMethod: 'ANNUAL',
      carryForwardEnabled: true,
      maxCarryForwardDays: 5,
      carryForwardExpiryMonth: 3,
      halfDayAllowed: true,
      workingDaysOnly: false,
      isCompOff: false,
      encashable: false,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.accrualMethod, 'ANNUAL');
    assert.equal(Number(created.json.accrualDaysPerMonth), 0);
    assert.equal(created.json.carryForwardEnabled, true);
    assert.equal(Number(created.json.maxCarryForwardDays), 5);
    assert.equal(created.json.carryForwardExpiryMonth, 3);
    assert.equal(created.json.halfDayAllowed, true);
    assert.equal(created.json.workingDaysOnly, false);
    assert.equal(created.json.isCompOff, false);
    assert.equal(created.json.encashable, false);

    const patched = await patch(`/api/hr/leave-types/${created.json.id}`, {
      encashable: true,
      halfDayAllowed: false,
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal(patched.json.encashable, true);
    assert.equal(patched.json.halfDayAllowed, false);
    assert.equal(patched.json.carryForwardEnabled, true, 'omitted policy fields keep their value');

    for (const [label, body] of [
      ['bad accrual method', { name: 'LP Bad 1', code: 'LP-BAD-1', accrualMethod: 'WEEKLY' }],
      [
        'monthly without rate',
        { name: 'LP Bad 2', code: 'LP-BAD-2', accrualMethod: 'MONTHLY', accrualDaysPerMonth: 0 },
      ],
      [
        'carry forward without cap',
        { name: 'LP Bad 3', code: 'LP-BAD-3', carryForwardEnabled: true, maxCarryForwardDays: 0 },
      ],
      [
        'expiry month out of range',
        { name: 'LP Bad 4', code: 'LP-BAD-4', carryForwardExpiryMonth: 13 },
      ],
    ] as Array<[string, any]>) {
      const refused = await post('/api/hr/leave-types', body);
      assert.equal(refused.status, 400, `${label}: ${JSON.stringify(refused.json)}`);
    }
    const viewer = await post('/api/hr/leave-types', { name: 'LP Viewer', code: 'LP-VIEWER' }, officerToken);
    assert.equal(viewer.status, 403, 'a view-only HR officer cannot edit leave types');
  });

  test('half days and working-day counting shape request days and approval spending', async () => {
    const wd = await createType({
      name: 'LP Working Day Leave',
      code: 'LP-WD',
      annualQuotaDays: 5,
      accrualMethod: 'ANNUAL',
      halfDayAllowed: true,
      workingDaysOnly: true,
    });
    assert.equal(wd.status, 201, JSON.stringify(wd.json));

    const balance = await post('/api/hr/leave-balances', {
      employeeId: 'lp-emp-1',
      leaveTypeId: wd.json.id,
      balanceYear: 2026,
      entitlementDays: 4,
    });
    assert.equal(balance.status, 201, JSON.stringify(balance.json));

    // Mon 2 Mar → Sun 8 Mar: five weekdays, minus the Wednesday holiday = 4 days.
    // A half-day start removes 0.5 → 3.5 days.
    const request = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: wd.json.id,
      startDateAD: '2026-03-02',
      endDateAD: '2026-03-08',
      startHalfDay: true,
    });
    assert.equal(request.status, 201, JSON.stringify(request.json));
    assert.equal(Number(request.json.daysCount), 3.5);
    assert.equal(request.json.startHalfDay, true);
    assert.equal(request.json.endHalfDay, false);

    const approved = await post(`/api/hr/leave-requests/${request.json.id}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const after = await balanceFor('lp-emp-1', wd.json.id, 2026);
    assert.equal(Number(after.usedDays), 3.5, 'approval spends the working-day and half-day count');
    assert.equal(Number(after.remainingDays), 0.5);

    // Half-day flags need a type that allows them.
    const annual = await createType({
      name: 'LP Plain Annual',
      code: 'LP-PLAIN',
      annualQuotaDays: 10,
    });
    assert.equal(annual.status, 201, JSON.stringify(annual.json));
    const noHalf = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-2',
      leaveTypeId: annual.json.id,
      startDateAD: '2026-03-02',
      endDateAD: '2026-03-02',
      startHalfDay: true,
    });
    assert.equal(noHalf.status, 400, JSON.stringify(noHalf.json));
    assert.match(noHalf.json.message, /does not allow half-day/i);

    const badFlag = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-2',
      leaveTypeId: annual.json.id,
      startDateAD: '2026-03-02',
      endDateAD: '2026-03-03',
      startHalfDay: 'maybe',
    });
    assert.equal(badFlag.status, 400, JSON.stringify(badFlag.json));

    // Saturday + Sunday contains no working days for a working-day-only type.
    const weekendOnly = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-2',
      leaveTypeId: wd.json.id,
      startDateAD: '2026-03-07',
      endDateAD: '2026-03-08',
    });
    assert.equal(weekendOnly.status, 400, JSON.stringify(weekendOnly.json));
    assert.match(weekendOnly.json.message, /no working days/i);
  });

  test('monthly accrual run is idempotent, branch-scoped and manage-gated', async () => {
    const acc = await createType({
      name: 'LP Monthly Accrual',
      code: 'LP-ACC',
      annualQuotaDays: 18,
      accrualMethod: 'MONTHLY',
      accrualDaysPerMonth: 1.5,
    });
    assert.equal(acc.status, 201, JSON.stringify(acc.json));
    assert.equal(acc.json.accrualMethod, 'MONTHLY');
    assert.equal(Number(acc.json.accrualDaysPerMonth), 1.5);

    const firstRun = await post('/api/hr/leave-policies/run-accrual', {
      year: 2026,
      month: 6,
      branchId: BR,
    });
    assert.equal(firstRun.status, 200, JSON.stringify(firstRun.json));
    assert.equal(firstRun.json.updated, 3, 'three active employees in the branch accrue');

    const june = await balanceFor('lp-emp-1', acc.json.id, 2026);
    assert.equal(Number(june.accruedDays), 9, '6 months × 1.5 days');
    assert.equal(Number(june.entitlementDays), 0);
    assert.equal(Number(june.remainingDays), 9);

    const repeat = await post('/api/hr/leave-policies/run-accrual', {
      year: 2026,
      month: 6,
      branchId: BR,
    });
    assert.equal(repeat.status, 200);
    const juneAgain = await balanceFor('lp-emp-1', acc.json.id, 2026);
    assert.equal(Number(juneAgain.accruedDays), 9, 'a repeated run refreshes, not doubles');

    const sepRun = await post('/api/hr/leave-policies/run-accrual', {
      year: 2026,
      month: 9,
      branchId: BR,
    });
    assert.equal(sepRun.status, 200, JSON.stringify(sepRun.json));
    const sep = await balanceFor('lp-emp-1', acc.json.id, 2026);
    assert.equal(Number(sep.accruedDays), 13.5);

    const otherBalance = await get(
      `/api/hr/leave-balances?branchId=${OTHER_BR}&employeeId=lp-emp-other&leaveTypeId=${acc.json.id}&year=2026`
    );
    assert.equal(otherBalance.status, 200);
    assert.equal(otherBalance.json.length, 0, 'the branch filter excludes other branches');

    const badMonth = await post('/api/hr/leave-policies/run-accrual', {
      year: 2026,
      month: 13,
      branchId: BR,
    });
    assert.equal(badMonth.status, 400);
    const officer = await post(
      '/api/hr/leave-policies/run-accrual',
      { year: 2026, month: 6, branchId: BR },
      officerToken
    );
    assert.equal(officer.status, 403);
    const crossBranch = await post(
      '/api/hr/leave-policies/run-accrual',
      { year: 2026, month: 6, branchId: OTHER_BR },
      managerToken
    );
    assert.equal(crossBranch.status, 403);

    const audits = await pool!.query(
      "SELECT COUNT(*)::int AS count FROM audit_logs WHERE branch_id = $1 AND action = 'RUN_HR_LEAVE_ACCRUAL'",
      [BR]
    );
    assert.equal(audits.rows[0].count, 3, 'each run writes one summary audit row');
  });

  test('carry-forward caps unused days, stores expiry, and expired days stop counting', async () => {
    const cf = await createType({
      name: 'LP Carry Leave',
      code: 'LP-CF',
      annualQuotaDays: 10,
      carryForwardEnabled: true,
      maxCarryForwardDays: 5,
      carryForwardExpiryMonth: 3,
    });
    assert.equal(cf.status, 201, JSON.stringify(cf.json));

    const balance2026 = await post('/api/hr/leave-balances', {
      employeeId: 'lp-emp-1',
      leaveTypeId: cf.json.id,
      balanceYear: 2026,
      entitlementDays: 10,
    });
    assert.equal(balance2026.status, 201, JSON.stringify(balance2026.json));
    const used2026 = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: cf.json.id,
      startDateAD: '2026-04-06',
      endDateAD: '2026-04-08',
    });
    assert.equal(used2026.status, 201, JSON.stringify(used2026.json));
    assert.equal(Number(used2026.json.daysCount), 3);
    const approved2026 = await post(`/api/hr/leave-requests/${used2026.json.id}/approve`, {});
    assert.equal(approved2026.status, 200, JSON.stringify(approved2026.json));

    const run = await post('/api/hr/leave-policies/run-carry-forward', {
      fromYear: 2026,
      branchId: BR,
    });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.equal(run.json.fromYear, 2026);
    assert.equal(run.json.toYear, 2027);
    assert.equal(run.json.carried, 1);
    assert.equal(run.json.totalDays, 5, '7 unused days capped at 5');

    const created2027 = await get(
      `/api/hr/leave-balances?branchId=${BR}&employeeId=lp-emp-1&leaveTypeId=${cf.json.id}&year=2027`
    );
    assert.equal(created2027.status, 200);
    assert.equal(created2027.json.length, 1);
    assert.equal(Number(created2027.json[0].carriedForwardDays), 5);
    assert.equal(created2027.json[0].carryForwardExpiryDate, '2027-03-31');
    assert.equal(Number(created2027.json[0].remainingDays), 5);

    const repeat = await post('/api/hr/leave-policies/run-carry-forward', {
      fromYear: 2026,
      branchId: BR,
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.carried, 1);
    const stillFive = await balanceFor('lp-emp-1', cf.json.id, 2027);
    assert.equal(Number(stillFive.carriedForwardDays), 5, 'repeated run is idempotent');

    // Carried days are usable before the expiry date.
    const spent2027 = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: cf.json.id,
      startDateAD: '2027-02-01',
      endDateAD: '2027-02-02',
    });
    assert.equal(spent2027.status, 201, JSON.stringify(spent2027.json));
    const approved2027 = await post(`/api/hr/leave-requests/${spent2027.json.id}/approve`, {});
    assert.equal(approved2027.status, 200, JSON.stringify(approved2027.json));
    const afterSpend = await balanceFor('lp-emp-1', cf.json.id, 2027);
    assert.equal(Number(afterSpend.usedDays), 2);
    assert.equal(Number(afterSpend.remainingDays), 3);

    // Expired carried days are reported and excluded from remaining and approval.
    const expiredBalance = await post('/api/hr/leave-balances', {
      employeeId: 'lp-emp-2',
      leaveTypeId: cf.json.id,
      balanceYear: 2026,
      entitlementDays: 0,
    });
    assert.equal(expiredBalance.status, 201, JSON.stringify(expiredBalance.json));
    await pool!.query(
      `UPDATE hr_leave_balances
         SET carried_forward_days = 4, carry_forward_expiry_date = '2020-01-01'
       WHERE employee_id = 'lp-emp-2' AND leave_type_id = $1 AND balance_year = 2026`,
      [cf.json.id]
    );
    const expiredView = await balanceFor('lp-emp-2', cf.json.id, 2026);
    assert.equal(Number(expiredView.carriedForwardDays), 4);
    assert.equal(Number(expiredView.expiredCarriedForwardDays), 4);
    assert.equal(Number(expiredView.remainingDays), 0, 'expired carry-forward days do not count');

    const overExpired = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-2',
      leaveTypeId: cf.json.id,
      startDateAD: '2026-04-06',
      endDateAD: '2026-04-06',
    });
    assert.equal(overExpired.status, 201, JSON.stringify(overExpired.json));
    const refused = await post(`/api/hr/leave-requests/${overExpired.json.id}/approve`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(refused.json.message, /Insufficient leave balance/i);

    const officer = await post(
      '/api/hr/leave-policies/run-carry-forward',
      { fromYear: 2026, branchId: BR },
      officerToken
    );
    assert.equal(officer.status, 403);
    const badYear = await post('/api/hr/leave-policies/run-carry-forward', {
      fromYear: 2100,
      branchId: BR,
    });
    assert.equal(badYear.status, 400);
  });

  test('comp-off earns days from weekend and holiday attendance and caps approval', async () => {
    const comp = await createType({
      name: 'LP Comp Off',
      code: 'LP-CO',
      annualQuotaDays: 0,
      isCompOff: true,
      halfDayAllowed: true,
    });
    assert.equal(comp.status, 201, JSON.stringify(comp.json));
    assert.equal(comp.json.isCompOff, true);

    const balance = await post('/api/hr/leave-balances', {
      employeeId: 'lp-emp-1',
      leaveTypeId: comp.json.id,
      balanceYear: 2026,
      entitlementDays: 0,
    });
    assert.equal(balance.status, 201, JSON.stringify(balance.json));
    const listed = await balanceFor('lp-emp-1', comp.json.id, 2026);
    assert.equal(Number(listed.compOffEarnedDays), 2, 'Saturday + branch holiday earn 2 days');
    assert.equal(Number(listed.remainingDays), 2);

    const first = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: comp.json.id,
      startDateAD: '2026-03-09',
      endDateAD: '2026-03-09',
    });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const firstApproved = await post(`/api/hr/leave-requests/${first.json.id}/approve`, {});
    assert.equal(firstApproved.status, 200, JSON.stringify(firstApproved.json));

    const second = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: comp.json.id,
      startDateAD: '2026-03-10',
      endDateAD: '2026-03-10',
    });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.equal(
      (await post(`/api/hr/leave-requests/${second.json.id}/approve`, {})).status,
      200
    );
    const empty = await balanceFor('lp-emp-1', comp.json.id, 2026);
    assert.equal(Number(empty.usedDays), 2);
    assert.equal(Number(empty.remainingDays), 0);

    const third = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: comp.json.id,
      startDateAD: '2026-03-11',
      endDateAD: '2026-03-11',
    });
    assert.equal(third.status, 201, JSON.stringify(third.json));
    const refused = await post(`/api/hr/leave-requests/${third.json.id}/approve`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(refused.json.message, /Insufficient leave balance/i);
  });

  test('encashment deducts remaining days and respects type policy and branch scope', async () => {
    const enc = await createType({
      name: 'LP Encashable Leave',
      code: 'LP-ENC',
      annualQuotaDays: 10,
      encashable: true,
      halfDayAllowed: true,
    });
    assert.equal(enc.status, 201, JSON.stringify(enc.json));
    const balance = await post('/api/hr/leave-balances', {
      employeeId: 'lp-emp-1',
      leaveTypeId: enc.json.id,
      balanceYear: 2026,
      entitlementDays: 10,
    });
    assert.equal(balance.status, 201, JSON.stringify(balance.json));

    const encashed = await post('/api/hr/leave-encashments', {
      employeeId: 'lp-emp-1',
      leaveTypeId: enc.json.id,
      encashYear: 2026,
      days: 4,
      notes: 'Year-end encashment',
    });
    assert.equal(encashed.status, 201, JSON.stringify(encashed.json));
    assert.equal(Number(encashed.json.days), 4);
    assert.equal(encashed.json.employeeCode, 'LP-001');
    assert.equal(encashed.json.leaveTypeCode, 'LP-ENC');
    assert.equal(encashed.json.branchId, BR);

    const after = await balanceFor('lp-emp-1', enc.json.id, 2026);
    assert.equal(Number(after.encashedDays), 4);
    assert.equal(Number(after.usedDays), 0);
    assert.equal(Number(after.remainingDays), 6);

    const tooMany = await post('/api/hr/leave-encashments', {
      employeeId: 'lp-emp-1',
      leaveTypeId: enc.json.id,
      encashYear: 2026,
      days: 7,
    });
    assert.equal(tooMany.status, 409, JSON.stringify(tooMany.json));
    assert.match(tooMany.json.message, /Insufficient leave balance/i);

    const plain = await createType({ name: 'LP Not Encashable', code: 'LP-NOENC', annualQuotaDays: 5 });
    assert.equal(plain.status, 201, JSON.stringify(plain.json));
    await post('/api/hr/leave-balances', {
      employeeId: 'lp-emp-1',
      leaveTypeId: plain.json.id,
      balanceYear: 2026,
      entitlementDays: 5,
    });
    const notAllowed = await post('/api/hr/leave-encashments', {
      employeeId: 'lp-emp-1',
      leaveTypeId: plain.json.id,
      encashYear: 2026,
      days: 1,
    });
    assert.equal(notAllowed.status, 400, JSON.stringify(notAllowed.json));

    const list = await get(`/api/hr/leave-encashments?branchId=${BR}&employeeId=lp-emp-1`);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.ok(list.json.some((row: any) => row.id === encashed.json.id));

    const officer = await post(
      '/api/hr/leave-encashments',
      { employeeId: 'lp-emp-1', leaveTypeId: enc.json.id, encashYear: 2026, days: 1 },
      officerToken
    );
    assert.equal(officer.status, 403);
    const crossEmployee = await post(
      '/api/hr/leave-encashments',
      { employeeId: 'lp-emp-other', leaveTypeId: enc.json.id, encashYear: 2026, days: 1 },
      managerToken
    );
    assert.equal(crossEmployee.status, 403, 'a branch manager cannot encash another branch');

    const removed = await del(`/api/hr/leave-encashments/${encashed.json.id}`);
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    const restored = await balanceFor('lp-emp-1', enc.json.id, 2026);
    assert.equal(Number(restored.encashedDays), 0);
    assert.equal(Number(restored.remainingDays), 10);
  });

  test('approval delegation lets an active delegate decide a manager report request', async () => {
    const delType = await createType({
      name: 'LP Delegation Leave',
      code: 'LP-DEL',
      annualQuotaDays: 10,
    });
    assert.equal(delType.status, 201, JSON.stringify(delType.json));
    for (const employeeId of ['lp-emp-1', 'lp-emp-2']) {
      const balance = await post('/api/hr/leave-balances', {
        employeeId,
        leaveTypeId: delType.json.id,
        balanceYear: 2026,
        entitlementDays: 5,
      });
      assert.equal(balance.status, 201, JSON.stringify(balance.json));
    }

    const delegation = await post('/api/hr/leave-delegations', {
      delegatorEmployeeId: 'lp-emp-1',
      delegateEmployeeId: 'lp-emp-3',
      startDateAD: '2020-01-01',
      endDateAD: '2099-12-31',
      notes: 'Annual leave coverage',
    });
    assert.equal(delegation.status, 201, JSON.stringify(delegation.json));
    assert.equal(delegation.json.isActive, true);
    assert.equal(delegation.json.delegatorEmployeeCode, 'LP-001');
    assert.equal(delegation.json.delegateEmployeeCode, 'LP-003');

    for (const [label, body] of [
      [
        'same employee',
        {
          delegatorEmployeeId: 'lp-emp-1',
          delegateEmployeeId: 'lp-emp-1',
          startDateAD: '2026-01-01',
          endDateAD: '2026-12-31',
        },
      ],
      [
        'cross branch',
        {
          delegatorEmployeeId: 'lp-emp-1',
          delegateEmployeeId: 'lp-emp-other',
          startDateAD: '2026-01-01',
          endDateAD: '2026-12-31',
        },
      ],
      [
        'reversed dates',
        {
          delegatorEmployeeId: 'lp-emp-1',
          delegateEmployeeId: 'lp-emp-3',
          startDateAD: '2026-12-31',
          endDateAD: '2026-01-01',
        },
      ],
    ] as Array<[string, any]>) {
      const refused = await post('/api/hr/leave-delegations', body);
      assert.equal(refused.status, 400, `${label}: ${JSON.stringify(refused.json)}`);
    }
    const officer = await post(
      '/api/hr/leave-delegations',
      {
        delegatorEmployeeId: 'lp-emp-1',
        delegateEmployeeId: 'lp-emp-3',
        startDateAD: '2026-01-01',
        endDateAD: '2026-12-31',
      },
      officerToken
    );
    assert.equal(officer.status, 403);

    // A report of the delegator: the delegate may approve.
    const reportRequest = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-2',
      leaveTypeId: delType.json.id,
      startDateAD: '2026-05-04',
      endDateAD: '2026-05-05',
    });
    assert.equal(reportRequest.status, 201, JSON.stringify(reportRequest.json));
    const approved = await post(
      `/api/hr/leave-requests/${reportRequest.json.id}/approve`,
      { note: 'Covered by delegation' },
      delegateToken
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.status, 'APPROVED');
    assert.equal(approved.json.decidedBy, DELEGATE_USER.email);
    const audit = await pool!.query(
      "SELECT details FROM audit_logs WHERE branch_id = $1 AND action = 'APPROVE_HR_LEAVE_REQUEST' AND details LIKE '%delegated%' ORDER BY timestamp_ad DESC LIMIT 1",
      [BR]
    );
    assert.equal(audit.rows.length, 1, 'the delegated decision is marked in the audit row');

    // A request outside the delegator's reports is refused even for the delegate.
    const nonReport = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-1',
      leaveTypeId: delType.json.id,
      startDateAD: '2026-05-06',
      endDateAD: '2026-05-06',
    });
    assert.equal(nonReport.status, 201, JSON.stringify(nonReport.json));
    const refused = await post(
      `/api/hr/leave-requests/${nonReport.json.id}/approve`,
      {},
      delegateToken
    );
    assert.equal(refused.status, 403, JSON.stringify(refused.json));

    // Deactivating the delegation closes the delegate's path.
    const deactivated = await patch(`/api/hr/leave-delegations/${delegation.json.id}`, {
      isActive: false,
    });
    assert.equal(deactivated.status, 200, JSON.stringify(deactivated.json));
    assert.equal(deactivated.json.isActive, false);
    const anotherReport = await post('/api/hr/leave-requests', {
      employeeId: 'lp-emp-2',
      leaveTypeId: delType.json.id,
      startDateAD: '2026-05-11',
      endDateAD: '2026-05-11',
    });
    assert.equal(anotherReport.status, 201, JSON.stringify(anotherReport.json));
    const blocked = await post(
      `/api/hr/leave-requests/${anotherReport.json.id}/approve`,
      {},
      delegateToken
    );
    assert.equal(blocked.status, 403, JSON.stringify(blocked.json));

    // An expired-date delegation does not authorize either.
    await pool!.query(
      `INSERT INTO hr_leave_delegations (
         id, branch_id, delegator_employee_id, delegate_employee_id,
         start_date_ad, start_date_bs, end_date_ad, end_date_bs, is_active
       ) VALUES ('lp-del-expired', $1, 'lp-emp-1', 'lp-emp-3', '2020-01-01', '2076-09-17 BS', '2020-12-31', '2077-09-16 BS', TRUE)`,
      [BR]
    );
    const expired = await post(
      `/api/hr/leave-requests/${anotherReport.json.id}/approve`,
      {},
      delegateToken
    );
    assert.equal(expired.status, 403, JSON.stringify(expired.json));

    const list = await get(`/api/hr/leave-delegations?branchId=${BR}`);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.ok(list.json.some((row: any) => row.id === delegation.json.id));
    const activeOnly = await get(`/api/hr/leave-delegations?branchId=${BR}&activeOnly=1`);
    assert.equal(activeOnly.status, 200);
    assert.ok(!activeOnly.json.some((row: any) => row.id === delegation.json.id));
  });
});
