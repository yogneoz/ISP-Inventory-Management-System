/**
 * P2-12 HR expense claims web API — real HTTP + PostgreSQL.
 *
 * Covers submit validation, employee/branch scope, self-service own-claim
 * submission, list filters, approval/rejection with no-self-approval, active
 * delegation, outbox transitions and audit rows.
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

const BRANCH = 'claim-branch';
const OTHER_BRANCH = 'claim-other-branch';
const EMP1 = 'claim-emp-1';
const EMP2 = 'claim-emp-2';
const EMP3 = 'claim-emp-3';
const EMP_OTHER = 'claim-emp-other';

const ADMIN = {
  id: 'claim-user-admin',
  email: 'claims-admin@example.com',
  name: 'Claims Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const HR_MANAGER = {
  id: 'claim-user-manager',
  email: 'claims-manager@example.com',
  name: 'Claims Manager',
  role: 'HR_MANAGER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const HR_OFFICER = {
  id: 'claim-user-officer',
  email: 'claims-officer@example.com',
  name: 'Claims Officer',
  role: 'HR_OFFICER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'claim-user-auditor',
  email: 'claims-auditor@example.com',
  name: 'Claims Auditor',
  role: 'AUDITOR',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const SELF = {
  id: 'claim-user-self',
  email: 'claims-self@example.com',
  name: 'Claims Self',
  role: 'FIELD_TECHNICIAN',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const OTHER_MANAGER = {
  id: 'claim-user-other-manager',
  email: 'claims-other-manager@example.com',
  name: 'Claims Other Manager',
  role: 'HR_MANAGER',
  branchId: OTHER_BRANCH,
  allowedBranchIds: [OTHER_BRANCH],
  canSwitchUser: false,
} as any;

describe('HR expense claims web API (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const managerToken = issueAuthToken(HR_MANAGER);
  const officerToken = issueAuthToken(HR_OFFICER);
  const auditorToken = issueAuthToken(AUDITOR);
  const selfToken = issueAuthToken(SELF);
  const otherManagerToken = issueAuthToken(OTHER_MANAGER);

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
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
    await pool!.query(
      `DELETE FROM accounting_outbox
        WHERE branch_id = ANY($1::varchar[]) OR source_id LIKE 'hr-claim-%'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(
      'DELETE FROM hr_delegations WHERE id LIKE $1 OR delegator_employee_id LIKE $2',
      ['claim-deleg-%', 'claim-emp-%']
    );
    await pool!.query(
      `DELETE FROM hr_expense_claims
        WHERE id LIKE 'hr-claim-%' OR branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await purgeAuditLogs(
      pool!,
      `DELETE FROM audit_logs
        WHERE branch_id = ANY($1::varchar[])
           OR user_email LIKE 'claims-%@example.com'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query('DELETE FROM employees WHERE id LIKE $1', ['claim-emp-%']);
    await pool!.query('DELETE FROM users WHERE id LIKE $1', ['claim-user-%']);
    await pool!.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
  }

  before(async () => {
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'CLM', 'Claims Branch', 'Test'),
              ($2, 'CLO', 'Claims Other Branch', 'Test')`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO users (id, email, password, name, role, branch_id, status)
       VALUES ($1, $2, 'test-not-a-real-hash', $3, 'HR_MANAGER', $4, 'active'),
              ($5, $6, 'test-not-a-real-hash', $7, 'FIELD_TECHNICIAN', $4, 'active')`,
      [
        HR_MANAGER.id,
        HR_MANAGER.email,
        HR_MANAGER.name,
        BRANCH,
        SELF.id,
        SELF.email,
        SELF.name,
      ]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, user_id, department, is_active, joining_date_ad)
       VALUES ($1, 'CLM-01', 'Claim One', $2, NULL, 'Operations', TRUE, '2026-01-01'),
              ($3, 'CLM-02', 'Claim Two', $2, $4, 'Operations', TRUE, '2026-01-01'),
              ($5, 'CLM-03', 'Claim Three', $2, $6, 'Field', TRUE, '2026-01-01'),
              ($7, 'CLM-04', 'Claim Other', $8, NULL, 'Operations', TRUE, '2026-01-01')`,
      [
        EMP1,
        BRANCH,
        EMP2,
        HR_MANAGER.id,
        EMP3,
        SELF.id,
        EMP_OTHER,
        OTHER_BRANCH,
      ]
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

  test('submits claims with validation and branch scope, and lists filters with outbox state', async () => {
    const initial = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, managerToken);
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    assert.deepEqual(initial.json, []);

    const auditorRead = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, auditorToken);
    assert.equal(auditorRead.status, 200, JSON.stringify(auditorRead.json));
    const officerRead = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, officerToken);
    assert.equal(officerRead.status, 200, JSON.stringify(officerRead.json));
    const selfRead = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, selfToken);
    assert.equal(selfRead.status, 403, JSON.stringify(selfRead.json));

    const base = {
      employeeId: EMP1,
      category: 'TRAVEL',
      amount: 1250.5,
      currency: 'NPR',
      ticketCode: 'TCK-1',
      description: 'Site visit fuel',
      receiptAttached: true,
    };
    const officerCreate = await post('/api/hr/expense-claims', base, officerToken);
    assert.equal(officerCreate.status, 403, JSON.stringify(officerCreate.json));

    const invalid = [
      { ...base, employeeId: '' },
      { ...base, amount: 0 },
      { ...base, amount: -5 },
      { ...base, amount: 100000001 },
      { ...base, amount: 'not-a-number' },
      { ...base, currency: 'US' },
    ];
    for (const body of invalid) {
      const refused = await post('/api/hr/expense-claims', body, managerToken);
      assert.equal(refused.status, 400, JSON.stringify(body) + ' -> ' + JSON.stringify(refused.json));
    }

    const missingEmployee = await post(
      '/api/hr/expense-claims',
      { ...base, employeeId: 'claim-missing' },
      managerToken
    );
    assert.equal(missingEmployee.status, 404, JSON.stringify(missingEmployee.json));
    const otherEmployee = await post(
      '/api/hr/expense-claims',
      { ...base, employeeId: EMP_OTHER },
      managerToken
    );
    assert.equal(otherEmployee.status, 403, JSON.stringify(otherEmployee.json));

    const created = await post('/api/hr/expense-claims', base, managerToken);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const claim1 = created.json;
    assert.match(claim1.id, /^hr-claim-/);
    assert.equal(claim1.employeeId, EMP1);
    assert.equal(claim1.employeeCode, 'CLM-01');
    assert.equal(claim1.employeeName, 'Claim One');
    assert.equal(claim1.branchId, BRANCH);
    assert.equal(claim1.branchName, 'Claims Branch');
    assert.equal(claim1.category, 'TRAVEL');
    assert.equal(claim1.amount, 1250.5);
    assert.equal(claim1.currency, 'NPR');
    assert.equal(claim1.ticketCode, 'TCK-1');
    assert.equal(claim1.description, 'Site visit fuel');
    assert.equal(claim1.receiptAttached, true);
    assert.equal(claim1.status, 'SUBMITTED');
    assert.ok(claim1.submittedAt);
    assert.equal(claim1.decidedAt, null);
    assert.equal(claim1.decidedBy, null);
    assert.equal(claim1.decisionNote, null);
    assert.equal(claim1.accountingOutboxStatus, 'PENDING_APPROVAL');
    assert.equal(claim1.journalNo, null);

    const outbox = await pool!.query(
      `SELECT status, amount::numeric AS amount, payload
         FROM accounting_outbox
        WHERE source_type = 'EXPENSE_CLAIM' AND source_id = $1`,
      [claim1.id]
    );
    assert.equal(outbox.rows.length, 1);
    assert.equal(outbox.rows[0].status, 'PENDING_APPROVAL');
    assert.equal(Number(outbox.rows[0].amount), 1250.5);
    assert.equal(outbox.rows[0].payload.category, 'TRAVEL');
    assert.equal(outbox.rows[0].payload.employeeId, EMP1);

    const selfCreated = await post(
      '/api/hr/expense-claims',
      {
        employeeId: EMP3,
        category: 'FOOD',
        amount: 500,
        currency: 'NPR',
        description: 'Team lunch',
      },
      selfToken
    );
    assert.equal(selfCreated.status, 201, JSON.stringify(selfCreated.json));
    assert.equal(selfCreated.json.employeeId, EMP3);
    assert.equal(selfCreated.json.branchId, BRANCH);
    assert.equal(selfCreated.json.status, 'SUBMITTED');
    assert.equal(selfCreated.json.accountingOutboxStatus, 'PENDING_APPROVAL');

    const selfForeign = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP1, category: 'FOOD', amount: 100 },
      selfToken
    );
    assert.equal(selfForeign.status, 403, JSON.stringify(selfForeign.json));

    const otherCreated = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP_OTHER, category: 'GENERAL', amount: 75 },
      otherManagerToken
    );
    assert.equal(otherCreated.status, 201, JSON.stringify(otherCreated.json));
    assert.equal(otherCreated.json.branchId, OTHER_BRANCH);

    const crossBranchList = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, otherManagerToken);
    assert.equal(crossBranchList.status, 403, JSON.stringify(crossBranchList.json));
    const ownBranchList = await get('/api/hr/expense-claims', otherManagerToken);
    assert.equal(ownBranchList.status, 200, JSON.stringify(ownBranchList.json));
    assert.equal(ownBranchList.json.length, 1);
    assert.equal(ownBranchList.json[0].employeeId, EMP_OTHER);

    const list = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, managerToken);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.length, 2);
    const oneEmployee = await get(
      `/api/hr/expense-claims?branchId=${BRANCH}&employeeId=${EMP1}`,
      auditorToken
    );
    assert.equal(oneEmployee.json.length, 1);
    assert.equal(oneEmployee.json[0].id, claim1.id);
    const onlySubmitted = await get(
      `/api/hr/expense-claims?branchId=${BRANCH}&status=SUBMITTED`,
      auditorToken
    );
    assert.equal(onlySubmitted.json.length, 2);
    const onlyFood = await get(
      `/api/hr/expense-claims?branchId=${BRANCH}&category=FOOD`,
      auditorToken
    );
    assert.equal(onlyFood.json.length, 1);
    assert.equal(onlyFood.json[0].id, selfCreated.json.id);

    const badStatus = await get('/api/hr/expense-claims?status=CLOSED', auditorToken);
    assert.equal(badStatus.status, 400, JSON.stringify(badStatus.json));
    const adminList = await get('/api/hr/expense-claims', adminToken);
    assert.equal(adminList.status, 200, JSON.stringify(adminList.json));
    assert.equal(adminList.json.length, 3);

    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE branch_id = $1 AND action = 'CREATE_HR_EXPENSE_CLAIM'`,
      [BRANCH]
    );
    assert.equal(Number(audit.rows[0].count), 2);
  });

  test('approves and rejects submitted claims with no self-approval, delegation and outbox state', async () => {
    const createdA = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP1, category: 'TRAVEL', amount: 100 },
      managerToken
    );
    assert.equal(createdA.status, 201, JSON.stringify(createdA.json));

    const approved = await post(
      `/api/hr/expense-claims/${createdA.json.id}/approve`,
      {},
      managerToken
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.status, 'APPROVED');
    assert.equal(approved.json.accountingOutboxStatus, 'QUEUED');
    assert.equal(approved.json.decidedBy, HR_MANAGER.email);
    assert.ok(approved.json.decidedAt);
    assert.equal(approved.json.decisionNote, null);
    assert.equal(approved.json.delegated, false);
    const approvedAgain = await post(
      `/api/hr/expense-claims/${createdA.json.id}/approve`,
      {},
      managerToken
    );
    assert.equal(approvedAgain.status, 409, JSON.stringify(approvedAgain.json));
    const rejectedAfterApprove = await post(
      `/api/hr/expense-claims/${createdA.json.id}/reject`,
      { note: 'Too late' },
      managerToken
    );
    assert.equal(rejectedAfterApprove.status, 409, JSON.stringify(rejectedAfterApprove.json));

    const createdB = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP1, category: 'FOOD', amount: 200 },
      managerToken
    );
    assert.equal(createdB.status, 201, JSON.stringify(createdB.json));
    const rejected = await post(
      `/api/hr/expense-claims/${createdB.json.id}/reject`,
      { note: 'Receipt missing' },
      managerToken
    );
    assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
    assert.equal(rejected.json.status, 'REJECTED');
    assert.equal(rejected.json.accountingOutboxStatus, 'CANCELLED');
    assert.equal(rejected.json.decisionNote, 'Receipt missing');
    assert.equal(rejected.json.decidedBy, HR_MANAGER.email);
    const rejectedAgain = await post(
      `/api/hr/expense-claims/${createdB.json.id}/reject`,
      {},
      managerToken
    );
    assert.equal(rejectedAgain.status, 409, JSON.stringify(rejectedAgain.json));

    const outbox = await pool!.query(
      `SELECT source_id, status FROM accounting_outbox
        WHERE source_type = 'EXPENSE_CLAIM' AND source_id = ANY($1::varchar[])`,
      [[createdA.json.id, createdB.json.id]]
    );
    const outboxBySource = new Map(outbox.rows.map((row: any) => [row.source_id, row.status]));
    assert.equal(outboxBySource.get(createdA.json.id), 'QUEUED');
    assert.equal(outboxBySource.get(createdB.json.id), 'CANCELLED');

    const createdC = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP2, category: 'MATERIALS', amount: 300 },
      managerToken
    );
    assert.equal(createdC.status, 201, JSON.stringify(createdC.json));
    const selfApproval = await post(
      `/api/hr/expense-claims/${createdC.json.id}/approve`,
      {},
      managerToken
    );
    assert.equal(selfApproval.status, 403, JSON.stringify(selfApproval.json));
    assert.match(selfApproval.json.message, /own claim/i);
    const adminApproved = await post(
      `/api/hr/expense-claims/${createdC.json.id}/approve`,
      {},
      adminToken
    );
    assert.equal(adminApproved.status, 200, JSON.stringify(adminApproved.json));
    assert.equal(adminApproved.json.status, 'APPROVED');

    const selfCreated = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP3, category: 'FUEL', amount: 400 },
      selfToken
    );
    assert.equal(selfCreated.status, 201, JSON.stringify(selfCreated.json));
    const ownClaim = await post(
      `/api/hr/expense-claims/${selfCreated.json.id}/approve`,
      {},
      selfToken
    );
    assert.equal(ownClaim.status, 403, JSON.stringify(ownClaim.json));
    assert.match(ownClaim.json.message, /own claim/i);
    const managerApproved = await post(
      `/api/hr/expense-claims/${selfCreated.json.id}/approve`,
      {},
      managerToken
    );
    assert.equal(managerApproved.status, 200, JSON.stringify(managerApproved.json));

    const createdE = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP1, category: 'COMMUNICATION', amount: 500 },
      managerToken
    );
    assert.equal(createdE.status, 201, JSON.stringify(createdE.json));
    const noDelegation = await post(
      `/api/hr/expense-claims/${createdE.json.id}/approve`,
      {},
      selfToken
    );
    assert.equal(noDelegation.status, 403, JSON.stringify(noDelegation.json));
    assert.match(noDelegation.json.message, /delegation/i);

    await pool!.query(
      `INSERT INTO hr_delegations
        (id, delegator_employee_id, delegate_employee_id, capabilities,
         start_date_ad, end_date_ad, is_active, created_by)
       VALUES ('claim-deleg-1', $1, $2, ARRAY['approve.expense'],
               CURRENT_DATE - 1, CURRENT_DATE + 1, TRUE, 'claims-manager@example.com')`,
      [EMP2, EMP3]
    );
    const delegated = await post(
      `/api/hr/expense-claims/${createdE.json.id}/approve`,
      { note: 'Approved by delegate' },
      selfToken
    );
    assert.equal(delegated.status, 200, JSON.stringify(delegated.json));
    assert.equal(delegated.json.status, 'APPROVED');
    assert.equal(delegated.json.delegated, true);
    assert.equal(delegated.json.accountingOutboxStatus, 'QUEUED');

    const createdF = await post(
      '/api/hr/expense-claims',
      { employeeId: EMP1, category: 'ACCOMMODATION', amount: 600 },
      managerToken
    );
    assert.equal(createdF.status, 201, JSON.stringify(createdF.json));
    const crossBranchDecision = await post(
      `/api/hr/expense-claims/${createdF.json.id}/approve`,
      {},
      otherManagerToken
    );
    assert.equal(crossBranchDecision.status, 403, JSON.stringify(crossBranchDecision.json));

    const list = await get(`/api/hr/expense-claims?branchId=${BRANCH}`, managerToken);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const byId = new Map(list.json.map((row: any) => [row.id, row]));
    assert.equal((byId.get(createdA.json.id) as any).status, 'APPROVED');
    assert.equal((byId.get(createdA.json.id) as any).accountingOutboxStatus, 'QUEUED');
    assert.equal((byId.get(createdB.json.id) as any).status, 'REJECTED');
    assert.equal((byId.get(createdB.json.id) as any).decisionNote, 'Receipt missing');
    assert.equal((byId.get(createdE.json.id) as any).decisionNote, 'Approved by delegate');

    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE branch_id = $1 AND action = 'DECIDE_HR_EXPENSE_CLAIM'`,
      [BRANCH]
    );
    assert.equal(Number(audit.rows[0].count), 5);
  });
});
