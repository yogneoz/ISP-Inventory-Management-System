/**
 * P2-2 payroll rules engine — real HTTP + PostgreSQL.
 *
 * Covers branch payroll policy (proration basis, overtime multiplier/cap),
 * scheduled bonus/arrears items (apply on draft, reset on discard, cancel),
 * off-cycle runs that coexist with a regular run for the same month, and
 * partial payments that clear salary payable in installments.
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

const BRANCH = 'payrule-branch';
const OTHER_BRANCH = 'payrule-other-branch';
const FY = 'fy-payrule';
const FY_CODE = '2084-PAYRULE';
const PERIOD = '2027-08';
const RUN_DATE = '2027-08-31';
const NEXT_PERIOD = '2027-09';
const NEXT_RUN_DATE = '2027-09-30';
const NO_SCHEDULE_PERIOD = '2027-10';

const ADMIN = {
  id: 'payrule-admin',
  email: 'payrule-admin@example.com',
  name: 'Payrule Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;
const HR_MANAGER = {
  id: 'payrule-hr-manager',
  email: 'payrule-hr-manager@example.com',
  name: 'Payrule HR Manager',
  role: 'HR_MANAGER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const HR_OFFICER = {
  id: 'payrule-hr-officer',
  email: 'payrule-hr-officer@example.com',
  name: 'Payrule HR Officer',
  role: 'HR_OFFICER',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const AUDITOR = {
  id: 'payrule-auditor',
  email: 'payrule-auditor@example.com',
  name: 'Payrule Auditor',
  role: 'AUDITOR',
  branchId: BRANCH,
  allowedBranchIds: [BRANCH],
  canSwitchUser: false,
} as any;
const FINANCE = {
  id: 'payrule-finance',
  email: 'payrule-finance@example.com',
  name: 'Payrule Finance',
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

describe('payroll rules engine (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const adminToken = issueAuthToken(ADMIN);
  const hrToken = issueAuthToken(HR_MANAGER);
  const officerToken = issueAuthToken(HR_OFFICER);
  const auditorToken = issueAuthToken(AUDITOR);
  const financeToken = issueAuthToken(FINANCE);

  let emp1: any = null;
  let emp2: any = null;
  let regularRun: any = null;
  let offCycleRun: any = null;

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
  const put = (path: string, body: unknown, auth = adminToken) => request('PUT', path, body, auth);
  const del = (path: string, auth = adminToken) => request('DELETE', path, undefined, auth);

  async function journalTotals(journalId: string) {
    const { rows } = await pool!.query(
      `SELECT COALESCE(SUM(debit), 0)::numeric AS debit,
              COALESCE(SUM(credit), 0)::numeric AS credit,
              COUNT(*)::int AS lines
         FROM gl_journal_lines
        WHERE journal_id = $1`,
      [journalId]
    );
    return {
      debit: Number(rows[0].debit),
      credit: Number(rows[0].credit),
      lines: Number(rows[0].lines),
    };
  }

  async function cleanup() {
    await replayOnContention('Payroll rules fixture cleanup', cleanupOnce);
  }

  async function cleanupOnce() {
    await pool!.query(
      `DELETE FROM gl_journals WHERE branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(
      `DELETE FROM hr_payroll_schedule_items WHERE branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(
      `DELETE FROM payroll_runs WHERE branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(`DELETE FROM gl_periods WHERE fiscal_year_id = $1`, [FY]);
    await pool!.query(
      `DELETE FROM hr_attendance WHERE branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(
      `DELETE FROM hr_holidays WHERE branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(
      `DELETE FROM hr_employee_salary WHERE branch_id = ANY($1::varchar[])`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(
      `DELETE FROM hr_payroll_adjustments
        WHERE employee_id IN (SELECT id FROM employees WHERE employee_code LIKE 'PRU-%')`
    );
    await pool!.query(`DELETE FROM hr_payroll_policies WHERE branch_id = ANY($1::varchar[])`, [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query(`DELETE FROM employees WHERE employee_code LIKE 'PRU-%'`);
    await pool!.query(`DELETE FROM hr_statutory_configs WHERE fiscal_year_id = $1`, [FY]);
    await purgeAuditLogs(
      pool!,
      `DELETE FROM audit_logs
        WHERE branch_id = ANY($1::varchar[])
           OR user_email LIKE 'payrule-%@example.com'`,
      [[BRANCH, OTHER_BRANCH]]
    );
    await pool!.query(`DELETE FROM branches WHERE id = ANY($1::varchar[])`, [
      [BRANCH, OTHER_BRANCH],
    ]);
    await pool!.query(`DELETE FROM fiscal_years WHERE id = $1`, [FY]);
  }

  before(async () => {
    await ensureReferenceData(pool!, RUN_DATE);
    const bs = await ensureBsDayRecords(pool!, [
      '2027-08-01',
      RUN_DATE,
      '2027-09-01',
      NEXT_RUN_DATE,
      '2027-10-01',
      '2027-10-31',
    ]);
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'PRUB', 'Payrule Branch', 'Test'),
              ($2, 'PRUO', 'Payrule Other Branch', 'Test')`,
      [BRANCH, OTHER_BRANCH]
    );
    await pool!.query(
      `INSERT INTO fiscal_years
         (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current, is_closed)
       VALUES ($1, $2, '2027-08-01', '2027-10-31', $3, $4, FALSE, FALSE)`,
      [FY, FY_CODE, bs.get('2027-08-01')!, bs.get('2027-10-31')!]
    );
    await pool!.query(
      `INSERT INTO hr_holidays (id, branch_id, holiday_date_ad, name, is_paid)
       VALUES ('payrule-holiday-1', $1, '2027-08-10', 'Payrule Holiday', TRUE)`,
      [BRANCH]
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
      notes: 'Payrule test configuration',
      slabs: SLABS,
    });
    assert.equal(config.status, 201, JSON.stringify(config.json));

    const emp1Res = await post('/api/employees', {
      employeeCode: 'PRU-01',
      name: 'Payrule One',
      branchId: BRANCH,
      department: 'Finance',
      designation: 'Analyst',
      joiningDateAD: '2027-08-01',
      monthlySalary: 60000,
      bankName: 'Payrule Bank',
      bankAccount: 'ACC-PRU-01',
    });
    const emp2Res = await post('/api/employees', {
      employeeCode: 'PRU-02',
      name: 'Payrule Two',
      branchId: BRANCH,
      department: 'Finance',
      designation: 'Analyst',
      joiningDateAD: '2027-08-01',
      monthlySalary: 40000,
      ssfEligible: true,
      bankName: 'Payrule Bank',
      bankAccount: 'ACC-PRU-02',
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

    const absent = await post('/api/hr/attendance', {
      employeeId: emp1.id,
      attendanceDateAD: '2027-08-03',
      status: 'ABSENT',
    });
    const overtime1 = await post('/api/hr/attendance', {
      employeeId: emp1.id,
      attendanceDateAD: '2027-08-04',
      status: 'PRESENT',
      overtimeHours: 10,
    });
    const overtime2 = await post('/api/hr/attendance', {
      employeeId: emp2.id,
      attendanceDateAD: '2027-08-05',
      status: 'PRESENT',
      overtimeHours: 4,
    });
    assert.equal(absent.status, 201, JSON.stringify(absent.json));
    assert.equal(overtime1.status, 201, JSON.stringify(overtime1.json));
    assert.equal(overtime2.status, 201, JSON.stringify(overtime2.json));
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  test('policy defaults, validation, permissions and branch scope', async () => {
    const initial = await get(`/api/hr/payroll-policy?branchId=${BRANCH}`, auditorToken);
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    assert.equal(initial.json.prorationBasis, 'CALENDAR_DAYS');
    assert.equal(initial.json.overtimeEnabled, true);
    assert.equal(Number(initial.json.overtimeMultiplier), 1);
    assert.equal(initial.json.overtimeCapHours, null);

    const officerWrite = await put(
      '/api/hr/payroll-policy',
      { branchId: BRANCH, prorationBasis: 'FIXED_30' },
      officerToken
    );
    assert.equal(officerWrite.status, 403, JSON.stringify(officerWrite.json));

    for (const body of [
      { branchId: BRANCH, prorationBasis: 'WEEKLY' },
      { branchId: BRANCH, overtimeMultiplier: 11 },
      { branchId: BRANCH, overtimeMultiplier: -1 },
      { branchId: BRANCH, overtimeCapHours: 745 },
      { branchId: BRANCH, overtimeEnabled: 'yes' },
    ]) {
      const refused = await put('/api/hr/payroll-policy', body, hrToken);
      assert.equal(refused.status, 400, JSON.stringify(body) + ' -> ' + JSON.stringify(refused.json));
    }

    const saved = await put(
      '/api/hr/payroll-policy',
      {
        branchId: BRANCH,
        prorationBasis: 'WORKING_DAYS',
        overtimeEnabled: true,
        overtimeMultiplier: 2,
        overtimeCapHours: 6,
      },
      hrToken
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.prorationBasis, 'WORKING_DAYS');
    assert.equal(Number(saved.json.overtimeMultiplier), 2);
    assert.equal(Number(saved.json.overtimeCapHours), 6);
    assert.equal(saved.json.updatedBy, HR_MANAGER.email);

    const reread = await get(`/api/hr/payroll-policy?branchId=${BRANCH}`, auditorToken);
    assert.equal(reread.json.prorationBasis, 'WORKING_DAYS');

    const otherRead = await get(
      `/api/hr/payroll-policy?branchId=${BRANCH}`,
      issueAuthToken({
        ...HR_MANAGER,
        id: 'payrule-other',
        email: 'payrule-other@example.com',
        branchId: OTHER_BRANCH,
        allowedBranchIds: [OTHER_BRANCH],
      })
    );
    assert.equal(otherRead.status, 403, JSON.stringify(otherRead.json));

    const partial = await put(
      '/api/hr/payroll-policy',
      { branchId: BRANCH, overtimeCapHours: null },
      hrToken
    );
    assert.equal(partial.status, 200, JSON.stringify(partial.json));
    assert.equal(partial.json.prorationBasis, 'WORKING_DAYS', 'omitted fields keep their value');
    assert.equal(partial.json.overtimeCapHours, null);
    const restore = await put(
      '/api/hr/payroll-policy',
      { branchId: BRANCH, overtimeCapHours: 6 },
      hrToken
    );
    assert.equal(restore.status, 200, JSON.stringify(restore.json));
  });

  test('scheduled bonus and arrears join the regular draft and reset on discard', async () => {
    const invalid = [
      { employeeId: emp1.id, kind: 'GIFT', amount: 100, targetPeriodKey: PERIOD },
      { employeeId: emp1.id, kind: 'BONUS', amount: 0, targetPeriodKey: PERIOD },
      { employeeId: emp1.id, kind: 'BONUS', amount: 100, targetPeriodKey: '2027-13' },
    ];
    for (const body of invalid) {
      const refused = await post('/api/hr/payroll-schedules', body, hrToken);
      assert.equal(refused.status, 400, JSON.stringify(refused.json));
    }
    const officer = await post(
      '/api/hr/payroll-schedules',
      { employeeId: emp1.id, kind: 'BONUS', amount: 100, targetPeriodKey: PERIOD },
      officerToken
    );
    assert.equal(officer.status, 403, JSON.stringify(officer.json));

    const bonus = await post(
      '/api/hr/payroll-schedules',
      {
        employeeId: emp1.id,
        kind: 'BONUS',
        amount: 3000,
        targetPeriodKey: PERIOD,
        notes: 'Festival bonus',
      },
      hrToken
    );
    assert.equal(bonus.status, 201, JSON.stringify(bonus.json));
    assert.equal(bonus.json.status, 'PENDING');
    assert.equal(bonus.json.employeeCode, 'PRU-01');
    assert.equal(Number(bonus.json.amount), 3000);

    const arrears = await post(
      '/api/hr/payroll-schedules',
      {
        employeeId: emp1.id,
        kind: 'ARREARS',
        amount: 1000,
        targetPeriodKey: PERIOD,
      },
      hrToken
    );
    assert.equal(arrears.status, 201, JSON.stringify(arrears.json));

    const created = await post(
      '/api/payroll-runs/draft',
      { branchId: BRANCH, periodKey: PERIOD },
      hrToken
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    regularRun = created.json;
    assert.equal(regularRun.runType, 'REGULAR');
    assert.equal(regularRun.prorationBasis, 'WORKING_DAYS');
    assert.equal(Number(regularRun.overtimeMultiplier), 2);
    assert.equal(Number(regularRun.overtimeCapHours), 6);

    const line1 = regularRun.lines.find((line: any) => line.employeeCode === 'PRU-01');
    const line2 = regularRun.lines.find((line: any) => line.employeeCode === 'PRU-02');
    assert.equal(Number(line1.incentive), 3000, 'scheduled bonus is included');
    assert.equal(Number(line1.arrears), 1000, 'scheduled arrears is included');
    // Working days in Aug 2027: 22 weekdays minus the 10 Aug holiday = 21.
    // One absent day: 60,000 × 1 / 21 = 2,857.14.
    assert.equal(Number(line1.lopDays), 1);
    assert.equal(Number(line1.lopDeduction), 2857.14);
    assert.equal(Number(line1.overtimeHours), 6, 'overtime capped at the policy hours');
    assert.equal(Number(line1.overtimeAmount), 1200, '6h × 100 × multiplier 2');
    assert.equal(Number(line2.overtimeHours), 4);
    assert.equal(Number(line2.overtimeAmount), 400, '4h × 50 × multiplier 2');

    const listed = await get(`/api/hr/payroll-schedules?branchId=${BRANCH}&periodKey=${PERIOD}`, auditorToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.equal(listed.json.length, 2);
    for (const item of listed.json) {
      assert.equal(item.status, 'APPLIED');
      assert.equal(item.appliedRunId, regularRun.id);
    }

    // A schedule for next month is consumed by that draft and restored when the
    // unapproved draft is discarded.
    const nextSchedule = await post(
      '/api/hr/payroll-schedules',
      { employeeId: emp1.id, kind: 'BONUS', amount: 700, targetPeriodKey: NEXT_PERIOD },
      hrToken
    );
    assert.equal(nextSchedule.status, 201, JSON.stringify(nextSchedule.json));
    const nextDraft = await post(
      '/api/payroll-runs/draft',
      { branchId: BRANCH, periodKey: NEXT_PERIOD },
      hrToken
    );
    assert.equal(nextDraft.status, 201, JSON.stringify(nextDraft.json));
    const appliedNext = await get(
      `/api/hr/payroll-schedules?branchId=${BRANCH}&periodKey=${NEXT_PERIOD}`,
      auditorToken
    );
    assert.equal(appliedNext.json[0].status, 'APPLIED');
    assert.equal(appliedNext.json[0].appliedRunId, nextDraft.json.id);

    const discarded = await del(`/api/payroll-runs/${nextDraft.json.id}`, hrToken);
    assert.equal(discarded.status, 204);
    const restored = await get(
      `/api/hr/payroll-schedules?branchId=${BRANCH}&periodKey=${NEXT_PERIOD}`,
      auditorToken
    );
    assert.equal(restored.json[0].status, 'PENDING');
    assert.equal(restored.json[0].appliedRunId, null);

    const cancelled = await del(`/api/hr/payroll-schedules/${nextSchedule.json.id}`, hrToken);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal(cancelled.json.status, 'CANCELLED');
    const cancelAgain = await del(`/api/hr/payroll-schedules/${nextSchedule.json.id}`, hrToken);
    assert.equal(cancelAgain.status, 409, JSON.stringify(cancelAgain.json));
    const otherBranchDelete = await del(
      `/api/hr/payroll-schedules/${bonus.json.id}`,
      issueAuthToken({
        ...HR_MANAGER,
        id: 'payrule-other',
        email: 'payrule-other@example.com',
        branchId: OTHER_BRANCH,
        allowedBranchIds: [OTHER_BRANCH],
      })
    );
    assert.equal(otherBranchDelete.status, 403, JSON.stringify(otherBranchDelete.json));

    const audits = await pool!.query(
      `SELECT action, COUNT(*)::int AS count
         FROM audit_logs
        WHERE branch_id = $1
          AND action IN ('SAVE_HR_PAYROLL_POLICY', 'CREATE_HR_PAYROLL_SCHEDULE', 'CANCEL_HR_PAYROLL_SCHEDULE')
        GROUP BY action`,
      [BRANCH]
    );
    const byAction = new Map(audits.rows.map((row: any) => [row.action, Number(row.count)]));
    assert.ok((byAction.get('SAVE_HR_PAYROLL_POLICY') || 0) >= 3);
    assert.equal(byAction.get('CREATE_HR_PAYROLL_SCHEDULE'), 3);
    assert.equal(byAction.get('CANCEL_HR_PAYROLL_SCHEDULE'), 1);
  });

  test('off-cycle run pays only pending schedules and coexists with the regular run', async () => {
    const noPending = await post(
      '/api/payroll-runs/draft',
      { branchId: BRANCH, periodKey: NO_SCHEDULE_PERIOD, runType: 'OFF_CYCLE' },
      hrToken
    );
    assert.equal(noPending.status, 422, JSON.stringify(noPending.json));
    assert.match(noPending.json.message, /No pending bonus or arrears schedules/i);

    const bonus = await post(
      '/api/hr/payroll-schedules',
      {
        employeeId: emp2.id,
        kind: 'BONUS',
        amount: 4000,
        targetPeriodKey: PERIOD,
        notes: 'Off-cycle bonus',
      },
      hrToken
    );
    assert.equal(bonus.status, 201, JSON.stringify(bonus.json));

    const conflict = await post(
      '/api/payroll-runs/draft',
      { branchId: BRANCH, periodKey: PERIOD },
      hrToken
    );
    assert.equal(conflict.status, 409, 'regular run for the month still blocks a second regular draft');

    const offCycle = await post(
      '/api/payroll-runs/draft',
      { branchId: BRANCH, periodKey: PERIOD, runType: 'OFF_CYCLE' },
      hrToken
    );
    assert.equal(offCycle.status, 201, JSON.stringify(offCycle.json));
    offCycleRun = offCycle.json;
    assert.equal(offCycleRun.runType, 'OFF_CYCLE');
    assert.equal(offCycleRun.status, 'DRAFT');
    assert.match(offCycleRun.runNo, /^DRAFT-OC-/);
    assert.equal(offCycleRun.lines.length, 1, 'only the employee with a pending schedule');
    const line = offCycleRun.lines[0];
    assert.equal(line.employeeCode, 'PRU-02');
    assert.equal(Number(line.incentive), 4000);
    assert.equal(Number(line.arrears), 0);
    assert.equal(Number(line.gross), 4000);
    assert.equal(Number(line.basicAmount), 0);
    assert.equal(Number(line.ssf), 0);
    assert.equal(Number(line.tds), 0, 'SSF-eligible employee pays no separate TDS');
    assert.equal(Number(line.net), 4000);

    const items = await get(
      `/api/hr/payroll-schedules?branchId=${BRANCH}&periodKey=${PERIOD}`,
      auditorToken
    );
    const applied = items.json.find((item: any) => item.id === bonus.json.id);
    assert.equal(applied.status, 'APPLIED');
    assert.equal(applied.appliedRunId, offCycleRun.id);

    const approved = await post(`/api/payroll-runs/${offCycleRun.id}/approve`, {}, financeToken);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const posted = await post(`/api/payroll-runs/${offCycleRun.id}/post`, {}, financeToken);
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    assert.equal(posted.json.status, 'POSTED');
    const totals = await journalTotals(posted.json.journal.id);
    assert.equal(totals.debit, 4000);
    assert.equal(totals.credit, 4000);

    const runs = await get(`/api/payroll-runs?branchId=${BRANCH}&periodKey=${PERIOD}`, auditorToken);
    assert.equal(runs.status, 200, JSON.stringify(runs.json));
    assert.equal(runs.json.length, 2);
    assert.deepEqual(
      runs.json.map((run: any) => run.runType).sort(),
      ['OFF_CYCLE', 'REGULAR']
    );
  });

  test('partial payments clear salary payable in installments', async () => {
    const approved = await post(`/api/payroll-runs/${regularRun.id}/approve`, {}, financeToken);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const posted = await post(`/api/payroll-runs/${regularRun.id}/post`, {}, financeToken);
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    assert.equal(posted.json.status, 'POSTED');
    const netTotal = Number(posted.json.netTotal);
    assert.ok(netTotal > 50000, `expected net ${netTotal} to allow a partial payment`);

    const invalidAmounts = [
      { paymentMethod: 'BANK', amount: 0 },
      { paymentMethod: 'BANK', amount: -100 },
      { paymentMethod: 'BANK', amount: netTotal + 100 },
    ];
    for (const body of invalidAmounts) {
      const refused = await post(`/api/payroll-runs/${regularRun.id}/pay`, body, financeToken);
      assert.equal(refused.status, 400, JSON.stringify(refused.json));
    }
    const hrPay = await post(
      `/api/payroll-runs/${regularRun.id}/pay`,
      { paymentMethod: 'BANK', amount: 50000 },
      hrToken
    );
    assert.equal(hrPay.status, 403, JSON.stringify(hrPay.json));

    const first = await post(
      `/api/payroll-runs/${regularRun.id}/pay`,
      { paymentMethod: 'BANK', amount: 50000 },
      financeToken
    );
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.status, 'POSTED', 'a partial payment leaves the run POSTED');
    assert.equal(Number(first.json.paidAmountTotal), 50000);
    assert.equal(first.json.paidJournalId, null);
    const firstJournal = await journalTotals(first.json.journal.id);
    assert.equal(firstJournal.debit, 50000);
    assert.equal(firstJournal.credit, 50000);
    const firstPaidLines = first.json.lines.reduce(
      (sum: number, line: any) => sum + Number(line.paidAmount || 0),
      0
    );
    assert.equal(firstPaidLines, 50000, 'line paid amounts track the installment');

    const remaining = Math.round((netTotal - 50000) * 100) / 100;
    const tooMuch = await post(
      `/api/payroll-runs/${regularRun.id}/pay`,
      { paymentMethod: 'BANK', amount: remaining + 1 },
      financeToken
    );
    assert.equal(tooMuch.status, 400, JSON.stringify(tooMuch.json));

    const final = await post(
      `/api/payroll-runs/${regularRun.id}/pay`,
      { paymentMethod: 'BANK' },
      financeToken
    );
    assert.equal(final.status, 200, JSON.stringify(final.json));
    assert.equal(final.json.status, 'PAID');
    assert.equal(Number(final.json.paidAmountTotal), netTotal);
    assert.ok(final.json.paidJournalId);
    const finalJournal = await journalTotals(final.json.journal.id);
    assert.equal(finalJournal.debit, remaining);
    assert.equal(finalJournal.credit, remaining);
    const fullyPaidLines = final.json.lines.reduce(
      (sum: number, line: any) => sum + Number(line.paidAmount || 0),
      0
    );
    assert.equal(fullyPaidLines, netTotal);

    const payAgain = await post(
      `/api/payroll-runs/${regularRun.id}/pay`,
      { paymentMethod: 'BANK' },
      financeToken
    );
    assert.equal(payAgain.status, 409, JSON.stringify(payAgain.json));

    const payments = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM gl_journals
        WHERE source_type = 'PAYROLL_PAYMENT' AND source_id = $1`,
      [regularRun.id]
    );
    assert.equal(Number(payments.rows[0].count), 2, 'two installment journals are kept');
    const audit = await pool!.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
        WHERE branch_id = $1 AND action = 'PAY_PAYROLL_RUN'`,
      [BRANCH]
    );
    assert.equal(Number(audit.rows[0].count), 2, 'both installments are audited');
  });

  test('statutory exports produce SSF, TDS challan and TDS certificate CSVs', async () => {
    const fetchCsv = async (path: string, auth = hrToken) => {
      const res = await fetch('http://127.0.0.1:' + port + path, {
        headers: { authorization: 'Bearer ' + auth },
      });
      return { status: res.status, text: await res.text(), type: res.headers.get('content-type') || '' };
    };

    const ssf = await fetchCsv(`/api/payroll-runs/${regularRun.id}/ssf-export`);
    assert.equal(ssf.status, 200, ssf.text);
    assert.match(ssf.type, /text\/csv/);
    assert.match(ssf.text, /Employee Code,Employee Name,SSF Number/);
    assert.match(ssf.text, /PRU-02/);
    assert.doesNotMatch(ssf.text, /PRU-01/, 'non-SSF employees are excluded');

    const challan = await fetchCsv(`/api/payroll-runs/${regularRun.id}/tds-challan`);
    assert.equal(challan.status, 200, challan.text);
    assert.match(challan.text, /Run No,Period,Branch,Employees with TDS/);
    assert.match(challan.text, /2027-08/);

    const certificates = await fetchCsv(`/api/payroll-runs/${regularRun.id}/tds-certificate`);
    assert.equal(certificates.status, 200, certificates.text);
    assert.match(certificates.text, /Certificate No,Employee Code,Employee Name,PAN/);
    const detail = await get(`/api/payroll-runs/${regularRun.id}`, hrToken);
    const taxed = (detail.json.lines || []).filter((line: any) => Number(line.tds) > 0);
    for (const line of taxed) {
      assert.match(certificates.text, new RegExp(line.employeeCode));
    }

    const auditor = await fetchCsv(`/api/payroll-runs/${regularRun.id}/ssf-export`, auditorToken);
    assert.equal(auditor.status, 403, auditor.text);
  });
});
