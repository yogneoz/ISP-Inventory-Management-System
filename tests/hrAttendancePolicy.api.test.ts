/**
 * P2-5 attendance policy and regularization workflow — real HTTP + PostgreSQL.
 *
 * Covers late/early/undertime/overtime minutes derived from the shift and its
 * grace, and the regularization request/review flow: branch scope, permission
 * gate, one pending request per employee/date, approval applying the corrected
 * day to attendance, and rejection leaving attendance unchanged.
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

const BR = 'ap-branch';
const OTHER_BR = 'ap-other-branch';

const ADMIN = {
  id: 'ap-admin',
  email: 'ap-admin@example.com',
  name: 'AP Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const MANAGER = {
  id: 'ap-manager',
  email: 'ap-manager@example.com',
  name: 'AP Manager',
  role: 'HR_MANAGER',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;
const OTHER_MANAGER = {
  id: 'ap-other-manager',
  email: 'ap-other-manager@example.com',
  name: 'AP Other Manager',
  role: 'HR_MANAGER',
  branchId: OTHER_BR,
  allowedBranchIds: [OTHER_BR],
  canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'ap-auditor',
  email: 'ap-auditor@example.com',
  name: 'AP Auditor',
  role: 'AUDITOR',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;

describe('attendance policy and regularization (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const managerToken = issueAuthToken(MANAGER);
  const otherManagerToken = issueAuthToken(OTHER_MANAGER);
  const auditorToken = issueAuthToken(AUDITOR);
  let shiftId = '';

  async function request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    auth = adminToken
  ) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        authorization: 'Bearer ' + auth,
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
  const get = (path: string, auth = adminToken) => request('GET', path, undefined, auth);
  const post = (path: string, body: unknown, auth = adminToken) => request('POST', path, body, auth);

  async function cleanup() {
    if (!pool) return;
    await pool.query(
      'DELETE FROM hr_attendance_regularizations WHERE branch_id = ANY($1::varchar[])',
      [[BR, OTHER_BR]]
    );
    await pool.query('DELETE FROM hr_attendance WHERE branch_id = ANY($1::varchar[])', [
      [BR, OTHER_BR],
    ]);
    await pool.query("DELETE FROM hr_shifts WHERE code = 'AP-SHIFT'");
    await pool.query("DELETE FROM employees WHERE id LIKE 'ap-emp-%'");
    await pool.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [[BR, OTHER_BR]]);
    await purgeAuditLogs(pool, 'DELETE FROM audit_logs WHERE branch_id = ANY($1::varchar[])', [
      [BR, OTHER_BR],
    ]);
  }

  before(async () => {
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'APBR', 'AP Branch', 'Test'), ($2, 'APOB', 'AP Other Branch', 'Test')`,
      [BR, OTHER_BR]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, department)
       VALUES ('ap-emp-1', 'AP-001', 'AP One', $1, 'Operations'),
              ('ap-emp-2', 'AP-002', 'AP Two', $1, 'Operations'),
              ('ap-emp-other', 'AP-003', 'AP Other', $2, 'Operations')`,
      [BR, OTHER_BR]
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

  test('late, early, undertime and overtime minutes come from the shift and grace', async () => {
    const shift = await post('/api/hr/shifts', {
      code: 'AP-SHIFT',
      name: 'AP Day Shift',
      startTime: '09:00',
      endTime: '17:00',
      graceMinutes: 10,
    });
    assert.equal(shift.status, 201, JSON.stringify(shift.json));
    shiftId = shift.json.id;

    const late = await post('/api/hr/attendance', {
      employeeId: 'ap-emp-1',
      attendanceDateAD: '2027-05-03',
      status: 'PRESENT',
      shiftId,
      checkInTime: '09:15',
      checkOutTime: '17:30',
      overtimeHours: 0,
    });
    assert.equal(late.status, 201, JSON.stringify(late.json));
    assert.equal(late.json.lateMinutes, 5, '15 min late minus 10 min grace');
    assert.equal(late.json.earlyMinutes, 0);
    assert.equal(late.json.undertimeMinutes, 0);
    assert.equal(late.json.overtimeMinutes, 20, '30 min after end minus 10 min grace');

    const early = await post('/api/hr/attendance', {
      employeeId: 'ap-emp-1',
      attendanceDateAD: '2027-05-04',
      status: 'PRESENT',
      shiftId,
      checkInTime: '09:05',
      checkOutTime: '16:40',
      overtimeHours: 0,
    });
    assert.equal(early.status, 201, JSON.stringify(early.json));
    assert.equal(early.json.lateMinutes, 0, 'arrival inside grace is not late');
    assert.equal(early.json.earlyMinutes, 10, '20 min early minus 10 min grace');
    assert.equal(early.json.undertimeMinutes, 15, 'mid-day shortfall beyond late and early');
    assert.equal(early.json.overtimeMinutes, 0);

    const noShift = await post('/api/hr/attendance', {
      employeeId: 'ap-emp-1',
      attendanceDateAD: '2027-05-05',
      status: 'PRESENT',
      checkInTime: '09:00',
      checkOutTime: '18:00',
    });
    assert.equal(noShift.status, 201, JSON.stringify(noShift.json));
    assert.equal(noShift.json.lateMinutes, 0);
    assert.equal(noShift.json.overtimeMinutes, 0);

    const listed = await get(
      `/api/hr/attendance?branchId=${BR}&employeeId=ap-emp-1&from=2027-05-03&to=2027-05-05`,
      managerToken
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    const byDate = new Map(listed.json.map((row: any) => [row.attendanceDateAD, row]));
    assert.equal((byDate.get('2027-05-03') as any).lateMinutes, 5);
    assert.equal((byDate.get('2027-05-04') as any).undertimeMinutes, 15);
    assert.equal((byDate.get('2027-05-05') as any).overtimeMinutes, 0);
  });

  test('regularization requests are branch-scoped, reviewed once and update attendance on approval', async () => {
    const requestBody = {
      employeeId: 'ap-emp-1',
      attendanceDateAD: '2027-05-06',
      requestedStatus: 'PRESENT',
      requestedShiftId: shiftId,
      requestedCheckInTime: '09:00',
      requestedCheckOutTime: '17:00',
      requestedOvertimeHours: 0,
      reason: 'Missed punch',
    };
    const created = await post('/api/hr/attendance-regularizations', requestBody, managerToken);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.status, 'PENDING');
    assert.equal(created.json.branchId, BR);
    assert.equal(created.json.employeeCode, 'AP-001');
    assert.equal(created.json.requestedOvertimeHours, 0);

    const duplicate = await post('/api/hr/attendance-regularizations', requestBody, managerToken);
    assert.equal(duplicate.status, 409, 'one pending request per employee and date');

    const missingReason = await post(
      '/api/hr/attendance-regularizations',
      { ...requestBody, attendanceDateAD: '2027-05-08', reason: '' },
      managerToken
    );
    assert.equal(missingReason.status, 400);

    const badTime = await post(
      '/api/hr/attendance-regularizations',
      { ...requestBody, attendanceDateAD: '2027-05-08', requestedCheckInTime: '25:00' },
      managerToken
    );
    assert.equal(badTime.status, 400);

    const auditorDenied = await post('/api/hr/attendance-regularizations', requestBody, auditorToken);
    assert.equal(auditorDenied.status, 403);

    const otherBranchCreate = await post(
      '/api/hr/attendance-regularizations',
      { ...requestBody, employeeId: 'ap-emp-1' },
      otherManagerToken
    );
    assert.equal(otherBranchCreate.status, 403, 'another branch cannot request for this employee');

    const listed = await get(
      `/api/hr/attendance-regularizations?branchId=${BR}&status=PENDING&employeeId=ap-emp-1`,
      managerToken
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.ok(listed.json.some((row: any) => row.id === created.json.id));
    const otherList = await get(`/api/hr/attendance-regularizations?branchId=${BR}`, otherManagerToken);
    assert.equal(otherList.status, 403);

    const otherApprove = await post(
      `/api/hr/attendance-regularizations/${created.json.id}/approve`,
      {},
      otherManagerToken
    );
    assert.equal(otherApprove.status, 403);

    const approved = await post(
      `/api/hr/attendance-regularizations/${created.json.id}/approve`,
      { reviewNotes: 'Verified with RO' },
      managerToken
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.status, 'APPROVED');
    assert.equal(approved.json.reviewNotes, 'Verified with RO');
    assert.equal(approved.json.reviewedBy, 'ap-manager@example.com');

    const again = await post(
      `/api/hr/attendance-regularizations/${created.json.id}/approve`,
      {},
      managerToken
    );
    assert.equal(again.status, 409, 'a reviewed request cannot be reviewed again');

    const applied = await get(
      `/api/hr/attendance?branchId=${BR}&employeeId=ap-emp-1&from=2027-05-06&to=2027-05-06`,
      managerToken
    );
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.equal(applied.json.length, 1, 'approval creates the attendance day');
    assert.equal(applied.json[0].status, 'PRESENT');
    assert.equal(applied.json[0].checkInTime, '09:00');
    assert.equal(applied.json[0].checkOutTime, '17:00');
    assert.equal(applied.json[0].lateMinutes, 0);
    assert.equal(applied.json[0].overtimeMinutes, 0);

    const correction = await post(
      '/api/hr/attendance-regularizations',
      {
        employeeId: 'ap-emp-1',
        attendanceDateAD: '2027-05-03',
        requestedStatus: 'PRESENT',
        requestedShiftId: shiftId,
        requestedCheckInTime: '09:15',
        requestedCheckOutTime: '18:00',
        reason: 'Stayed late for stock count',
      },
      managerToken
    );
    assert.equal(correction.status, 201, JSON.stringify(correction.json));
    const correctionApproved = await post(
      `/api/hr/attendance-regularizations/${correction.json.id}/approve`,
      {},
      managerToken
    );
    assert.equal(correctionApproved.status, 200, JSON.stringify(correctionApproved.json));
    const correctedDay = await get(
      `/api/hr/attendance?branchId=${BR}&employeeId=ap-emp-1&from=2027-05-03&to=2027-05-03`,
      managerToken
    );
    assert.equal(correctedDay.json.length, 1);
    assert.equal(correctedDay.json[0].checkOutTime, '18:00', 'approval updates the existing day');
    assert.equal(correctedDay.json[0].lateMinutes, 5);
    assert.equal(correctedDay.json[0].overtimeMinutes, 50);

    const rejected = await post(
      '/api/hr/attendance-regularizations',
      {
        employeeId: 'ap-emp-1',
        attendanceDateAD: '2027-05-07',
        requestedStatus: 'PRESENT',
        requestedCheckInTime: '09:00',
        requestedCheckOutTime: '17:00',
        reason: 'No proof',
      },
      managerToken
    );
    assert.equal(rejected.status, 201, JSON.stringify(rejected.json));
    const rejectedResult = await post(
      `/api/hr/attendance-regularizations/${rejected.json.id}/reject`,
      { reviewNotes: 'No supporting evidence' },
      managerToken
    );
    assert.equal(rejectedResult.status, 200, JSON.stringify(rejectedResult.json));
    assert.equal(rejectedResult.json.status, 'REJECTED');
    assert.equal(rejectedResult.json.reviewNotes, 'No supporting evidence');
    const unchanged = await get(
      `/api/hr/attendance?branchId=${BR}&employeeId=ap-emp-1&from=2027-05-07&to=2027-05-07`,
      managerToken
    );
    assert.equal(unchanged.json.length, 0, 'rejection does not write an attendance day');
  });
});
