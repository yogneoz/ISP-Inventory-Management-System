/**
 * P2-4 exit and final settlement — real HTTP + PostgreSQL.
 *
 * Covers preview math (notice recovery, leave encashment, gratuity, net),
 * input validation, permissions and branch scope, one live settlement per
 * employee, draft creation and finalize locking.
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
import { ensureBsDayRecords, ensureReferenceData } from './fixtures/referenceData';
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

const BRANCH = 'finals-branch';
const OTHER_BRANCH = 'finals-other-branch';
const SEPARATION = '2027-08-31';
const JOINING = '2025-08-01';

const ADMIN = {
  id: 'finals-admin',
  email: 'finals-admin@example.com',
  name: 'Finals Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const HR_MANAGER = {
  id: 'finals-hr-manager',
  email: 'finals-hr-manager@example.com',
  name: 'Finals HR Manager',
  role: 'HR_MANAGER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const HR_OFFICER = {
  id: 'finals-hr-officer',
  email: 'finals-hr-officer@example.com',
  name: 'Finals HR Officer',
  role: 'HR_OFFICER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;

describe('final settlements (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const hrToken = issueAuthToken(HR_MANAGER);
  const officerToken = issueAuthToken(HR_OFFICER);
  let employee: any = null;
  let settlement: any = null;

  async function request(
    method: 'GET' | 'POST',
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
      /* no body */
    }
    return { status: res.status, json };
  }
  const get = (path: string, auth = adminToken) => request('GET', path, undefined, auth);
  const post = (path: string, body: unknown, auth = adminToken) => request('POST', path, body, auth);

  async function cleanup() {
    await pool!.query('DELETE FROM hr_final_settlements WHERE branch_id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query('DELETE FROM employees WHERE employee_code LIKE $1', ['FN-%']);
    await purgeAuditLogs(
      pool!,
      `DELETE FROM audit_logs
        WHERE branch_id = ANY($1::varchar[])
           OR user_email LIKE 'finals-%@example.com'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
  }

  before(async () => {
    await ensureReferenceData(pool!, SEPARATION);
    await ensureBsDayRecords(pool!, [JOINING, '2027-08-01', SEPARATION]);
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'FNB', 'Finals Branch', 'Test'),
              ($2, 'FNO', 'Finals Other Branch', 'Test')`,
      [BRANCH, OTHER_BRANCH]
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

    const empRes = await post('/api/employees', {
      employeeCode: 'FN-01',
      name: 'Final One',
      branchId: BRANCH,
      department: 'Operations',
      designation: 'Senior Technician',
      joiningDateAD: JOINING,
      monthlySalary: 30000,
    });
    assert.equal(empRes.status, 201, JSON.stringify(empRes.json));
    employee = empRes.json;
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  const payload = () => ({
    employeeId: employee.id,
    separationDateAD: SEPARATION,
    basicMonthly: 30000,
    noticeDaysRequired: 30,
    noticeDaysServed: 10,
    leaveEncashDays: 12,
    otherEarnings: 5000,
    otherDeductions: 2000,
    notes: 'Exit settlement',
  });

  test('preview computes notice recovery, leave encashment, gratuity and net', async () => {
    const preview = await post('/api/hr/final-settlements/preview', payload(), hrToken);
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.equal(preview.json.serviceYears, 2);
    assert.equal(preview.json.noticeShortfallDays, 20);
    assert.equal(preview.json.noticePayAmount, 20000);
    assert.equal(preview.json.leaveEncashAmount, 12000);
    assert.equal(preview.json.gratuityAmount, 60000);
    assert.equal(preview.json.netSettlement, 55000);

    const beforeJoining = await post(
      '/api/hr/final-settlements/preview',
      { ...payload(), separationDateAD: '2025-07-31' },
      hrToken
    );
    assert.equal(beforeJoining.status, 400, JSON.stringify(beforeJoining.json));
    const badBasic = await post(
      '/api/hr/final-settlements/preview',
      { ...payload(), basicMonthly: 0 },
      hrToken
    );
    assert.equal(badBasic.status, 400, JSON.stringify(badBasic.json));
    const badDate = await post(
      '/api/hr/final-settlements/preview',
      { ...payload(), separationDateAD: '2027-02-30' },
      hrToken
    );
    assert.equal(badDate.status, 400, JSON.stringify(badDate.json));
  });

  test('draft creation validates permissions and branch scope and keeps one live record', async () => {
    const officer = await post('/api/hr/final-settlements', payload(), officerToken);
    assert.equal(officer.status, 403, JSON.stringify(officer.json));

    const otherManager = issueAuthToken({
      ...HR_MANAGER,
      id: 'finals-other-manager',
      email: 'finals-other-manager@example.com',
      branchId: OTHER_BRANCH,
      allowedBranchIds: [OTHER_BRANCH],
    });
    const otherPreview = await post('/api/hr/final-settlements/preview', payload(), otherManager);
    assert.equal(otherPreview.status, 403, JSON.stringify(otherPreview.json));

    const created = await post('/api/hr/final-settlements', payload(), hrToken);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    settlement = created.json;
    assert.match(settlement.settlementNo, /^FNS-202708-/);
    assert.equal(settlement.status, 'DRAFT');
    assert.equal(settlement.netSettlement, 55000);
    assert.ok(settlement.separationDateBS, 'separation date stores its BS half');

    const duplicate = await post('/api/hr/final-settlements', payload(), hrToken);
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));

    const list = await get(`/api/hr/final-settlements?branchId=${BRANCH}`, hrToken);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.length, 1);
    assert.equal(list.json[0].id, settlement.id);
    const detail = await get(`/api/hr/final-settlements/${settlement.id}`, hrToken);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.gratuityAmount, 60000);
  });

  test('finalize locks the statement and is audited once', async () => {
    const finalized = await post(
      `/api/hr/final-settlements/${settlement.id}/finalize`,
      {},
      hrToken
    );
    assert.equal(finalized.status, 200, JSON.stringify(finalized.json));
    assert.equal(finalized.json.status, 'FINALIZED');
    assert.equal(finalized.json.finalizedBy, HR_MANAGER.email);
    assert.ok(finalized.json.finalizedAt);

    const again = await post(`/api/hr/final-settlements/${settlement.id}/finalize`, {}, hrToken);
    assert.equal(again.status, 409, JSON.stringify(again.json));

    const audit = await pool!.query(
      `SELECT action, COUNT(*)::int AS count FROM audit_logs
        WHERE branch_id = $1 AND action IN ('CREATE_HR_FINAL_SETTLEMENT', 'FINALIZE_HR_FINAL_SETTLEMENT')
        GROUP BY action ORDER BY action`,
      [BRANCH]
    );
    const counts = Object.fromEntries(audit.rows.map((row: any) => [row.action, Number(row.count)]));
    assert.equal(counts.CREATE_HR_FINAL_SETTLEMENT, 1);
    assert.equal(counts.FINALIZE_HR_FINAL_SETTLEMENT, 1);
  });
});
