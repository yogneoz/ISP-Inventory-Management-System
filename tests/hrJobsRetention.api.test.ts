/**
 * Scheduled HR jobs and post-exit retention — real HTTP + throwaway PostgreSQL.
 *
 * Proves:
 *   - job definitions, branch-scoped run log and permission/branch refusals;
 *   - accrual and carry-forward run through the job runner with the same
 *     idempotent SQL as the manual endpoints;
 *   - a completed job/scope/period is skipped on re-run (one SUCCESS row);
 *   - a FAILED attempt is visible as a warning until a later SUCCESS;
 *   - retention lists only exited employees, refuses active staff, protects
 *     the branch boundary and the 7-year/10-year windows;
 *   - anonymise scrubs identifiers/files and keeps payroll-related history;
 *   - purge is allowed only after anonymisation and the 10-year window;
 *   - both retention actions write an audit row.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  createThrowawayDatabase,
  dropThrowawayDatabase,
  type ThrowawayDatabase,
} from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_hr_jobs_retention_test';
const BR = 'HJR-BR';
const OB = 'HJR-OB';
const EMP_ACTIVE = 'hjr-emp-active';
const EMP_OTHER = 'hjr-emp-other';
const EMP_OLD = 'hjr-emp-old';
const EMP_MID = 'hjr-emp-mid';
const EMP_NEW = 'hjr-emp-new';
const TYPE_ACCRUAL = 'hjr-type-accrual';
const TYPE_CARRY = 'hjr-type-carry';
const USER_OLD = 'hjr-user-old';

const ADMIN = {
  id: 'hjr-admin',
  email: 'hjr-admin@example.com',
  name: 'HJR Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const MANAGER = {
  id: 'hjr-manager',
  email: 'hjr-manager@example.com',
  name: 'HJR Manager',
  role: 'HR_MANAGER',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;
const OTHER_MANAGER = {
  id: 'hjr-other-manager',
  email: 'hjr-other-manager@example.com',
  name: 'HJR Other Manager',
  role: 'HR_MANAGER',
  branchId: OB,
  allowedBranchIds: [OB],
  canSwitchUser: false,
} as any;
const FRONT_DESK = {
  id: 'hjr-frontdesk',
  email: 'hjr-frontdesk@example.com',
  name: 'HJR Front Desk',
  role: 'FRONT_DESK',
  branchId: BR,
  allowedBranchIds: [BR],
  canSwitchUser: false,
} as any;

let dbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({
    connectionString: testDatabaseConnectionString() ?? undefined,
    connectionTimeoutMillis: 2000,
  });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    dbReachable = true;
  } catch {
    dbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

describe('scheduled HR jobs and post-exit retention (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let adminToken = '';
  let managerToken = '';
  let otherManagerToken = '';
  let frontDeskToken = '';

  async function request(
    method: 'GET' | 'POST',
    pathName: string,
    body?: unknown,
    auth: string | null = adminToken
  ) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      method,
      headers: {
        ...(auth === null ? {} : { authorization: 'Bearer ' + auth }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON error bodies are asserted by status */
    }
    return { status: res.status, json };
  }
  const get = (pathName: string, auth: string | null = adminToken) =>
    request('GET', pathName, undefined, auth);
  const post = (pathName: string, body: unknown, auth: string | null = adminToken) =>
    request('POST', pathName, body, auth);

  before(async () => {
    const base = testDatabaseConnectionString();
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);
    pointDatabaseAt(throwaway.url);

    const { createApp, registerAllRoutes } = await import('../server/src/app');
    const { realPoolInstance, ensurePostgresConnection } = await import('../server/db');
    realPoolInstance?.on?.('error', () => undefined);
    assert.equal(await ensurePostgresConnection(), true, 'the throwaway database must be reachable');

    const { ensureReferenceData, ensureBsDayRecords } = await import('./fixtures/referenceData');
    const { issueAuthToken } = await import('../server/src/middleware/auth');
    const { setPermissionMatrix } = await import('../server/src/state/runtimeState');
    const { DEFAULT_PERMISSIONS_MATRIX } = await import('../client/src/utils/permissionMatrixData');
    await ensureReferenceData(throwaway.pool);
    await ensureBsDayRecords(throwaway.pool, ['2027-03-31']);
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));

    adminToken = issueAuthToken(ADMIN);
    managerToken = issueAuthToken(MANAGER);
    otherManagerToken = issueAuthToken(OTHER_MANAGER);
    frontDeskToken = issueAuthToken(FRONT_DESK);

    const db = throwaway.pool;
    await db.query(
      `INSERT INTO branches (id, code, name, location) VALUES
         ($1, 'HJR1', 'HJR Branch', 'Kathmandu'),
         ($2, 'HJR2', 'HJR Other Branch', 'Pokhara')`,
      [BR, OB]
    );
    await db.query(
      `INSERT INTO users (id, email, password, name, role, branch_id, status)
       VALUES ($1, 'hjr-user-old@example.com', 'test-not-a-real-hash', 'HJR Old User', 'FRONT_DESK', $2, 'active')`,
      [USER_OLD, BR]
    );
    await db.query(
      `INSERT INTO hr_leave_types (id, code, name, annual_quota_days, accrual_method, accrual_days_per_month,
         carry_forward_enabled, max_carry_forward_days, carry_forward_expiry_month, is_active)
       VALUES
         ($1, 'HJR-AL', 'HJR Accrual Leave', 24, 'MONTHLY', 2, FALSE, 0, NULL, TRUE),
         ($2, 'HJR-CF', 'HJR Carry Leave', 12, 'ANNUAL', 0, TRUE, 5, 3, TRUE)`,
      [TYPE_ACCRUAL, TYPE_CARRY]
    );
    await db.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, is_active, joining_date_ad)
       VALUES
         ($1, 'HJR-ACT', 'HJR Active', $3, TRUE, '2024-01-01'),
         ($2, 'HJR-OTH', 'HJR Other Branch', $4, TRUE, '2024-01-01')`,
      [EMP_ACTIVE, EMP_OTHER, BR, OB]
    );
    await db.query(
      `INSERT INTO employees
         (id, employee_code, name, branch_id, user_id, department, designation, pan_number, ssf_number,
          bank_name, bank_account, date_of_birth_ad, address, personal_contact, personal_email,
          emergency_contact_person, emergency_contact_number, father_name, medical_details,
          monthly_salary, is_active, joining_date_ad, separation_date_ad)
       VALUES
         ($1, 'HJR-OLD', 'HJR Old Exit', $4, $5, 'Operations', 'Technician', '111111111', 'SSF-HJR-OLD',
          'Old Bank', 'ACC-OLD', '1980-01-01', 'Old Address', '9800000001', 'old@example.com',
          'Old Contact', '9800000002', 'Old Father', 'Old medical', 50000, FALSE, '2010-01-01', '2015-01-01'),
         ($2, 'HJR-MID', 'HJR Mid Exit', $4, NULL, 'Operations', 'Engineer', '222222222', 'SSF-HJR-MID',
          'Mid Bank', 'ACC-MID', '1985-01-01', 'Mid Address', '9800000003', 'mid@example.com',
          'Mid Contact', '9800000004', 'Mid Father', 'Mid medical', 60000, FALSE, '2012-01-01', '2017-06-01'),
         ($3, 'HJR-NEW', 'HJR New Exit', $4, NULL, 'Operations', 'Engineer', '333333333', 'SSF-HJR-NEW',
          'New Bank', 'ACC-NEW', '1990-01-01', 'New Address', '9800000005', 'new@example.com',
          'New Contact', '9800000006', 'New Father', 'New medical', 70000, FALSE, '2018-01-01', '2025-01-01')`,
      [EMP_OLD, EMP_MID, EMP_NEW, BR, USER_OLD]
    );
    await db.query(
      `INSERT INTO hr_leave_balances (id, employee_id, branch_id, leave_type_id, balance_year, entitlement_days)
       VALUES ('hjr-bal-old', $1, $2, $3, 2014, 12)`,
      [EMP_OLD, BR, TYPE_CARRY]
    );
    await db.query(
      `INSERT INTO hr_employee_documents
         (id, employee_id, doc_type, original_name, mime_type, byte_size, storage_key, content)
       VALUES ('hjr-doc-old', $1, 'PAN', 'old-pan.pdf', 'application/pdf', 4, 'hjr-storage-old', decode('74657374', 'hex'))`,
      [EMP_OLD]
    );
    await db.query(
      `INSERT INTO hr_employee_family_members (id, employee_id, name, relation)
       VALUES ('hjr-family-old', $1, 'Old Family', 'Spouse')`,
      [EMP_OLD]
    );
    await db.query(
      `INSERT INTO hr_employee_benefits
         (id, employee_id, branch_id, benefit_type, plan_name, provider, policy_number, start_date_ad, start_date_bs)
       VALUES ('hjr-benefit-old', $1, $2, 'HEALTH_INSURANCE', 'Old Plan', 'Old Insurer', 'POL-OLD', '2014-01-01', '2070-09-17')`,
      [EMP_OLD, BR]
    );
    await db.query(
      `INSERT INTO hr_expense_claims (id, employee_id, branch_id, category, amount, description)
       VALUES ('hjr-claim-old', $1, $2, 'TRAVEL', 100, 'Old claim description')`,
      [EMP_OLD, BR]
    );

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    closeServer = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });
  });

  after(async () => {
    if (closeServer) await closeServer();
    if (throwaway) await dropThrowawayDatabase(throwaway.adminPool, TEST_DB);
  });

  test('job definitions and guards: permission, branch, unknown job and period', async () => {
    const listed = await get('/api/hr/jobs', managerToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.ok(listed.json.jobs.some((job: any) => job.key === 'LEAVE_ACCRUAL'));
    assert.ok(listed.json.jobs.some((job: any) => job.key === 'LEAVE_CARRY_FORWARD'));
    assert.equal(listed.json.warning, false);

    const denied = await post('/api/hr/jobs/LEAVE_ACCRUAL/run', { periodKey: '2026-12' }, frontDeskToken);
    assert.equal(denied.status, 403);
    const foreign = await post('/api/hr/jobs/LEAVE_ACCRUAL/run', { periodKey: '2026-12', branchId: OB }, managerToken);
    assert.equal(foreign.status, 403);
    const unknown = await post('/api/hr/jobs/NOPE/run', { periodKey: '2026-12' }, adminToken);
    assert.equal(unknown.status, 404);
    const badPeriod = await post('/api/hr/jobs/LEAVE_ACCRUAL/run', { periodKey: '2026-13' }, managerToken);
    assert.equal(badPeriod.status, 400);
    const unknownFilter = await get('/api/hr/jobs?nope=1', managerToken);
    assert.equal(unknownFilter.status, 403);
  });

  test('accrual job is branch-scoped, idempotent and safe to re-run', async () => {
    const first = await post('/api/hr/jobs/LEAVE_ACCRUAL/run', { periodKey: '2026-12' }, managerToken);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.skipped, false);
    assert.equal(first.json.run.status, 'SUCCESS');
    assert.equal(first.json.branchId, BR);

    const balance = await throwaway!.pool.query(
      `SELECT accrued_days::numeric AS accrued FROM hr_leave_balances
        WHERE employee_id = $1 AND leave_type_id = $2 AND balance_year = 2026`,
      [EMP_ACTIVE, TYPE_ACCRUAL]
    );
    assert.equal(Number(balance.rows[0]?.accrued), 24, 'month 12 x 2 days = 24');
    const otherBalance = await throwaway!.pool.query(
      `SELECT id FROM hr_leave_balances
        WHERE employee_id = $1 AND leave_type_id = $2 AND balance_year = 2026`,
      [EMP_OTHER, TYPE_ACCRUAL]
    );
    assert.equal(otherBalance.rows.length, 0, 'a branch run must not touch another branch');

    const second = await post('/api/hr/jobs/LEAVE_ACCRUAL/run', { periodKey: '2026-12' }, managerToken);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.skipped, true);
    assert.equal(second.json.run.id, first.json.run.id);
    const successRows = await throwaway!.pool.query(
      `SELECT count(*)::int AS count FROM hr_job_runs
        WHERE job_key = 'LEAVE_ACCRUAL' AND scope_key = $1 AND period_key = '2026-12' AND status = 'SUCCESS'`,
      [BR]
    );
    assert.equal(successRows.rows[0].count, 1);
    const balanceAfter = await throwaway!.pool.query(
      `SELECT accrued_days::numeric AS accrued FROM hr_leave_balances
        WHERE employee_id = $1 AND leave_type_id = $2 AND balance_year = 2026`,
      [EMP_ACTIVE, TYPE_ACCRUAL]
    );
    assert.equal(Number(balanceAfter.rows[0]?.accrued), 24, 're-run must not double accrual');

    const otherView = await get('/api/hr/jobs', otherManagerToken);
    assert.equal(otherView.status, 200, JSON.stringify(otherView.json));
    const accrualForOther = otherView.json.jobs.find((job: any) => job.key === 'LEAVE_ACCRUAL');
    assert.equal(accrualForOther.lastRun, null, 'another branch must not see this branch run');

    const foreignList = await get(`/api/hr/jobs?branchId=${BR}`, otherManagerToken);
    assert.equal(foreignList.status, 403);
  });

  test('carry-forward job caps and expires the carried grant and re-runs safely', async () => {
    await throwaway!.pool.query(
      `INSERT INTO hr_leave_balances (id, employee_id, branch_id, leave_type_id, balance_year, entitlement_days)
       VALUES ('hjr-bal-2025', $1, $2, $3, 2025, 12)`,
      [EMP_ACTIVE, BR, TYPE_CARRY]
    );
    const first = await post(
      '/api/hr/jobs/LEAVE_CARRY_FORWARD/run',
      { periodKey: '2025', branchId: BR },
      adminToken
    );
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.skipped, false);
    assert.equal(first.json.run.status, 'SUCCESS');
    const carried = await throwaway!.pool.query(
      `SELECT carried_forward_days::numeric AS days, carry_forward_expiry_date::text AS expiry
         FROM hr_leave_balances
        WHERE employee_id = $1 AND leave_type_id = $2 AND balance_year = 2026`,
      [EMP_ACTIVE, TYPE_CARRY]
    );
    assert.equal(Number(carried.rows[0]?.days), 5, 'cap is 5 days');
    assert.equal(carried.rows[0]?.expiry, '2026-03-31', 'expiry is the end of month 3 in the target year');

    const rerun = await post(
      '/api/hr/jobs/LEAVE_CARRY_FORWARD/run',
      { periodKey: '2025', branchId: BR },
      adminToken
    );
    assert.equal(rerun.status, 200, JSON.stringify(rerun.json));
    assert.equal(rerun.json.skipped, true);
  });

  test('a FAILED attempt raises a warning until a later SUCCESS clears it', async () => {
    await throwaway!.pool.query(
      `INSERT INTO hr_job_runs (id, job_key, scope_key, period_key, status, error_message, duration_ms, triggered_by)
       VALUES ('hjr-failed-run', 'LEAVE_ACCRUAL', $1, '2031-01', 'FAILED', 'simulated database failure', 12, 'hjr-manager@example.com')`,
      [BR]
    );
    const warned = await get(`/api/hr/jobs?branchId=${BR}`, managerToken);
    assert.equal(warned.status, 200, JSON.stringify(warned.json));
    assert.equal(warned.json.warning, true);
    const accrual = warned.json.jobs.find((job: any) => job.key === 'LEAVE_ACCRUAL');
    assert.equal(accrual.warning, true);
    assert.equal(accrual.lastRun.status, 'FAILED');
    assert.match(accrual.lastRun.errorMessage, /simulated database failure/);

    // The same warning appears on the HR alerts endpoint the Reports screen
    // already reads, so the failure is visible without opening the jobs API.
    const alertsWarned = await get(`/api/hr/alerts?branchId=${BR}`, managerToken);
    assert.equal(alertsWarned.status, 200, JSON.stringify(alertsWarned.json));
    assert.equal(alertsWarned.json.jobFailureWarning.warning, true);
    assert.equal(alertsWarned.json.jobFailureWarning.jobs[0].key, 'LEAVE_ACCRUAL');
    assert.match(alertsWarned.json.jobFailureWarning.jobs[0].errorMessage, /simulated database failure/);

    const retry = await post('/api/hr/jobs/LEAVE_ACCRUAL/run', { periodKey: '2031-01' }, managerToken);
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.skipped, false);
    assert.equal(retry.json.run.status, 'SUCCESS');
    const cleared = await get(`/api/hr/jobs?branchId=${BR}`, managerToken);
    assert.equal(cleared.json.warning, false);
    assert.equal(cleared.json.jobs.find((job: any) => job.key === 'LEAVE_ACCRUAL').warning, false);
    const alertsCleared = await get(`/api/hr/alerts?branchId=${BR}`, managerToken);
    assert.equal(alertsCleared.json.jobFailureWarning.warning, false);
  });

  test('retention list classifies exited staff and hides active employees', async () => {
    const listed = await get('/api/hr/employee-retention', managerToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.equal(listed.json.policy.anonymiseAfterYears, 7);
    assert.equal(listed.json.policy.purgeAfterYears, 10);
    const byCode = Object.fromEntries(listed.json.rows.map((row: any) => [row.employeeCode, row]));
    assert.equal(byCode['HJR-ACT'], undefined, 'active staff are not retention candidates');
    assert.equal(byCode['HJR-OLD'].status, 'ELIGIBLE_FOR_ANONYMISATION');
    assert.equal(byCode['HJR-MID'].status, 'ELIGIBLE_FOR_ANONYMISATION');
    assert.equal(byCode['HJR-NEW'].status, 'RETAINED');
    assert.equal(byCode['HJR-OLD'].retentionUntilAD, '2022-01-01');
    assert.equal(byCode['HJR-OLD'].purgeEligibleOnAD, '2025-01-01');
    assert.equal(listed.json.summary.eligibleForAnonymisation, 2);
    assert.equal(listed.json.summary.retained, 1);

    const denied = await get('/api/hr/employee-retention', frontDeskToken);
    assert.equal(denied.status, 403);
    const foreign = await get(`/api/hr/employee-retention?branchId=${BR}`, otherManagerToken);
    assert.equal(foreign.status, 403);
    const badFilter = await get('/api/hr/employee-retention?asOf=2030-01-01', managerToken);
    assert.equal(badFilter.status, 403);
  });

  test('anonymise refuses active staff, wrong confirmation and cross-branch; scrubs PII and keeps history', async () => {
    const active = await post(
      `/api/hr/employee-retention/${EMP_ACTIVE}/anonymise`,
      { confirmEmployeeCode: 'HJR-ACT' },
      managerToken
    );
    assert.equal(active.status, 409);

    const wrongConfirm = await post(
      `/api/hr/employee-retention/${EMP_OLD}/anonymise`,
      { confirmEmployeeCode: 'WRONG' },
      managerToken
    );
    assert.equal(wrongConfirm.status, 400);

    const crossBranch = await post(
      `/api/hr/employee-retention/${EMP_OLD}/anonymise`,
      { confirmEmployeeCode: 'HJR-OLD' },
      otherManagerToken
    );
    assert.equal(crossBranch.status, 403);

    const noManage = await post(
      `/api/hr/employee-retention/${EMP_OLD}/anonymise`,
      { confirmEmployeeCode: 'HJR-OLD' },
      frontDeskToken
    );
    assert.equal(noManage.status, 403);

    const anonymised = await post(
      `/api/hr/employee-retention/${EMP_OLD}/anonymise`,
      { confirmEmployeeCode: 'HJR-OLD' },
      managerToken
    );
    assert.equal(anonymised.status, 200, JSON.stringify(anonymised.json));
    assert.equal(anonymised.json.employee.status, 'ELIGIBLE_FOR_PURGE');

    const row = (
      await throwaway!.pool.query(
        `SELECT name, user_id, pan_number, ssf_number, bank_account, bank_name, address,
                father_name, medical_details, monthly_salary, anonymised_at, anonymised_by
           FROM employees WHERE id = $1`,
        [EMP_OLD]
      )
    ).rows[0];
    assert.equal(row.name, 'Anonymised Employee HJR-OLD');
    assert.equal(row.user_id, null);
    for (const column of ['pan_number', 'ssf_number', 'bank_account', 'bank_name', 'address', 'father_name', 'medical_details', 'monthly_salary']) {
      assert.equal(row[column], null, `${column} must be anonymised`);
    }
    assert.ok(row.anonymised_at);
    assert.equal(row.anonymised_by, MANAGER.email);

    const docs = await throwaway!.pool.query(
      'SELECT count(*)::int AS count FROM hr_employee_documents WHERE employee_id = $1',
      [EMP_OLD]
    );
    const family = await throwaway!.pool.query(
      'SELECT count(*)::int AS count FROM hr_employee_family_members WHERE employee_id = $1',
      [EMP_OLD]
    );
    const benefit = (
      await throwaway!.pool.query(
        'SELECT provider, policy_number, notes FROM hr_employee_benefits WHERE id = $1',
        ['hjr-benefit-old']
      )
    ).rows[0];
    const claim = (
      await throwaway!.pool.query('SELECT description, decision_note FROM hr_expense_claims WHERE id = $1', [
        'hjr-claim-old',
      ])
    ).rows[0];
    assert.equal(docs.rows[0].count, 0);
    assert.equal(family.rows[0].count, 0);
    assert.equal(benefit.provider, null);
    assert.equal(benefit.policy_number, null);
    assert.equal(claim.description, '');

    const kept = await throwaway!.pool.query(
      "SELECT count(*)::int AS count FROM hr_leave_balances WHERE id = 'hjr-bal-old'"
    );
    assert.equal(kept.rows[0].count, 1, 'payroll/leave history stays linked to the employee id');

    const audit = await throwaway!.pool.query(
      "SELECT action FROM audit_logs WHERE action = 'ANONYMISE_HR_EMPLOYEE' AND branch_id = $1",
      [BR]
    );
    assert.equal(audit.rows.length, 1, 'anonymisation must write one audit row');

    const again = await post(
      `/api/hr/employee-retention/${EMP_OLD}/anonymise`,
      { confirmEmployeeCode: 'HJR-OLD' },
      managerToken
    );
    assert.equal(again.status, 409);
  });

  test('purge requires anonymisation and the 10-year window, then marks and audits the row', async () => {
    const purgeBeforeAnonymise = await post(
      `/api/hr/employee-retention/${EMP_MID}/purge`,
      { confirmEmployeeCode: 'HJR-MID' },
      managerToken
    );
    assert.equal(purgeBeforeAnonymise.status, 409);

    const anonymiseMid = await post(
      `/api/hr/employee-retention/${EMP_MID}/anonymise`,
      { confirmEmployeeCode: 'HJR-MID' },
      managerToken
    );
    assert.equal(anonymiseMid.status, 200, JSON.stringify(anonymiseMid.json));
    const tooEarly = await post(
      `/api/hr/employee-retention/${EMP_MID}/purge`,
      { confirmEmployeeCode: 'HJR-MID' },
      managerToken
    );
    assert.equal(tooEarly.status, 409);
    assert.match(tooEarly.json.message, /2027-06-01/);

    const wrongConfirm = await post(
      `/api/hr/employee-retention/${EMP_OLD}/purge`,
      { confirmEmployeeCode: 'WRONG' },
      managerToken
    );
    assert.equal(wrongConfirm.status, 400);
    const purged = await post(
      `/api/hr/employee-retention/${EMP_OLD}/purge`,
      { confirmEmployeeCode: 'HJR-OLD' },
      managerToken
    );
    assert.equal(purged.status, 200, JSON.stringify(purged.json));
    assert.equal(purged.json.employee.status, 'PURGED');
    assert.ok(purged.json.employee.purgedAt);

    const audit = await throwaway!.pool.query(
      "SELECT action FROM audit_logs WHERE action = 'PURGE_HR_EMPLOYEE' AND branch_id = $1",
      [BR]
    );
    assert.equal(audit.rows.length, 1, 'purge must write one audit row');
    const again = await post(
      `/api/hr/employee-retention/${EMP_OLD}/purge`,
      { confirmEmployeeCode: 'HJR-OLD' },
      managerToken
    );
    assert.equal(again.status, 409);
  });

  test('integrity checks pass on a healthy database and report a broken loan balance', async () => {
    const { hrIntegrityFailures } = await import('../scripts/hrIntegrityChecks.mjs');
    assert.deepEqual(await hrIntegrityFailures(throwaway!.pool), []);
    await throwaway!.pool.query(
      `INSERT INTO hr_employee_loans
         (id, loan_no, employee_id, branch_id, kind, principal_amount, installment_amount,
          start_period_key, remaining_balance, status)
       VALUES ('hjr-loan-bad', 'HJR-LOAN-BAD', $1, $2, 'LOAN', 1000, 100, '2026-01', 900, 'ACTIVE')`,
      [EMP_ACTIVE, BR]
    );
    const failures = await hrIntegrityFailures(throwaway!.pool);
    assert.ok(
      failures.some((failure: string) => /employee loan/i.test(failure)),
      `a loan without a disbursement entry must be reported: ${failures.join('; ')}`
    );
  });

  test('hr_job_runs is append-only', async () => {
    // The runner connection carries inventory.allow_ledger_purge=on (needed by
    // tests that clean posted journals); open a normal connection to prove the
    // trigger refuses mutation outside that maintenance bypass.
    const plainUrl = new URL(throwaway!.url);
    plainUrl.searchParams.delete('options');
    const plain = new pg.Client({ connectionString: plainUrl.toString() });
    await plain.connect();
    try {
      await assert.rejects(
        plain.query("UPDATE hr_job_runs SET summary = 'tampered' WHERE id = 'hjr-failed-run'"),
        /append-only|immutable|not allowed/i
      );
      await assert.rejects(
        plain.query("DELETE FROM hr_job_runs WHERE id = 'hjr-failed-run'"),
        /append-only|immutable|not allowed/i
      );
    } finally {
      await plain.end();
    }
  });
});
