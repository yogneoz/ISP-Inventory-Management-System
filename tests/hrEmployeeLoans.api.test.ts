/**
 * P2-3 employee loan/advance ledger — real HTTP + PostgreSQL.
 *
 * Covers loan creation validation, permissions and branch scope; repayments
 * that reduce the balance and close the loan; automatic installment recovery
 * in the regular payroll draft; and recovery entries written when the run
 * posts (once only).
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { replayOnContention } from '../server/src/db/transactions';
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

const BRANCH = 'loans-branch';
const OTHER_BRANCH = 'loans-other-branch';
const FY = 'fy-loans';
const FY_CODE = '2084-LOANS';
const PERIOD = '2027-08';
const RUN_DATE = '2027-08-31';

const ADMIN = {
  id: 'loans-admin',
  email: 'loans-admin@example.com',
  name: 'Loans Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const HR_MANAGER = {
  id: 'loans-hr-manager',
  email: 'loans-hr-manager@example.com',
  name: 'Loans HR Manager',
  role: 'HR_MANAGER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const HR_OFFICER = {
  id: 'loans-hr-officer',
  email: 'loans-hr-officer@example.com',
  name: 'Loans HR Officer',
  role: 'HR_OFFICER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'loans-auditor',
  email: 'loans-auditor@example.com',
  name: 'Loans Auditor',
  role: 'AUDITOR',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const FINANCE = {
  id: 'loans-finance',
  email: 'loans-finance@example.com',
  name: 'Loans Finance',
  role: 'ACCOUNTANT',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;

const SLABS = [
  { lowerBound: 0, upperBound: 50000, ratePercent: 5 },
  { lowerBound: 50000, upperBound: 100000, ratePercent: 10 },
  { lowerBound: 100000, upperBound: null, ratePercent: 20 },
];

describe('employee loan ledger (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const hrToken = issueAuthToken(HR_MANAGER);
  const officerToken = issueAuthToken(HR_OFFICER);
  const auditorToken = issueAuthToken(AUDITOR);
  const financeToken = issueAuthToken(FINANCE);

  let emp1: any = null;
  let emp2: any = null;
  let loan1: any = null;
  let loan2: any = null;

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
      /* 204 has no body */
    }
    return { status: res.status, json };
  }
  const get = (path: string, auth = adminToken) => request('GET', path, undefined, auth);
  const post = (path: string, body: unknown, auth = adminToken) => request('POST', path, body, auth);

  async function cleanup() {
    await replayOnContention('Employee loans fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query('DELETE FROM hr_employee_loans WHERE branch_id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query('DELETE FROM gl_journals WHERE branch_id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query('DELETE FROM payroll_runs WHERE branch_id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query('DELETE FROM gl_periods WHERE fiscal_year_id = $1', [FY]);
    await pool!.query('DELETE FROM hr_employee_salary WHERE branch_id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query('DELETE FROM employees WHERE employee_code LIKE $1', ['LN-%']);
    await pool!.query('DELETE FROM hr_statutory_configs WHERE fiscal_year_id = $1', [FY]);
    await purgeAuditLogs(
      pool!,
      `DELETE FROM audit_logs
        WHERE branch_id = ANY($1::varchar[])
           OR user_email LIKE 'loans-%@example.com'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query('DELETE FROM branches WHERE id = ANY($1::varchar[])', [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query('DELETE FROM fiscal_years WHERE id = $1', [FY]);
  }

  before(async () => {
    await ensureReferenceData(pool!, RUN_DATE);
    const bs = await ensureBsDayRecords(pool!, ['2027-08-01', RUN_DATE]);
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'LNB', 'Loans Branch', 'Test'),
              ($2, 'LNO', 'Loans Other Branch', 'Test')`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO fiscal_years
         (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ($1, $2, '2027-08-01', '2027-10-31', $3, $4, FALSE, FALSE)`,
      [FY, FY_CODE, bs.get('2027-08-01')!, bs.get('2027-08-01')!]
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

    const config = await post('/api/hr/statutory-configs', {
      fiscalYearId: FY,
      employeeSsfPercent: 10,
      employerSsfPercent: 20,
      notes: 'Loans test configuration',
      slabs: SLABS,
    });
    assert.equal(config.status, 201, JSON.stringify(config.json));

    const emp1Res = await post('/api/employees', {
      employeeCode: 'LN-01',
      name: 'Loan One',
      branchId: BRANCH,
      department: 'Operations',
      designation: 'Engineer',
      joiningDateAD: '2027-08-01',
      monthlySalary: 60000,
    });
    const emp2Res = await post('/api/employees', {
      employeeCode: 'LN-02',
      name: 'Loan Two',
      branchId: BRANCH,
      department: 'Operations',
      designation: 'Technician',
      joiningDateAD: '2027-08-01',
      monthlySalary: 40000,
      ssfEligible: true,
    });
    assert.equal(emp1Res.status, 201, JSON.stringify(emp1Res.json));
    assert.equal(emp2Res.status, 201, JSON.stringify(emp2Res.json));
    emp1 = emp1Res.json;
    emp2 = emp2Res.json;

    const sal1 = await post('/api/hr/employee-salaries', {
      employeeId: emp1.id,
      effectiveFrom: '2027-08-01',
      monthlyGross: 60000,
      ssfEligible: false,
      overtimeRate: 100,
    });
    const sal2 = await post('/api/hr/employee-salaries', {
      employeeId: emp2.id,
      effectiveFrom: '2027-08-01',
      monthlyGross: 40000,
      ssfEligible: true,
      overtimeRate: 50,
    });
    assert.equal(sal1.status, 201, JSON.stringify(sal1.json));
    assert.equal(sal2.status, 201, JSON.stringify(sal2.json));
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  test('loan creation validates input, permission and branch scope', async () => {
    const initial = await get(`/api/hr/employee-loans?branchId=${BRANCH}`, auditorToken);
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    assert.deepEqual(initial.json, []);

    const officer = await post(
      '/api/hr/employee-loans',
      {
        employeeId: emp1.id,
        kind: 'LOAN',
        principalAmount: 30000,
        installmentAmount: 10000,
        startPeriodKey: PERIOD,
      },
      officerToken
    );
    assert.equal(officer.status, 403, JSON.stringify(officer.json));

    const invalid = [
      { employeeId: emp1.id, kind: 'GIFT', principalAmount: 100, installmentAmount: 50, startPeriodKey: PERIOD },
      { employeeId: emp1.id, kind: 'LOAN', principalAmount: 0, installmentAmount: 50, startPeriodKey: PERIOD },
      { employeeId: emp1.id, kind: 'LOAN', principalAmount: 100, installmentAmount: 200, startPeriodKey: PERIOD },
      { employeeId: emp1.id, kind: 'LOAN', principalAmount: 100, installmentAmount: 50, startPeriodKey: '2027-13' },
    ];
    for (const body of invalid) {
      const refused = await post('/api/hr/employee-loans', body, hrToken);
      assert.equal(refused.status, 400, JSON.stringify(body) + ' -> ' + JSON.stringify(refused.json));
    }

    const created = await post(
      '/api/hr/employee-loans',
      {
        employeeId: emp1.id,
        kind: 'LOAN',
        principalAmount: 30000,
        installmentAmount: 10000,
        startPeriodKey: PERIOD,
        notes: 'Staff loan',
      },
      hrToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    loan1 = created.json;
    assert.match(loan1.loanNo, /^HRLOAN-202708-/);
    assert.equal(loan1.remainingBalance, 30000);
    assert.equal(loan1.status, 'ACTIVE');
    assert.equal(loan1.entries.length, 1);
    assert.equal(loan1.entries[0].entryType, 'DISBURSEMENT');
    assert.equal(loan1.entries[0].amount, 30000);

    const advance = await post(
      '/api/hr/employee-loans',
      {
        employeeId: emp2.id,
        kind: 'ADVANCE',
        principalAmount: 5000,
        installmentAmount: 2000,
        startPeriodKey: PERIOD,
      },
      hrToken
    );
    assert.equal(advance.status, 201, JSON.stringify(advance.json));
    loan2 = advance.json;
    assert.equal(loan2.kind, 'ADVANCE');

    const otherManager = issueAuthToken({
      ...HR_MANAGER,
      id: 'loans-other-manager',
      email: 'loans-other-manager@example.com',
      branchId: OTHER_BRANCH,
      allowedBranchIds: [OTHER_BRANCH],
    });
    const otherRead = await get(`/api/hr/employee-loans/${loan1.id}`, otherManager);
    assert.equal(otherRead.status, 403, JSON.stringify(otherRead.json));
    const otherList = await get(`/api/hr/employee-loans?branchId=${BRANCH}`, otherManager);
    assert.equal(otherList.status, 403, JSON.stringify(otherList.json));

    const list = await get(`/api/hr/employee-loans?branchId=${BRANCH}`, auditorToken);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.length, 2);
    const onlyAdvances = await get(`/api/hr/employee-loans?branchId=${BRANCH}&kind=ADVANCE`, auditorToken);
    assert.equal(onlyAdvances.json.length, 1);
    assert.equal(onlyAdvances.json[0].id, loan2.id);
    const oneEmployee = await get(`/api/hr/employee-loans?branchId=${BRANCH}&employeeId=${emp1.id}`, auditorToken);
    assert.equal(oneEmployee.json.length, 1);
    assert.equal(oneEmployee.json[0].id, loan1.id);
  });

  test('repayments reduce the balance and overpayment is refused', async () => {
    const tooMuch = await post(
      `/api/hr/employee-loans/${loan1.id}/repayments`,
      { amount: 30000.01, periodKey: PERIOD },
      hrToken
    );
    assert.equal(tooMuch.status, 400, JSON.stringify(tooMuch.json));
    const zero = await post(
      `/api/hr/employee-loans/${loan1.id}/repayments`,
      { amount: 0, periodKey: PERIOD },
      hrToken
    );
    assert.equal(zero.status, 400, JSON.stringify(zero.json));

    const repaid = await post(
      `/api/hr/employee-loans/${loan1.id}/repayments`,
      { amount: 12500, periodKey: PERIOD, notes: 'Counter repayment' },
      hrToken
    );
    assert.equal(repaid.status, 200, JSON.stringify(repaid.json));
    assert.equal(repaid.json.remainingBalance, 17500);
    assert.equal(repaid.json.status, 'ACTIVE');
    assert.equal(repaid.json.entries.length, 2);
    assert.equal(repaid.json.entries[1].entryType, 'REPAYMENT');
    assert.equal(repaid.json.entries[1].amount, 12500);

    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE branch_id = $1 AND action = 'REPAY_HR_EMPLOYEE_LOAN'`,
      [BRANCH]
    );
    assert.equal(Number(audit.rows[0].count), 1);
  });

  test('regular payroll draft uses the installment and posting recovers it once', async () => {
    const draft = await post(
      '/api/payroll-runs/draft',
      { branchId: BRANCH, periodKey: PERIOD },
      hrToken
    );
    assert.equal(draft.status, 201, JSON.stringify(draft.json));
    const line1 = draft.json.lines.find((line: any) => line.employeeId === emp1.id);
    const line2 = draft.json.lines.find((line: any) => line.employeeId === emp2.id);
    assert.ok(line1 && line2, 'both employees are in the draft');
    assert.equal(Number(line1.loan), 10000, 'active loan installment drives the deduction');
    assert.equal(Number(line2.loan), 2000);
    assert.equal(Number(draft.json.loanTotal), 12000);

    const stillOpen = await get(`/api/hr/employee-loans/${loan1.id}`, auditorToken);
    assert.equal(stillOpen.json.remainingBalance, 17500, 'a draft does not change the loan balance');

    const approved = await post(`/api/payroll-runs/${draft.json.id}/approve`, {}, financeToken);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const posted = await post(`/api/payroll-runs/${draft.json.id}/post`, {}, financeToken);
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    assert.equal(posted.json.status, 'POSTED');

    const afterPost = await get(`/api/hr/employee-loans/${loan1.id}`, auditorToken);
    assert.equal(afterPost.json.remainingBalance, 7500);
    const last1 = afterPost.json.entries[afterPost.json.entries.length - 1];
    assert.equal(last1.entryType, 'REPAYMENT');
    assert.equal(last1.amount, 10000);
    assert.equal(last1.payrollRunId, draft.json.id);
    assert.equal(last1.periodKey, PERIOD);

    const afterPost2 = await get(`/api/hr/employee-loans/${loan2.id}`, auditorToken);
    assert.equal(afterPost2.json.remainingBalance, 3000);
    const last2 = afterPost2.json.entries[afterPost2.json.entries.length - 1];
    assert.equal(last2.entryType, 'REPAYMENT');
    assert.equal(last2.amount, 2000);
    assert.equal(last2.payrollRunId, draft.json.id);

    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE branch_id = $1 AND action = 'RECOVER_HR_EMPLOYEE_LOANS'`,
      [BRANCH]
    );
    assert.equal(Number(audit.rows[0].count), 1);

    const repost = await post(`/api/payroll-runs/${draft.json.id}/post`, {}, financeToken);
    assert.equal(repost.status, 409, JSON.stringify(repost.json));
    const unchanged = await get(`/api/hr/employee-loans/${loan1.id}`, auditorToken);
    assert.equal(unchanged.json.remainingBalance, 7500, 'reposting cannot recover twice');

    const closing = await post(
      `/api/hr/employee-loans/${loan1.id}/repayments`,
      { amount: 7500, periodKey: PERIOD },
      hrToken
    );
    assert.equal(closing.status, 200, JSON.stringify(closing.json));
    assert.equal(closing.json.remainingBalance, 0);
    assert.equal(closing.json.status, 'CLOSED');
    const closedAgain = await post(
      `/api/hr/employee-loans/${loan1.id}/repayments`,
      { amount: 1, periodKey: PERIOD },
      hrToken
    );
    assert.equal(closedAgain.status, 409, JSON.stringify(closedAgain.json));
  });
});
