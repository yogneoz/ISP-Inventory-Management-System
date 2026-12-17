/**
 * P2-14 privacy controls — real HTTP + PostgreSQL.
 *
 * Covers the sensitive-field access log written by HR employee/profile reads,
 * the branch-scoped access-log endpoint, the self-service JSON export with its
 * audit and access-log rows, and the append-only guard on the log table.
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

const BRANCH = 'priv-branch';
const OTHER_BRANCH = 'priv-other-branch';
const EMP_A = 'priv-emp-a';
const EMP_B = 'priv-emp-b';
const EMP_SELF = 'priv-emp-self';

const ADMIN = {
  id: 'priv-user-admin',
  email: 'priv-admin@example.com',
  name: 'Privacy Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const HR_MANAGER = {
  id: 'priv-user-manager',
  email: 'priv-manager@example.com',
  name: 'Privacy Manager',
  role: 'HR_MANAGER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'priv-user-auditor',
  email: 'priv-auditor@example.com',
  name: 'Privacy Auditor',
  role: 'AUDITOR',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const SELF = {
  id: 'priv-user-self',
  email: 'priv-self@example.com',
  name: 'Privacy Self',
  role: 'FIELD_TECHNICIAN',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const OTHER_MANAGER = {
  id: 'priv-user-other-manager',
  email: 'priv-other-manager@example.com',
  name: 'Privacy Other Manager',
  role: 'HR_MANAGER',
  branchId: OTHER_BRANCH,
  allowedBranchIds: [OTHER_BRANCH],
  canSwitchUser: false,
} as any;

describe('HR privacy controls (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const managerToken = issueAuthToken(HR_MANAGER);
  const auditorToken = issueAuthToken(AUDITOR);
  const selfToken = issueAuthToken(SELF);
  const otherManagerToken = issueAuthToken(OTHER_MANAGER);

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    auth: string | null = adminToken
  ) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(auth === null ? {} : { authorization: 'Bearer ' + auth }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON error bodies are still asserted by status */
    }
    return { status: res.status, json, headers: res.headers };
  }
  const get = (path: string, auth: string | null = adminToken) =>
    request('GET', path, undefined, auth);

  async function cleanup() {
    if (!pool) return;
    await purgeAuditLogs(
      pool,
      `DELETE FROM hr_sensitive_access_logs
        WHERE user_email LIKE 'priv-%@example.com'
           OR branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool.query('DELETE FROM hr_employee_loans WHERE id LIKE $1', ['priv-loan-%']);
    await pool.query('DELETE FROM hr_expense_claims WHERE id LIKE $1', ['priv-claim-%']);
    await pool.query('DELETE FROM hr_employee_benefits WHERE id LIKE $1', ['priv-benefit-%']);
    await pool.query('DELETE FROM hr_employee_documents WHERE id LIKE $1', ['priv-doc-%']);
    await purgeAuditLogs(
      pool,
      `DELETE FROM audit_logs
        WHERE branch_id = ANY($1::varchar[])
           OR user_email LIKE 'priv-%@example.com'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool.query('DELETE FROM employees WHERE id LIKE $1', ['priv-emp-%']);
    await pool.query('DELETE FROM users WHERE id LIKE $1', ['priv-user-%']);
    await pool.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
  }

  async function insertAccessLog(
    id: string,
    branchId: string,
    employeeId: string,
    employeeCode: string,
    employeeName: string,
    source: string,
    accessScope: 'HR' | 'SELF' = 'HR'
  ) {
    await pool!.query(
      `INSERT INTO hr_sensitive_access_logs
        (id, user_id, user_email, user_name, user_role, employee_id, employee_code,
         employee_name, branch_id, access_scope, fields_accessed, source)
       VALUES ($1, $2, $3, $4, 'HR_MANAGER', $5, $6, $7, $8, $9, $10::text[], $11)`,
      [
        id,
        HR_MANAGER.id,
        HR_MANAGER.email,
        HR_MANAGER.name,
        employeeId,
        employeeCode,
        employeeName,
        branchId,
        accessScope,
        ['panNumber'],
        source,
      ]
    );
  }

  before(async () => {
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'PRV', 'Privacy Branch', 'Test'),
              ($2, 'PRO', 'Privacy Other Branch', 'Test')`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO users (id, email, password, name, role, branch_id, status)
       VALUES ($1, $2, 'test-not-a-real-hash', $3, 'HR_MANAGER', $4, 'active'),
              ($5, $6, 'test-not-a-real-hash', $7, 'AUDITOR', $4, 'active'),
              ($8, $9, 'test-not-a-real-hash', $10, 'FIELD_TECHNICIAN', $4, 'active'),
              ($11, $12, 'test-not-a-real-hash', $13, 'HR_MANAGER', $14, 'active')`,
      [
        HR_MANAGER.id,
        HR_MANAGER.email,
        HR_MANAGER.name,
        BRANCH,
        AUDITOR.id,
        AUDITOR.email,
        AUDITOR.name,
        SELF.id,
        SELF.email,
        SELF.name,
        OTHER_MANAGER.id,
        OTHER_MANAGER.email,
        OTHER_MANAGER.name,
        OTHER_BRANCH,
      ]
    );
    await pool!.query(
      `INSERT INTO employees
        (id, employee_code, name, branch_id, user_id, department, pan_number, ssf_number,
         bank_name, bank_account, monthly_salary, date_of_birth_ad, address, personal_email,
         personal_contact, emergency_contact_person, emergency_contact_number, father_name,
         medical_conditions, medical_details, is_active, joining_date_ad)
       VALUES
        ($1, 'PRV-01', 'Privacy One', $2, NULL, 'Operations', '100100100', 'SSF-PRV-1',
         'Privacy Bank', 'ACC-PRV-1', 88000.50, '1990-01-02', 'Kathmandu', 'one@personal.example',
         '9800000001', 'Emergency One', '9800000002', 'Father One',
         'None', 'No major conditions', TRUE, '2024-01-01'),
        ($3, 'PRV-02', 'Privacy Other', $4, NULL, 'Operations', '200200200', 'SSF-PRV-2',
         'Other Bank', 'ACC-PRV-2', 77000.25, '1991-02-03', 'Pokhara', 'other@personal.example',
         '9800000003', 'Emergency Other', '9800000004', 'Father Other',
         'None', 'Other medical', TRUE, '2024-01-01'),
        ($5, 'PRV-03', 'Privacy Self', $2, $6, 'Field', '300300300', 'SSF-PRV-3',
         'Self Bank', 'ACC-PRV-3', 66000.75, '1992-03-04', 'Lalitpur', 'self@personal.example',
         '9800000005', 'Emergency Self', '9800000006', 'Father Self',
         'None', 'Self medical', TRUE, '2024-01-01')`,
      [EMP_A, BRANCH, EMP_B, OTHER_BRANCH, EMP_SELF, SELF.id]
    );
    await pool!.query(
      `INSERT INTO hr_employee_benefits
        (id, employee_id, branch_id, benefit_type, plan_name, provider, policy_number,
         coverage_amount, employee_contribution, employer_contribution, start_date_ad,
         start_date_bs, status)
       VALUES ('priv-benefit-1', $1, $2, 'HEALTH_INSURANCE', 'Privacy Health Plan',
         'Privacy Insurer', 'POL-PRV-1', 500000, 1000, 2000, '2026-01-01', '2082-09-17', 'ACTIVE')`,
      [EMP_SELF, BRANCH]
    );
    await pool!.query(
      `INSERT INTO hr_expense_claims
        (id, employee_id, branch_id, category, amount, currency, description, status)
       VALUES ('priv-claim-1', $1, $2, 'TRAVEL', 1250.50, 'NPR', 'Privacy claim', 'SUBMITTED')`,
      [EMP_SELF, BRANCH]
    );
    await pool!.query(
      `INSERT INTO hr_employee_loans
        (id, loan_no, employee_id, branch_id, kind, principal_amount, installment_amount,
         start_period_key, remaining_balance, status)
       VALUES ('priv-loan-1', 'PRV-LOAN-1', $1, $2, 'LOAN', 10000, 1000, '2026-01', 9000, 'ACTIVE')`,
      [EMP_SELF, BRANCH]
    );
    await pool!.query(
      `INSERT INTO hr_employee_documents
        (id, employee_id, doc_type, original_name, mime_type, byte_size, storage_key, content)
       VALUES ('priv-doc-1', $1, 'PAN', 'privacy-pan.pdf', 'application/pdf', 4,
         'priv-storage-1', decode('74657374', 'hex'))`,
      [EMP_SELF]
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

  test('sensitive employee and profile reads append access rows; masked reads do not', async () => {
    const detail = await get(`/api/employees/${EMP_A}`, managerToken);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.panNumber, '100100100');

    const detailRows = (
      await pool!.query(
        `SELECT * FROM hr_sensitive_access_logs
          WHERE employee_id = $1 AND source = 'GET /api/employees/:id'`,
        [EMP_A]
      )
    ).rows;
    assert.equal(detailRows.length, 1, 'one detailed employee read must append one row');
    assert.equal(detailRows[0].user_email, HR_MANAGER.email);
    assert.equal(detailRows[0].branch_id, BRANCH);
    assert.equal(detailRows[0].access_scope, 'HR');
    assert.ok(detailRows[0].fields_accessed.includes('panNumber'));
    assert.ok(detailRows[0].fields_accessed.includes('bankAccount'));
    assert.ok(detailRows[0].fields_accessed.includes('monthlySalary'));

    const crossBranch = await get(`/api/employees/${EMP_B}`, managerToken);
    assert.equal(crossBranch.status, 403, JSON.stringify(crossBranch.json));
    const crossRows = await pool!.query(
      `SELECT id FROM hr_sensitive_access_logs WHERE employee_id = $1`,
      [EMP_B]
    );
    assert.equal(crossRows.rows.length, 0, 'a refused cross-branch read must not log a disclosure');

    const maskedDetail = await get(`/api/employees/${EMP_A}`, auditorToken);
    assert.equal(maskedDetail.status, 200, JSON.stringify(maskedDetail.json));
    assert.equal(maskedDetail.json.panNumber, null);
    assert.equal(maskedDetail.json.bankAccount, null);
    const detailRowsAfterMasked = await pool!.query(
      `SELECT id FROM hr_sensitive_access_logs
        WHERE employee_id = $1 AND source = 'GET /api/employees/:id'`,
      [EMP_A]
    );
    assert.equal(
      detailRowsAfterMasked.rows.length,
      1,
      'a masked read discloses no sensitive field and must not append a row'
    );

    const profile = await get(`/api/employees/${EMP_A}/profile`, managerToken);
    assert.equal(profile.status, 200, JSON.stringify(profile.json));
    assert.equal(profile.json.masked, false);
    assert.equal(profile.json.profile.medicalDetails, 'No major conditions');
    const profileRows = (
      await pool!.query(
        `SELECT * FROM hr_sensitive_access_logs
          WHERE employee_id = $1 AND source = 'GET /api/employees/:id/profile'`,
        [EMP_A]
      )
    ).rows;
    assert.equal(profileRows.length, 1);
    assert.ok(profileRows[0].fields_accessed.includes('medicalDetails'));
    assert.ok(profileRows[0].fields_accessed.includes('permanentAddress'));

    const maskedProfile = await get(`/api/employees/${EMP_A}/profile`, auditorToken);
    assert.equal(maskedProfile.status, 200, JSON.stringify(maskedProfile.json));
    assert.equal(maskedProfile.json.masked, true);
    const profileRowsAfterMasked = await pool!.query(
      `SELECT id FROM hr_sensitive_access_logs
        WHERE employee_id = $1 AND source = 'GET /api/employees/:id/profile'`,
      [EMP_A]
    );
    assert.equal(profileRowsAfterMasked.rows.length, 1);

    const list = await get(`/api/employees?branchId=${BRANCH}`, managerToken);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.length, 2);
    const bulkRows = (
      await pool!.query(
        `SELECT * FROM hr_sensitive_access_logs
          WHERE source = 'GET /api/employees' AND user_email = $1 AND branch_id = $2`,
        [HR_MANAGER.email, BRANCH]
      )
    ).rows;
    assert.equal(bulkRows.length, 1, 'one full-PII bulk list read appends one summary row');
    assert.equal(bulkRows[0].employee_id, null);
    assert.match(bulkRows[0].employee_name, /Bulk employee list \(2 employees\)/);
    assert.equal(bulkRows[0].branch_id, BRANCH);

    const maskedList = await get(`/api/employees?branchId=${BRANCH}`, auditorToken);
    assert.equal(maskedList.status, 200, JSON.stringify(maskedList.json));
    assert.equal(maskedList.json[0].panNumber, null);
    const bulkRowsAfterMasked = await pool!.query(
      `SELECT id FROM hr_sensitive_access_logs
        WHERE source = 'GET /api/employees' AND user_email = $1 AND branch_id = $2`,
      [HR_MANAGER.email, BRANCH]
    );
    assert.equal(bulkRowsAfterMasked.rows.length, 1);

    const selfProfile = await get('/api/hr/self-service/profile', selfToken);
    assert.equal(selfProfile.status, 200, JSON.stringify(selfProfile.json));
    assert.equal(selfProfile.json.id, EMP_SELF);
    const selfRows = (
      await pool!.query(
        `SELECT * FROM hr_sensitive_access_logs
          WHERE employee_id = $1 AND source = 'GET /api/hr/self-service/profile'`,
        [EMP_SELF]
      )
    ).rows;
    assert.equal(selfRows.length, 1);
    assert.equal(selfRows[0].access_scope, 'SELF');
    assert.ok(selfRows[0].fields_accessed.includes('panNumber'));
  });

  test('access-log listing is branch-scoped and refuses selectors or missing permission', async () => {
    await insertAccessLog('priv-log-a', BRANCH, EMP_A, 'PRV-01', 'Privacy One', 'TEST-A');
    await insertAccessLog('priv-log-b', OTHER_BRANCH, EMP_B, 'PRV-02', 'Privacy Other', 'TEST-B');
    await insertAccessLog(
      'priv-log-self',
      BRANCH,
      EMP_A,
      'PRV-01',
      'Privacy One',
      'TEST-SELF',
      'SELF'
    );

    const listed = await get('/api/hr/privacy/sensitive-access', managerToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.equal(listed.json.scope.branchId, BRANCH);
    assert.ok(listed.json.rows.some((row: any) => row.id === 'priv-log-a'));
    assert.ok(listed.json.rows.some((row: any) => row.id === 'priv-log-self'));
    assert.ok(
      !listed.json.rows.some((row: any) => row.id === 'priv-log-b'),
      'another branch row must not appear'
    );
    assert.ok(listed.json.rows.every((row: any) => row.branchId === BRANCH));
    assert.ok(listed.json.rows.every((row: any) => Array.isArray(row.fields)));

    const filteredEmployee = await get(
      `/api/hr/privacy/sensitive-access?employeeId=${EMP_A}`,
      managerToken
    );
    assert.equal(filteredEmployee.status, 200, JSON.stringify(filteredEmployee.json));
    assert.ok(
      filteredEmployee.json.rows.length >= 2 &&
        filteredEmployee.json.rows.every((row: any) => row.employeeId === EMP_A)
    );

    const filteredSelf = await get('/api/hr/privacy/sensitive-access?scope=SELF', managerToken);
    assert.equal(filteredSelf.status, 200, JSON.stringify(filteredSelf.json));
    assert.ok(filteredSelf.json.rows.some((row: any) => row.id === 'priv-log-self'));
    assert.ok(filteredSelf.json.rows.every((row: any) => row.accessScope === 'SELF'));

    const limited = await get('/api/hr/privacy/sensitive-access?limit=1', managerToken);
    assert.equal(limited.status, 200, JSON.stringify(limited.json));
    assert.equal(limited.json.limit, 1);
    assert.equal(limited.json.rows.length, 1);

    const global = await get('/api/hr/privacy/sensitive-access?limit=200', adminToken);
    assert.equal(global.status, 200, JSON.stringify(global.json));
    assert.equal(global.json.scope.branchId, null);
    assert.ok(global.json.rows.some((row: any) => row.id === 'priv-log-a'));
    assert.ok(global.json.rows.some((row: any) => row.id === 'priv-log-b'));

    const otherBranch = await get(
      `/api/hr/privacy/sensitive-access?branchId=${OTHER_BRANCH}`,
      managerToken
    );
    assert.equal(otherBranch.status, 403, JSON.stringify(otherBranch.json));
    const allWidening = await get('/api/hr/privacy/sensitive-access?branchId=ALL', managerToken);
    assert.equal(allWidening.status, 403, JSON.stringify(allWidening.json));
    const unknownFilter = await get('/api/hr/privacy/sensitive-access?foo=1', managerToken);
    assert.equal(unknownFilter.status, 403, JSON.stringify(unknownFilter.json));
    const repeatedFilter = await get(
      '/api/hr/privacy/sensitive-access?limit=1&limit=2',
      managerToken
    );
    assert.equal(repeatedFilter.status, 403, JSON.stringify(repeatedFilter.json));
    const badScope = await get('/api/hr/privacy/sensitive-access?scope=OTHER', managerToken);
    assert.equal(badScope.status, 400, JSON.stringify(badScope.json));
    const badLimit = await get('/api/hr/privacy/sensitive-access?limit=0', managerToken);
    assert.equal(badLimit.status, 400, JSON.stringify(badLimit.json));
    const selfRead = await get('/api/hr/privacy/sensitive-access', selfToken);
    assert.equal(selfRead.status, 403, JSON.stringify(selfRead.json));
    const otherManagerRead = await get('/api/hr/privacy/sensitive-access', otherManagerToken);
    assert.equal(otherManagerRead.status, 200, JSON.stringify(otherManagerRead.json));
    assert.ok(otherManagerRead.json.rows.every((row: any) => row.branchId === OTHER_BRANCH));
  });

  test('self-service export returns only own data, download headers, audit and access row', async () => {
    const exported = await get('/api/hr/self-service/export', selfToken);
    assert.equal(exported.status, 200, JSON.stringify(exported.json));
    assert.match(
      exported.headers.get('content-disposition') || '',
      /^attachment; filename="my-data-export-PRV-03\.json"$/
    );
    assert.match(exported.headers.get('content-type') || '', /application\/json/);
    assert.equal(exported.json.exportVersion, 1);
    assert.ok(exported.json.generatedAt);
    assert.equal(exported.json.profile.id, EMP_SELF);
    assert.equal(exported.json.profile.employeeCode, 'PRV-03');
    assert.equal(exported.json.profile.panNumber, '300300300');
    assert.ok(Array.isArray(exported.json.payslips));
    assert.ok(Array.isArray(exported.json.leave.balances));
    assert.ok(Array.isArray(exported.json.leave.requests));
    assert.ok(Array.isArray(exported.json.attendance.records));
    assert.equal(exported.json.documents.documents.length, 1);
    assert.equal(exported.json.documents.documents[0].title, 'privacy-pan.pdf');
    assert.equal(exported.json.documents.summary.totalDocuments, 1);
    assert.equal(exported.json.benefits.length, 1);
    assert.equal(exported.json.benefits[0].planName, 'Privacy Health Plan');
    assert.equal(exported.json.benefits[0].coverageAmount, 500000);
    assert.equal(exported.json.expenseClaims.length, 1);
    assert.equal(exported.json.expenseClaims[0].description, 'Privacy claim');
    assert.equal(exported.json.expenseClaims[0].amount, 1250.5);
    assert.equal(exported.json.loans.length, 1);
    assert.equal(exported.json.loans[0].loanNo, 'PRV-LOAN-1');
    assert.equal(exported.json.loans[0].remainingBalance, 9000);

    const serialized = JSON.stringify(exported.json);
    assert.doesNotMatch(serialized, /PRV-01|Privacy One|PRV-02|Privacy Other/);
    assert.doesNotMatch(serialized, /100100100|200200200/);

    const auditRows = (
      await pool!.query(
        `SELECT action, details, branch_id FROM audit_logs
          WHERE action = 'EXPORT_SELF_SERVICE_DATA' AND user_email = $1`,
        [SELF.email]
      )
    ).rows;
    assert.equal(auditRows.length, 1);
    assert.match(auditRows[0].details, /PRV-03/);
    assert.equal(auditRows[0].branch_id, BRANCH);

    const accessRows = (
      await pool!.query(
        `SELECT * FROM hr_sensitive_access_logs
          WHERE employee_id = $1 AND source = 'GET /api/hr/self-service/export'`,
        [EMP_SELF]
      )
    ).rows;
    assert.equal(accessRows.length, 1);
    assert.equal(accessRows[0].access_scope, 'SELF');
    assert.equal(accessRows[0].user_email, SELF.email);
    assert.ok(accessRows[0].fields_accessed.includes('profile'));
    assert.ok(accessRows[0].fields_accessed.includes('payslips'));

    const selector = await get(`/api/hr/self-service/export?employeeId=${EMP_A}`, selfToken);
    assert.equal(selector.status, 403, JSON.stringify(selector.json));
    const allWidening = await get('/api/hr/self-service/export?branchId=ALL', selfToken);
    assert.equal(allWidening.status, 403, JSON.stringify(allWidening.json));
    const anonymous = await get('/api/hr/self-service/export', null);
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.json));
  });

  test('sensitive access log is append-only', async () => {
    await insertAccessLog('priv-log-lock', BRANCH, EMP_A, 'PRV-01', 'Privacy One', 'TEST-LOCK');
    const client = await pool!.connect();
    try {
      // The runner opens the test URL with allow_ledger_purge=on for cleanup;
      // turn it off on this connection to prove the table's own guard.
      await client.query(`SELECT set_config('inventory.allow_ledger_purge', 'off', false)`);
      await assert.rejects(
        () =>
          client.query(`UPDATE hr_sensitive_access_logs SET source = 'TAMPER' WHERE id = $1`, [
            'priv-log-lock',
          ]),
        /append-only/i
      );
      await assert.rejects(
        () => client.query(`DELETE FROM hr_sensitive_access_logs WHERE id = $1`, ['priv-log-lock']),
        /append-only/i
      );
    } finally {
      await client
        .query(`SELECT set_config('inventory.allow_ledger_purge', 'on', false)`)
        .catch(() => undefined);
      client.release();
    }
  });
});
