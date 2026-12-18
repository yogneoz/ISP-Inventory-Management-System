import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { purgeAuditLogs } from './support/purgeAuditLogs';
/**
 * Cross-module HR dual-date contract:
 * attendance/holidays/leave/payroll-inputs, shift roster, HR reports and
 * branch-transfer history all resolve BS periods through the shared window
 * resolver, keep inclusive AD boundaries, refuse unseeded BS months and return
 * matching window metadata for BS/AD twins.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';
import { ensureReferenceData } from './fixtures/referenceData';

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

const BRANCH = 'hrd-branch';
const EMP = 'hrd-emp-1';
const EMP_SEP = 'hrd-emp-sep';
const SHIFT = 'hrd-shift';
const DAY = '2026-08-15';
const ADMIN = {
  id: 'hrd-admin',
  email: 'hrd-admin@example.com',
  name: 'HRD Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;

describe('HR dual-date periods (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const token = issueAuthToken(ADMIN);
  let monthLabel = '';
  let monthStart = '';
  let monthEnd = '';

  async function request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown
  ) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* status assertions cover non-JSON bodies */
    }
    return { status: res.status, json, headers: res.headers };
  }
  const get = (path: string) => request('GET', path);
  const post = (path: string, body: unknown) => request('POST', path, body);
  const put = (path: string, body: unknown) => request('PUT', path, body);

  async function cleanup() {
    await pool!.query(
      "DELETE FROM hr_attendance WHERE employee_id LIKE 'hrd-%'"
    );
    await pool!.query(
      "DELETE FROM hr_leave_requests WHERE employee_id LIKE 'hrd-%'"
    );
    await pool!.query(
      "DELETE FROM hr_payroll_adjustments WHERE employee_id LIKE 'hrd-%'"
    );
    await pool!.query(
      "DELETE FROM employee_shift_roster WHERE employee_id LIKE 'hrd-%'"
    );
    await pool!.query(
      "DELETE FROM hr_employee_branch_transfers WHERE employee_id LIKE 'hrd-%'"
    );
    await pool!.query("DELETE FROM hr_leave_types WHERE code = 'HRD-LEAVE'");
    await pool!.query('DELETE FROM hr_shifts WHERE id = $1', [SHIFT]);
    await pool!.query("DELETE FROM employees WHERE id LIKE 'hrd-%'");
    await pool!.query('DELETE FROM hr_holidays WHERE branch_id = $1', [BRANCH]);
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE branch_id = $1", [BRANCH]);
    await pool!.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
  }

  before(async () => {
    const reference = await ensureReferenceData(pool!, DAY);
    await cleanup();
    await pool!.query(
      `INSERT INTO branches (id, code, name, location) VALUES ($1, 'HRDB', 'HR Dual Branch', 'Test')`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO employees (id, employee_code, name, branch_id, department, is_active, joining_date_ad)
       VALUES ($1, 'HRD-001', 'HR Dual Employee', $3, 'Ops', TRUE, '2020-01-01'),
              ($2, 'HRD-002', 'HR Dual Separated', $3, 'Ops', FALSE, '2020-01-01')`,
      [EMP, EMP_SEP, BRANCH]
    );
    await pool!.query(
      `UPDATE employees SET separation_date_ad = $1 WHERE id = $2`,
      [DAY, EMP_SEP]
    );
    await pool!.query(
      `INSERT INTO hr_shifts (id, code, name, start_time, end_time)
       VALUES ($1, 'HRD-DAY', 'HRD Day', '09:00', '18:00')`,
      [SHIFT]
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

    const attendance = await post('/api/hr/attendance', {
      employeeId: EMP,
      attendanceDateAD: DAY,
      status: 'PRESENT',
    });
    assert.equal(attendance.status, 201, JSON.stringify(attendance.json));

    const holiday = await post('/api/hr/holidays', {
      branchId: BRANCH,
      holidayDateAD: DAY,
      name: 'HRD Test Holiday',
    });
    assert.equal(holiday.status, 201, JSON.stringify(holiday.json));

    const leaveType = await post('/api/hr/leave-types', {
      code: 'HRD-LEAVE',
      name: 'HRD Annual Leave',
      annualQuotaDays: 12,
    });
    assert.equal(leaveType.status, 201, JSON.stringify(leaveType.json));
    const leaveRequest = await post('/api/hr/leave-requests', {
      employeeId: EMP,
      leaveTypeId: leaveType.json.id,
      startDateAD: DAY,
      endDateAD: DAY,
      reason: 'HRD boundary request',
    });
    assert.equal(leaveRequest.status, 201, JSON.stringify(leaveRequest.json));

    const roster = await post('/api/hr/shift-roster', {
      branchId: BRANCH,
      employeeId: EMP,
      shiftId: SHIFT,
      shiftDateAD: DAY,
    });
    assert.equal(roster.status, 201, JSON.stringify(roster.json));

    const transfer = await pool!.query(
      `INSERT INTO hr_employee_branch_transfers (
         id, employee_id, from_branch_id, from_branch_name,
         to_branch_id, to_branch_name, transferred_by,
         effective_date_ad, effective_date_bs, reason, status, is_demo
       ) VALUES ($1, $2, $3, 'HR Dual Branch', 'WH001', 'Warehouse',
                 'hrd-admin@example.com', $4, $5, 'HRD transfer window', 'APPROVED', FALSE)`,
      ['hrd-transfer-1', EMP, BRANCH, DAY, reference.bsDate]
    );
    assert.equal(transfer.rowCount, 1);

    await pool!.query('SELECT rebuild_bs_months()');
    const { invalidateBsMonthDimension } = await import('../server/src/models/bsPeriod.repo');
    invalidateBsMonthDimension();
    const month = await pool!.query(
      `SELECT bs_year, bs_month, ad_date::text AS "adStart", ad_end_date::text AS "adEnd"
         FROM bs_months
        WHERE ad_date <= $1::date AND ad_end_date >= $1::date
        ORDER BY ad_date
        LIMIT 1`,
      [DAY]
    );
    assert.equal(Number(month.rowCount), 1, 'the seeded calendar must cover the fixture day');
    monthLabel = `${month.rows[0].bs_year}-${String(month.rows[0].bs_month).padStart(2, '0')}`;
    monthStart = month.rows[0].adStart;
    monthEnd = month.rows[0].adEnd;
  });

  after(async () => {
    if (close) await close();
    setPermissionMatrix({});
    if (pool && dbReachable) {
      await cleanup().catch(() => undefined);
      await pool.end();
    }
  });

  function windowHeader(response: any) {
    const raw = response.headers.get('x-reporting-window');
    return raw ? JSON.parse(decodeURIComponent(raw)) : null;
  }

  test('attendance, holidays, leave requests and payroll inputs resolve BS months like AD twins', async () => {
    const cases: Array<{ path: string; exactChecks: (row: any) => boolean }> = [
      { path: '/api/hr/attendance', exactChecks: (row: any) => row.attendanceDateAD === DAY },
      { path: '/api/hr/holidays', exactChecks: (row: any) => row.holidayDateAD === DAY },
      { path: '/api/hr/leave-requests', exactChecks: (row: any) => row.startDateAD === DAY },
      { path: '/api/hr/payroll-inputs', exactChecks: (row: any) => Number(row.presentDays) === 1 },
    ];
    for (const entry of cases) {
      const bs = await get(
        `${entry.path}?branchId=${BRANCH}&calendar=BS&bsMonth=${monthLabel}`
      );
      const ad = await get(
        `${entry.path}?branchId=${BRANCH}&from=${monthStart}&to=${monthEnd}`
      );
      assert.equal(bs.status, 200, `${entry.path} BS: ${JSON.stringify(bs.json)}`);
      assert.equal(ad.status, 200, `${entry.path} AD: ${JSON.stringify(ad.json)}`);
      assert.deepEqual(bs.json, ad.json, `${entry.path}: BS month must equal its AD twin`);
      const bsWindow = windowHeader(bs);
      const adWindow = windowHeader(ad);
      assert.equal(bsWindow.calendar, 'BS');
      assert.equal(adWindow.calendar, 'AD');
      assert.equal(bsWindow.fromAd, monthStart);
      assert.equal(bsWindow.toAd, monthEnd);
      assert.equal(bsWindow.bsMonth, Number(monthLabel.split('-')[1]));

      const exact = await get(
        `${entry.path}?branchId=${BRANCH}&from=${DAY}&to=${DAY}`
      );
      assert.equal(exact.status, 200, `${entry.path} exact: ${JSON.stringify(exact.json)}`);
      assert.ok(exact.json.some(entry.exactChecks), `${entry.path} includes the boundary day`);
      const before = await get(
        `${entry.path}?branchId=${BRANCH}&from=2026-08-01&to=2026-08-14`
      );
      assert.equal(before.status, 200, `${entry.path} before: ${JSON.stringify(before.json)}`);
      assert.ok(!before.json.some(entry.exactChecks), `${entry.path} excludes earlier days`);
      const after = await get(
        `${entry.path}?branchId=${BRANCH}&from=2026-08-16&to=2026-08-31`
      );
      assert.equal(after.status, 200, `${entry.path} after: ${JSON.stringify(after.json)}`);
      assert.ok(!after.json.some(entry.exactChecks), `${entry.path} excludes later days`);

      const unseeded = await get(
        `${entry.path}?branchId=${BRANCH}&calendar=BS&bsMonth=2050-01`
      );
      assert.equal(unseeded.status, 400, `${entry.path} unseeded: ${JSON.stringify(unseeded.json)}`);
      assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');
    }
  });

  test('shift roster and branch-transfer history resolve BS months and carry window metadata', async () => {
    const rosterBs = await get(
      `/api/hr/shift-roster?branchId=${BRANCH}&calendar=BS&bsMonth=${monthLabel}`
    );
    const rosterAd = await get(
      `/api/hr/shift-roster?branchId=${BRANCH}&from=${monthStart}&to=${monthEnd}`
    );
    assert.equal(rosterBs.status, 200, JSON.stringify(rosterBs.json));
    assert.equal(rosterAd.status, 200, JSON.stringify(rosterAd.json));
    const { window: rosterBsWindow, ...rosterBsFigures } = rosterBs.json;
    const { window: rosterAdWindow, ...rosterAdFigures } = rosterAd.json;
    assert.deepEqual(rosterBsFigures, rosterAdFigures);
    assert.equal(rosterBsWindow.calendar, 'BS');
    assert.equal(rosterAdWindow.calendar, 'AD');
    assert.equal(rosterBsWindow.fromAd, monthStart);
    assert.equal(rosterBsWindow.toAd, monthEnd);
    const rosterExact = await get(
      `/api/hr/shift-roster?branchId=${BRANCH}&from=${DAY}&to=${DAY}`
    );
    assert.equal(rosterExact.json.roster.length, 1);
    const rosterBefore = await get(
      `/api/hr/shift-roster?branchId=${BRANCH}&from=2026-08-01&to=2026-08-14`
    );
    assert.equal(rosterBefore.json.roster.length, 0);
    const rosterUnseeded = await get(
      `/api/hr/shift-roster?branchId=${BRANCH}&calendar=BS&bsMonth=2050-01`
    );
    assert.equal(rosterUnseeded.status, 400, JSON.stringify(rosterUnseeded.json));
    assert.equal(rosterUnseeded.json.code, 'BS_PERIOD_NOT_SEEDED');

    const transferBs = await get(
      `/api/hr/branch-transfers?branchId=${BRANCH}&calendar=BS&bsMonth=${monthLabel}`
    );
    const transferAd = await get(
      `/api/hr/branch-transfers?branchId=${BRANCH}&from=${monthStart}&to=${monthEnd}`
    );
    assert.equal(transferBs.status, 200, JSON.stringify(transferBs.json));
    assert.equal(transferAd.status, 200, JSON.stringify(transferAd.json));
    assert.deepEqual(transferBs.json.rows, transferAd.json.rows);
    assert.equal(transferBs.json.rows.length, 1);
    assert.equal(transferBs.json.window.calendar, 'BS');
    assert.equal(transferAd.json.window.calendar, 'AD');
    assert.equal(transferBs.json.window.fromAd, monthStart);
    assert.equal(transferBs.json.window.toAd, monthEnd);
    const transferExact = await get(
      `/api/hr/branch-transfers?branchId=${BRANCH}&from=${DAY}&to=${DAY}`
    );
    assert.equal(transferExact.json.rows.length, 1);
    const transferBefore = await get(
      `/api/hr/branch-transfers?branchId=${BRANCH}&from=2026-08-01&to=2026-08-14`
    );
    assert.equal(transferBefore.json.rows.length, 0);
    const transferLegacy = await get(
      `/api/hr/branch-transfers?branchId=${BRANCH}&dateFrom=${DAY}&dateTo=${DAY}`
    );
    assert.equal(transferLegacy.status, 200, JSON.stringify(transferLegacy.json));
    assert.equal(transferLegacy.json.rows.length, 1);
    assert.equal(transferLegacy.json.window.fromAd, DAY);
    const transferUnseeded = await get(
      `/api/hr/branch-transfers?branchId=${BRANCH}&calendar=BS&bsMonth=2050-01`
    );
    assert.equal(transferUnseeded.status, 400, JSON.stringify(transferUnseeded.json));
    assert.equal(transferUnseeded.json.code, 'BS_PERIOD_NOT_SEEDED');
  });

  test('HR reports resolve BS months, inclusive separation dates and window metadata', async () => {
    for (const path of ['/api/hr/reports/workforce', '/api/hr/reports/payroll']) {
      // Scope every report read to this file's own branch. An unscoped global
      // admin read would include fixtures created or moved by other test files
      // running in parallel in the same shard.
      const bs = await get(
        `${path}?branchId=${BRANCH}&calendar=BS&bsMonth=${monthLabel}`
      );
      const ad = await get(
        `${path}?branchId=${BRANCH}&from=${monthStart}&to=${monthEnd}`
      );
      assert.equal(bs.status, 200, `${path} BS: ${JSON.stringify(bs.json)}`);
      assert.equal(ad.status, 200, `${path} AD: ${JSON.stringify(ad.json)}`);
      assert.equal(bs.json.scope.branchId, BRANCH, `${path} BS scope must stay on this fixture`);
      assert.equal(ad.json.scope.branchId, BRANCH, `${path} AD scope must stay on this fixture`);
      const { window: bsWindow, ...bsFigures } = bs.json;
      const { window: adWindow, ...adFigures } = ad.json;
      assert.deepEqual(bsFigures, adFigures, `${path}: BS month must equal its AD twin`);
      assert.equal(bsWindow.calendar, 'BS');
      assert.equal(adWindow.calendar, 'AD');
      assert.equal(bsWindow.fromAd, monthStart);
      assert.equal(bsWindow.toAd, monthEnd);
      assert.equal(bsWindow.bsMonth, Number(monthLabel.split('-')[1]));

      if (path.endsWith('/workforce')) {
        assert.deepEqual(
          bs.json.headcount.byBranch,
          [{ branchId: BRANCH, branchName: 'HR Dual Branch', count: 1 }],
          'the report must return only this fixture branch, in branch order'
        );
        assert.deepEqual(
          bs.json.attrition.byBranch,
          [
            {
              branchId: BRANCH,
              branchName: 'HR Dual Branch',
              separations: 1,
              headcountAtStart: 2,
              unknownJoiningCount: 0,
              ratePercent: 50,
            },
          ],
          'the report must return only this fixture branch attrition, in branch order'
        );
        const exact = await get(`${path}?branchId=${BRANCH}&from=${DAY}&to=${DAY}`);
        assert.equal(exact.json.attrition.separations, 1, 'separation date is inclusive');
        const before = await get(
          `${path}?branchId=${BRANCH}&from=2026-08-01&to=2026-08-14`
        );
        assert.equal(before.json.attrition.separations, 0);
      }
      const unseeded = await get(
        `${path}?branchId=${BRANCH}&calendar=BS&bsMonth=2050-01`
      );
      assert.equal(unseeded.status, 400, `${path} unseeded: ${JSON.stringify(unseeded.json)}`);
      assert.equal(unseeded.json.code, 'BS_PERIOD_NOT_SEEDED');
    }

    const defaultReport = await get('/api/hr/reports/workforce');
    assert.equal(defaultReport.status, 200, JSON.stringify(defaultReport.json));
    assert.equal(defaultReport.json.window.calendar, 'AD');
    assert.match(defaultReport.json.period.fromAD, /^\d{4}-\d{2}-\d{2}$/);
  });
});
