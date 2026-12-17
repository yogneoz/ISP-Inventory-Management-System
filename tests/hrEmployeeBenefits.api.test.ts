/**
 * P2-9 employee benefits and insurance records — real HTTP + PostgreSQL.
 *
 * Covers create validation, permission and branch scope; list filtering;
 * ending a record; duplicate-end refusal; and audit rows in the same
 * transaction as each mutation.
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

const BRANCH = 'ben-branch';
const OTHER_BRANCH = 'ben-other-branch';
const EMP1 = 'ben-emp-1';
const EMP2 = 'ben-emp-2';

const ADMIN = {
  id: 'ben-admin',
  email: 'benefits-admin@example.com',
  name: 'Benefits Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const HR_MANAGER = {
  id: 'ben-hr-manager',
  email: 'benefits-hr-manager@example.com',
  name: 'Benefits HR Manager',
  role: 'HR_MANAGER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const HR_OFFICER = {
  id: 'ben-hr-officer',
  email: 'benefits-hr-officer@example.com',
  name: 'Benefits HR Officer',
  role: 'HR_OFFICER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'ben-auditor',
  email: 'benefits-auditor@example.com',
  name: 'Benefits Auditor',
  role: 'AUDITOR',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;

describe('employee benefits and insurance records (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const managerToken = issueAuthToken(HR_MANAGER);
  const officerToken = issueAuthToken(HR_OFFICER);
  const auditorToken = issueAuthToken(AUDITOR);

  let benefit1: any = null;
  let benefit2: any = null;

  async function request(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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
      /* non-JSON error bodies are still asserted by status */
    }
    return { status: res.status, json };
  }
  const get = (path: string, auth = adminToken) => request('GET', path, undefined, auth);
  const post = (path: string, body: unknown, auth = adminToken) =>
    request('POST', path, body, auth);

  async function cleanup() {
    await pool!.query('DELETE FROM hr_employee_benefits WHERE id LIKE $1', ['ben-%']);
    await pool!.query('DELETE FROM employees WHERE id LIKE $1', ['ben-%']);
    await purgeAuditLogs(
      pool!,
      `DELETE FROM audit_logs
        WHERE branch_id = ANY($1::varchar[])
           OR user_email LIKE 'benefits-%@example.com'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
  }

  before(async () => {
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'BEN', 'Benefits Branch', 'Test'),
              ($2, 'BBO', 'Benefits Other Branch', 'Test')`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, department, is_active, joining_date_ad)
       VALUES ($1, 'BEN-01', 'Benefit One', $2, 'Operations', TRUE, '2026-01-01'),
              ($3, 'BEN-02', 'Benefit Two', $4, 'Operations', TRUE, '2026-01-01')`,
      [EMP1, BRANCH, EMP2, OTHER_BRANCH]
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

  test('create validates input, permission and branch scope, and list filters by scope', async () => {
    const initial = await get(`/api/hr/employee-benefits?branchId=${BRANCH}`, managerToken);
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    assert.deepEqual(initial.json, []);

    const readOnly = await get(`/api/hr/employee-benefits?branchId=${BRANCH}`, auditorToken);
    assert.equal(readOnly.status, 200, JSON.stringify(readOnly.json));
    const officerRead = await get(`/api/hr/employee-benefits?branchId=${BRANCH}`, officerToken);
    assert.equal(officerRead.status, 200, JSON.stringify(officerRead.json));

    const base = {
      employeeId: EMP1,
      benefitType: 'HEALTH_INSURANCE',
      planName: 'Gold Health Plan',
      provider: 'Nepal Insurance',
      policyNumber: 'POL-100',
      coverageAmount: 500000,
      employeeContribution: 1500.5,
      employerContribution: 3000,
      startDateAD: '2026-01-01',
    };
    const officerCreate = await post('/api/hr/employee-benefits', base, officerToken);
    assert.equal(officerCreate.status, 403, JSON.stringify(officerCreate.json));

    const invalid = [
      { ...base, employeeId: '' },
      { ...base, benefitType: 'GIFT' },
      { ...base, planName: '' },
      { ...base, coverageAmount: -1 },
      { ...base, employeeContribution: -1 },
      { ...base, employerContribution: -1 },
      { ...base, startDateAD: '2026-13-01' },
      { ...base, startDateAD: '2026-02-30' },
      { ...base, endDateAD: '2025-12-31' },
      { ...base, endDateAD: '2026-05-32' },
    ];
    for (const body of invalid) {
      const refused = await post('/api/hr/employee-benefits', body, managerToken);
      assert.equal(refused.status, 400, JSON.stringify(body) + ' -> ' + JSON.stringify(refused.json));
    }

    const missingEmployee = await post(
      '/api/hr/employee-benefits',
      { ...base, employeeId: 'ben-missing' },
      managerToken
    );
    assert.equal(missingEmployee.status, 404, JSON.stringify(missingEmployee.json));
    const otherEmployee = await post('/api/hr/employee-benefits', { ...base, employeeId: EMP2 }, managerToken);
    assert.equal(otherEmployee.status, 403, JSON.stringify(otherEmployee.json));

    const created = await post('/api/hr/employee-benefits', base, managerToken);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    benefit1 = created.json;
    assert.equal(benefit1.employeeId, EMP1);
    assert.equal(benefit1.employeeCode, 'BEN-01');
    assert.equal(benefit1.employeeName, 'Benefit One');
    assert.equal(benefit1.branchId, BRANCH);
    assert.equal(benefit1.branchName, 'Benefits Branch');
    assert.equal(benefit1.benefitType, 'HEALTH_INSURANCE');
    assert.equal(benefit1.planName, 'Gold Health Plan');
    assert.equal(benefit1.provider, 'Nepal Insurance');
    assert.equal(benefit1.policyNumber, 'POL-100');
    assert.equal(benefit1.coverageAmount, 500000);
    assert.equal(benefit1.employeeContribution, 1500.5);
    assert.equal(benefit1.employerContribution, 3000);
    assert.equal(benefit1.startDateAD, '2026-01-01');
    assert.equal(benefit1.endDateAD, null);
    assert.equal(benefit1.status, 'ACTIVE');
    assert.equal(benefit1.createdBy, HR_MANAGER.email);

    const second = await post(
      '/api/hr/employee-benefits',
      {
        ...base,
        benefitType: 'LIFE_INSURANCE',
        planName: 'Life Cover',
        provider: 'Himalayan Life',
        policyNumber: 'POL-200',
        coverageAmount: 1000000,
        employeeContribution: 500,
        employerContribution: 1000,
        notes: 'Annual cover',
      },
      managerToken
    );
    assert.equal(second.status, 201, JSON.stringify(second.json));
    benefit2 = second.json;

    const otherManagerToken = issueAuthToken({
      ...HR_MANAGER,
      id: 'ben-other-manager',
      email: 'benefits-other-manager@example.com',
      branchId: OTHER_BRANCH,
      allowedBranchIds: [OTHER_BRANCH],
    });
    const otherCreated = await post(
      '/api/hr/employee-benefits',
      { ...base, employeeId: EMP2, benefitType: 'PROVIDENT_FUND', planName: 'Staff PF' },
      otherManagerToken
    );
    assert.equal(otherCreated.status, 201, JSON.stringify(otherCreated.json));
    assert.equal(otherCreated.json.branchId, OTHER_BRANCH);

    const crossBranchList = await get(`/api/hr/employee-benefits?branchId=${BRANCH}`, otherManagerToken);
    assert.equal(crossBranchList.status, 403, JSON.stringify(crossBranchList.json));
    const ownBranchList = await get('/api/hr/employee-benefits', otherManagerToken);
    assert.equal(ownBranchList.status, 200, JSON.stringify(ownBranchList.json));
    assert.equal(ownBranchList.json.length, 1);
    assert.equal(ownBranchList.json[0].employeeId, EMP2);

    const list = await get(`/api/hr/employee-benefits?branchId=${BRANCH}`, auditorToken);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.length, 2);
    const oneEmployee = await get(
      `/api/hr/employee-benefits?branchId=${BRANCH}&employeeId=${EMP1}`,
      auditorToken
    );
    assert.equal(oneEmployee.json.length, 2);
    const onlyLife = await get(
      `/api/hr/employee-benefits?branchId=${BRANCH}&benefitType=LIFE_INSURANCE`,
      auditorToken
    );
    assert.equal(onlyLife.json.length, 1);
    assert.equal(onlyLife.json[0].id, benefit2.id);
    const onlyActive = await get(
      `/api/hr/employee-benefits?branchId=${BRANCH}&status=ACTIVE`,
      auditorToken
    );
    assert.equal(onlyActive.json.length, 2);

    const badStatus = await get('/api/hr/employee-benefits?status=CLOSED', auditorToken);
    assert.equal(badStatus.status, 400, JSON.stringify(badStatus.json));
    const badType = await get('/api/hr/employee-benefits?benefitType=GIFT', auditorToken);
    assert.equal(badType.status, 400, JSON.stringify(badType.json));

    const adminList = await get('/api/hr/employee-benefits', adminToken);
    assert.equal(adminList.status, 200, JSON.stringify(adminList.json));
    assert.equal(adminList.json.length, 3);

    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE action = 'CREATE_HR_EMPLOYEE_BENEFIT' AND branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    assert.equal(Number(audit.rows[0].count), 3);
  });

  test('ending a record keeps it listed as ENDED and refuses duplicate or cross-branch calls', async () => {
    const otherManagerToken = issueAuthToken({
      ...HR_MANAGER,
      id: 'ben-other-manager-2',
      email: 'benefits-other-manager-2@example.com',
      branchId: OTHER_BRANCH,
      allowedBranchIds: [OTHER_BRANCH],
    });
    const crossBranch = await post(
      `/api/hr/employee-benefits/${benefit1.id}/end`,
      { endDateAD: '2026-06-30' },
      otherManagerToken
    );
    assert.equal(crossBranch.status, 403, JSON.stringify(crossBranch.json));

    const officer = await post(
      `/api/hr/employee-benefits/${benefit1.id}/end`,
      { endDateAD: '2026-06-30' },
      officerToken
    );
    assert.equal(officer.status, 403, JSON.stringify(officer.json));

    const missing = await post(
      '/api/hr/employee-benefits/ben-missing/end',
      { endDateAD: '2026-06-30' },
      managerToken
    );
    assert.equal(missing.status, 404, JSON.stringify(missing.json));

    const badDate = await post(
      `/api/hr/employee-benefits/${benefit1.id}/end`,
      { endDateAD: '2025-12-31' },
      managerToken
    );
    assert.equal(badDate.status, 400, JSON.stringify(badDate.json));
    const badShape = await post(
      `/api/hr/employee-benefits/${benefit1.id}/end`,
      { endDateAD: '2026-05-32' },
      managerToken
    );
    assert.equal(badShape.status, 400, JSON.stringify(badShape.json));

    const ended = await post(
      `/api/hr/employee-benefits/${benefit1.id}/end`,
      { endDateAD: '2026-06-30' },
      managerToken
    );
    assert.equal(ended.status, 200, JSON.stringify(ended.json));
    assert.equal(ended.json.status, 'ENDED');
    assert.equal(ended.json.endDateAD, '2026-06-30');
    assert.equal(ended.json.updatedBy, HR_MANAGER.email);

    const duplicate = await post(
      `/api/hr/employee-benefits/${benefit1.id}/end`,
      { endDateAD: '2026-07-01' },
      managerToken
    );
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));

    const endedList = await get(
      `/api/hr/employee-benefits?branchId=${BRANCH}&status=ENDED`,
      auditorToken
    );
    assert.equal(endedList.status, 200, JSON.stringify(endedList.json));
    assert.equal(endedList.json.length, 1);
    assert.equal(endedList.json[0].id, benefit1.id);

    const endSecond = await post(`/api/hr/employee-benefits/${benefit2.id}/end`, {}, managerToken);
    assert.equal(endSecond.status, 200, JSON.stringify(endSecond.json));
    assert.equal(endSecond.json.status, 'ENDED');
    assert.match(String(endSecond.json.endDateAD), /^\d{4}-\d{2}-\d{2}$/);

    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE action = 'END_HR_EMPLOYEE_BENEFIT' AND branch_id = $1`,
      [BRANCH]
    );
    assert.equal(Number(audit.rows[0].count), 2);
  });
});
