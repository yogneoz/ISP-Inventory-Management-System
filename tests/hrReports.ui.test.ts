/**
 * People & HR → HR Reports UI.
 *
 * The real-App route proves the lazy screen reads both the workforce and
 * payroll/statutory aggregates, renders every report family and refetches both
 * when the period changes or Refresh is pressed. Direct mounts cover the empty
 * states and the no-permission refusal without a read. Static checks keep the
 * route/nav/preload wiring and the payroll sections pinned.
 */
import { test } from 'node:test';
import { readScreenRoutes } from './harness/screenRouteSource';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { HrReports } from '../client/src/features/hr/HrReports';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import type { BsMonthRow } from '../shared/bsReporting';
import type {
  HrAlertsResponse,
  HrEmployeeRetentionResponse,
  HrJobsResponse,
  HrPayrollReport,
  HrSensitiveAccessLogResponse,
  HrWorkforceReport,
} from '../client/src/services/api/hr';
import { applyEffectivePermissions } from '../client/src/utils/permissions';
import { clearRecentBootstrapCache } from '../client/src/utils/sessionCache';
import { inAct, mountTree } from './harness/mount';
import {
  bootstrapFixture,
  installApiStubs,
  installEventSource,
  mountAppRouteTree,
  seedSession,
  settleUntil,
  smokeUser,
  withoutCompanyOverviewPrewarm,
} from './harness/appRouteTreeProbe';

const report: HrWorkforceReport = {
  period: { fromAD: '2026-01-01', toAD: '2026-11-09' },
  asOf: '2026-11-09',
  scope: { branchId: null },
  headcount: {
    total: 6,
    byBranch: [
      { branchId: 'hr-rpt-br-a', branchName: 'Report Branch A', count: 3 },
      { branchId: 'hr-rpt-br-b', branchName: 'Report Branch B', count: 3 },
    ],
    byDepartment: [
      { department: 'Operations', count: 3 },
      { department: 'Sales', count: 1 },
      { department: 'Support', count: 1 },
      { department: 'Unassigned', count: 1 },
    ],
  },
  attendance: {
    available: true,
    presentDays: 1,
    absentDays: 1,
    leaveDays: 1,
    halfDays: 0,
    holidayDays: 0,
    weekendDays: 0,
    employeeCount: 6,
    overtimeHours: 3.5,
  },
  attrition: {
    available: true,
    separations: 2,
    ratePercent: 25,
    rateBasis: 'PERIOD_START_HEADCOUNT',
    headcountAtStart: 8,
    unknownJoiningCount: 0,
    reason: null,
    byBranch: [
      {
        branchId: 'hr-rpt-br-a',
        branchName: 'Report Branch A',
        separations: 1,
        headcountAtStart: 4,
        unknownJoiningCount: 0,
        ratePercent: 25,
      },
      {
        branchId: 'hr-rpt-br-b',
        branchName: 'Report Branch B',
        separations: 1,
        headcountAtStart: 4,
        unknownJoiningCount: 0,
        ratePercent: 25,
      },
    ],
  },
  leaveLiability: {
    balanceYear: 2026,
    totalEntitlementDays: 58,
    totalAdjustmentDays: 1,
    totalUsedDays: 9,
    totalRemainingDays: 50,
    byLeaveType: [
      {
        leaveTypeId: 'hr-rpt-lt-annual',
        leaveTypeCode: 'RPT-ANNUAL',
        leaveTypeName: 'Report Annual',
        leaveTypePaid: true,
        employeeCount: 3,
        entitlementDays: 45,
        adjustmentDays: 2,
        usedDays: 7,
        remainingDays: 40,
      },
      {
        leaveTypeId: 'hr-rpt-lt-sick',
        leaveTypeCode: 'RPT-SICK',
        leaveTypeName: 'Report Sick',
        leaveTypePaid: false,
        employeeCount: 2,
        entitlementDays: 13,
        adjustmentDays: -1,
        usedDays: 2,
        remainingDays: 10,
      },
    ],
  },
};

const alertsReport: HrAlertsResponse = {
  asOfAD: '2026-11-09',
  withinDays: 30,
  category: null,
  scope: { branchId: null },
  summary: {
    total: 2,
    overdue: 1,
    due: 1,
    missing: 0,
    byCategory: { DOCUMENT_EXPIRY: 1, CONTRACT_EXPIRY: 1 },
  },
  alerts: [
    {
      id: 'DOCUMENT_EXPIRY:doc-1',
      category: 'DOCUMENT_EXPIRY',
      severity: 'OVERDUE',
      employeeId: 'hr-rpt-emp-a1',
      employeeCode: 'RPT-A1',
      employeeName: 'Report Alice',
      branchId: 'hr-rpt-br-a',
      branchName: 'Report Branch A',
      dueDateAD: '2026-11-07',
      daysRemaining: -2,
      referenceType: 'PASSPORT',
      referenceId: 'doc-1',
      title: 'PASSPORT expires',
      detail: 'Alice passport.pdf expires on 2026-11-07.',
    },
    {
      id: 'CONTRACT_EXPIRY:hr-rpt-emp-a1',
      category: 'CONTRACT_EXPIRY',
      severity: 'DUE',
      employeeId: 'hr-rpt-emp-a1',
      employeeCode: 'RPT-A1',
      employeeName: 'Report Alice',
      branchId: 'hr-rpt-br-a',
      branchName: 'Report Branch A',
      dueDateAD: '2026-11-19',
      daysRemaining: 10,
      referenceType: null,
      referenceId: null,
      title: 'Contract expires',
      detail: 'The employment contract expires on 2026-11-19.',
    },
  ],
};

const emptyAlerts: HrAlertsResponse = {
  ...alertsReport,
  summary: { total: 0, overdue: 0, due: 0, missing: 0, byCategory: {} },
  alerts: [],
};

const accessLogReport: HrSensitiveAccessLogResponse = {
  scope: { branchId: null },
  limit: 100,
  rows: [
    {
      id: 'priv-row-1',
      userId: 'u-priv-1',
      userEmail: 'privacy-admin@example.com',
      userName: 'Privacy Admin',
      userRole: 'HR_MANAGER',
      employeeId: 'hr-rpt-emp-a1',
      employeeCode: 'RPT-A1',
      employeeName: 'Report Alice',
      branchId: 'hr-rpt-br-a',
      accessScope: 'HR',
      fields: ['panNumber', 'bankAccount', 'monthlySalary'],
      source: 'GET /api/employees/:id',
      accessedAt: '2026-11-09T10:15:00.000Z',
    },
  ],
};

const emptyAccessLog: HrSensitiveAccessLogResponse = {
  scope: { branchId: null },
  limit: 100,
  rows: [],
};

const jobsResponse: HrJobsResponse = {
  asOfAD: '2026-11-09',
  scope: { branchId: null },
  warning: true,
  failureCount: 1,
  jobs: [
    {
      key: 'LEAVE_ACCRUAL',
      name: 'Monthly leave accrual',
      description: 'Adds the monthly accrual grant for active employees on monthly-accrual leave types.',
      periodFormat: 'YYYY-MM',
      schedule: 'Monthly — run for the current month after the attendance month closes.',
      suggestedPeriodKey: '2026-11',
      lastRun: {
        id: 'job-run-accrual-1',
        jobKey: 'LEAVE_ACCRUAL',
        scopeKey: 'ALL',
        periodKey: '2026-11',
        status: 'SUCCESS',
        summary: '6 balance row(s) accrued for 2026-11',
        errorMessage: null,
        durationMs: 42,
        triggeredBy: 'hr@example.com',
        createdAt: '2026-11-09T09:15:00.000Z',
      },
      recentRuns: [
        {
          id: 'job-run-accrual-1',
          jobKey: 'LEAVE_ACCRUAL',
          scopeKey: 'ALL',
          periodKey: '2026-11',
          status: 'SUCCESS',
          summary: '6 balance row(s) accrued for 2026-11',
          errorMessage: null,
          durationMs: 42,
          triggeredBy: 'hr@example.com',
          createdAt: '2026-11-09T09:15:00.000Z',
        },
      ],
      warning: false,
    },
    {
      key: 'LEAVE_CARRY_FORWARD',
      name: 'Year-end leave carry-forward',
      description: 'Carries unused capped leave days from one year into the next and sets their expiry.',
      periodFormat: 'YYYY',
      schedule: 'Yearly — in January, with the previous year as the period.',
      suggestedPeriodKey: '2026',
      lastRun: {
        id: 'job-run-carry-1',
        jobKey: 'LEAVE_CARRY_FORWARD',
        scopeKey: 'ALL',
        periodKey: '2026',
        status: 'FAILED',
        summary: null,
        errorMessage: 'Carry-forward could not resolve the BS expiry date.',
        durationMs: 31,
        triggeredBy: 'hr@example.com',
        createdAt: '2026-11-09T09:20:00.000Z',
      },
      recentRuns: [
        {
          id: 'job-run-carry-1',
          jobKey: 'LEAVE_CARRY_FORWARD',
          scopeKey: 'ALL',
          periodKey: '2026',
          status: 'FAILED',
          summary: null,
          errorMessage: 'Carry-forward could not resolve the BS expiry date.',
          durationMs: 31,
          triggeredBy: 'hr@example.com',
          createdAt: '2026-11-09T09:20:00.000Z',
        },
      ],
      warning: true,
    },
  ],
};

const emptyJobsResponse: HrJobsResponse = {
  ...jobsResponse,
  warning: false,
  failureCount: 0,
  jobs: [],
};

const retentionResponse: HrEmployeeRetentionResponse = {
  asOfAD: '2026-11-09',
  policy: { anonymiseAfterYears: 7, purgeAfterYears: 10 },
  scope: { branchId: null },
  summary: {
    total: 2,
    retained: 0,
    eligibleForAnonymisation: 1,
    anonymised: 1,
    eligibleForPurge: 1,
    purged: 0,
  },
  rows: [
    {
      id: 'hr-rpt-ret-old',
      employeeCode: 'RPT-OLD',
      name: 'Old Exit',
      branchId: 'hr-rpt-br-a',
      branchName: 'Report Branch A',
      separationDateAD: '2019-01-01',
      retentionUntilAD: '2026-01-01',
      purgeEligibleOnAD: '2029-01-01',
      anonymised: false,
      purged: false,
      eligibleForAnonymisation: true,
      eligibleForPurge: false,
      status: 'ELIGIBLE_FOR_ANONYMISATION',
      anonymisedAt: null,
      anonymisedBy: null,
      purgedAt: null,
      purgedBy: null,
      isActive: false,
    },
    {
      id: 'hr-rpt-ret-purge',
      employeeCode: 'RPT-PURGE',
      name: 'Anonymised Exit',
      branchId: 'hr-rpt-br-b',
      branchName: 'Report Branch B',
      separationDateAD: '2015-01-01',
      retentionUntilAD: '2022-01-01',
      purgeEligibleOnAD: '2025-01-01',
      anonymised: true,
      purged: false,
      eligibleForAnonymisation: false,
      eligibleForPurge: true,
      status: 'ELIGIBLE_FOR_PURGE',
      anonymisedAt: '2022-01-02T00:00:00.000Z',
      anonymisedBy: 'hr@example.com',
      purgedAt: null,
      purgedBy: null,
      isActive: false,
    },
  ],
};

const emptyRetentionResponse: HrEmployeeRetentionResponse = {
  ...retentionResponse,
  summary: {
    total: 0,
    retained: 0,
    eligibleForAnonymisation: 0,
    anonymised: 0,
    eligibleForPurge: 0,
    purged: 0,
  },
  rows: [],
};

const setInputValue = (input: HTMLInputElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  inAct(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

const payrollReport: HrPayrollReport = {
  period: { fromAD: '2026-01-01', toAD: '2026-11-09' },
  asOf: '2026-11-09',
  scope: { branchId: null },
  basis: { source: 'payroll_run_lines', runStatuses: ['POSTED', 'PAID'] },
  payrollCost: {
    available: true,
    totals: {
      runCount: 3,
      lineCount: 4,
      gross: 4080,
      employerSsf: 520,
      totalCost: 4600,
      basic: 3300,
      allowances: 400,
      overtime: 320,
      incentive: 50,
      arrears: 10,
      lopDeduction: 0,
      deductions: 596,
      net: 3484,
    },
    byBranch: [
      {
        branchId: 'hr-rpt-br-a',
        branchName: 'Report Branch A',
        runCount: 2,
        lineCount: 3,
        gross: 3060,
        employerSsf: 340,
        totalCost: 3400,
        basic: 2500,
        allowances: 300,
        overtime: 200,
        incentive: 50,
        arrears: 10,
        lopDeduction: 0,
        deductions: 447,
        net: 2613,
      },
      {
        branchId: 'hr-rpt-br-b',
        branchName: 'Report Branch B',
        runCount: 1,
        lineCount: 1,
        gross: 1020,
        employerSsf: 180,
        totalCost: 1200,
        basic: 800,
        allowances: 100,
        overtime: 120,
        incentive: 0,
        arrears: 0,
        lopDeduction: 0,
        deductions: 149,
        net: 871,
      },
    ],
    byPeriod: [
      {
        periodKey: '2026-09',
        runCount: 2,
        lineCount: 3,
        gross: 3380,
        employerSsf: 380,
        totalCost: 3760,
        basic: 2600,
        allowances: 400,
        overtime: 320,
        incentive: 50,
        arrears: 10,
        lopDeduction: 0,
        deductions: 449,
        net: 2931,
      },
      {
        periodKey: '2026-10',
        runCount: 1,
        lineCount: 1,
        gross: 700,
        employerSsf: 140,
        totalCost: 840,
        basic: 700,
        allowances: 0,
        overtime: 0,
        incentive: 0,
        arrears: 0,
        lopDeduction: 0,
        deductions: 147,
        net: 553,
      },
    ],
  },
  ssf: {
    available: true,
    employeeSsf: 286,
    employerSsf: 520,
    payable: 806,
    configuredEmployeeSsf: 286,
    configuredEmployerSsf: 520,
    configured: 806,
    controlAccount: { code: '2300', name: 'SSF Payable' },
    controlBalance: 806,
    controlLineCount: 8,
    difference: 0,
    rateMismatchLines: 0,
    unconfiguredLines: 0,
    byEmployee: [
      {
        employeeId: 'hr-rpt-emp-a1',
        employeeCode: 'RPT-A1',
        employeeName: 'Report Alice',
        branchId: 'hr-rpt-br-a',
        branchName: 'Report Branch A',
        lineCount: 1,
        employeeSsf: 110,
        employerSsf: 200,
        payable: 310,
        configuredEmployeeSsf: 110,
        configuredEmployerSsf: 200,
        configured: 310,
        controlBalance: 310,
        difference: 0,
        rateMismatchLines: 0,
        unconfiguredLines: 0,
        matches: true,
        ratesMatch: true,
      },
    ],
    unattributedControl: 0,
    matches: true,
    ratesMatch: true,
    reason: null,
    rateNote: null,
  },
  overtime: {
    available: true,
    totals: { employeeCount: 2, overtimeHours: 3, overtimeAmount: 320 },
    byBranch: [
      {
        branchId: 'hr-rpt-br-a',
        branchName: 'Report Branch A',
        employeeCount: 1,
        overtimeHours: 2,
        overtimeAmount: 200,
      },
      {
        branchId: 'hr-rpt-br-b',
        branchName: 'Report Branch B',
        employeeCount: 1,
        overtimeHours: 1,
        overtimeAmount: 120,
      },
    ],
    byDepartment: [
      {
        department: 'Operations',
        employeeCount: 2,
        overtimeHours: 3,
        overtimeAmount: 320,
      },
    ],
    byEmployee: [
      {
        employeeId: 'hr-rpt-emp-a1',
        employeeCode: 'RPT-A1',
        employeeName: 'Report Alice',
        branchId: 'hr-rpt-br-a',
        branchName: 'Report Branch A',
        department: 'Operations',
        runCount: 1,
        overtimeHours: 2,
        overtimeAmount: 200,
      },
      {
        employeeId: 'hr-rpt-emp-b1',
        employeeCode: 'RPT-B1',
        employeeName: 'Report Dan',
        branchId: 'hr-rpt-br-b',
        branchName: 'Report Branch B',
        department: 'Operations',
        runCount: 1,
        overtimeHours: 1,
        overtimeAmount: 120,
      },
    ],
  },
  statutory: {
    available: true,
    totals: {
      payslipCount: 4,
      employeeSsf: 286,
      employerSsf: 520,
      totalSsf: 806,
      tds: 310,
    },
    byPeriod: [
      {
        periodKey: '2026-09',
        payslipCount: 3,
        employeeSsf: 209,
        employerSsf: 380,
        totalSsf: 589,
        tds: 240,
      },
      {
        periodKey: '2026-10',
        payslipCount: 1,
        employeeSsf: 77,
        employerSsf: 140,
        totalSsf: 217,
        tds: 70,
      },
    ],
  },
};

const emptyPayrollReport: HrPayrollReport = {
  period: { fromAD: '2026-01-01', toAD: '2026-11-09' },
  asOf: '2026-11-09',
  scope: { branchId: null },
  basis: payrollReport.basis,
  payrollCost: {
    available: true,
    totals: {
      runCount: 0,
      lineCount: 0,
      gross: 0,
      employerSsf: 0,
      totalCost: 0,
      basic: 0,
      allowances: 0,
      overtime: 0,
      incentive: 0,
      arrears: 0,
      lopDeduction: 0,
      deductions: 0,
      net: 0,
    },
    byBranch: [],
    byPeriod: [],
  },
  ssf: {
    available: true,
    employeeSsf: 0,
    employerSsf: 0,
    payable: 0,
    configuredEmployeeSsf: 0,
    configuredEmployerSsf: 0,
    configured: 0,
    controlAccount: null,
    controlBalance: null,
    controlLineCount: 0,
    difference: null,
    rateMismatchLines: 0,
    unconfiguredLines: 0,
    byEmployee: [],
    unattributedControl: null,
    matches: null,
    ratesMatch: true,
    reason: null,
    rateNote: null,
  },
  overtime: {
    available: true,
    totals: { employeeCount: 0, overtimeHours: 0, overtimeAmount: 0 },
    byBranch: [],
    byDepartment: [],
    byEmployee: [],
  },
  statutory: {
    available: true,
    totals: { payslipCount: 0, employeeSsf: 0, employerSsf: 0, totalSsf: 0, tds: 0 },
    byPeriod: [],
  },
};

const BS_MONTHS: BsMonthRow[] = [
  {
    bsYear: 2083,
    bsMonth: 4,
    bsDate: '2083-04-01',
    adDate: '2026-07-17',
    adEndDate: '2026-08-16',
    bsEndDate: '2083-04-30',
    bsMonthName: 'Shrawan',
    bsMonthNameNp: 'Shrawan',
    fiscalYear: '2083-84',
    quarter: 'Q1',
  },
];

const emptyReport: HrWorkforceReport = {
  period: { fromAD: '2026-01-01', toAD: '2026-11-09' },
  asOf: '2026-11-09',
  scope: { branchId: null },
  headcount: { total: 0, byBranch: [], byDepartment: [] },
  attrition: {
    available: true,
    separations: 0,
    ratePercent: null,
    rateBasis: 'PERIOD_START_HEADCOUNT',
    headcountAtStart: 0,
    unknownJoiningCount: 0,
    reason: 'No employees with a recorded joining date were employed at the start of the period.',
    byBranch: [],
  },
  attendance: {
    available: true,
    presentDays: 0,
    absentDays: 0,
    leaveDays: 0,
    halfDays: 0,
    holidayDays: 0,
    weekendDays: 0,
    employeeCount: 0,
    overtimeHours: 0,
  },
  leaveLiability: {
    balanceYear: 2026,
    totalEntitlementDays: 0,
    totalAdjustmentDays: 0,
    totalUsedDays: 0,
    totalRemainingDays: 0,
    byLeaveType: [],
  },
};

test('HR Reports is route/nav/preload wired and renders payroll and statutory reports', () => {
  const screen = readFileSync('client/src/features/hr/HrReports.tsx', 'utf8');
  assert.match(screen, /getHrWorkforceReport/);
  assert.match(screen, /getHrPayrollReport/);
  assert.match(screen, /getHrAlerts/);
  assert.match(screen, /getHrSensitiveAccessLog/);
  assert.match(screen, /getHrJobs/);
  assert.match(screen, /runHrJob/);
  assert.match(screen, /getHrEmployeeRetention/);
  assert.match(screen, /anonymiseHrEmployee/);
  assert.match(screen, /purgeHrEmployee/);
  assert.match(screen, /Scheduled HR jobs/);
  assert.match(screen, /Employee data retention/);
  assert.match(screen, /href="#hr-jobs"/);
  assert.match(screen, /Sensitive access log/);
  assert.match(screen, /isOperationAllowed\('hr-employee-view'/);
  assert.match(screen, /useActivationKey\('hr-reports'\)/);
  assert.match(screen, /Payroll cost/);
  assert.match(screen, /Overtime/);
  assert.match(screen, /SSF & TDS filing/);
  assert.match(screen, /report\.attendance\.presentDays/);
  assert.match(screen, /Attendance/);
  assert.doesNotMatch(screen, /useDialog|text-\[9px\]/, 'no raw dialog or micro-label scale');

  const app = readScreenRoutes();
  assert.match(app, /screenRoute\('hr-reports'/);
  assert.match(app, /<HrReports currentUser=\{currentUser\} dateMode=\{dateMode\} \/>/);
  const paths = readFileSync('client/src/routes/appPaths.ts', 'utf8');
  assert.match(paths, /'hr-reports': '\/people\/reports'/);
  const tabs = readFileSync('client/src/routes/tabPermissions.ts', 'utf8');
  assert.match(tabs, /const HR_VIEW = \['hr-employee-view', 'gl-payroll-manage'\]/);
  assert.match(tabs, /'hr-reports': HR_VIEW/);
  const preload = readFileSync('client/src/screenPreload.ts', 'utf8');
  assert.match(
    preload,
    /'hr-reports': \(\) => import\('\.\/features\/hr\/HrReports'\)/
  );
  const sidebar = readFileSync('client/src/components/layout/Sidebar.tsx', 'utf8');
  assert.match(sidebar, /label: 'HR Reports'/);
});

test('the real /people/reports route renders all report families and refetches both aggregates', async () => {
  const filled = {
    ...bootstrapFixture,
    userPreferences: { ...bootstrapFixture.userPreferences, activeTab: 'hr-reports' },
  };
  const workforceCalls: any[] = [];
  const payrollCalls: any[] = [];
  const alertCalls: any[] = [];
  const accessCalls: any[] = [];
  const jobsCalls: any[] = [];
  const retentionCalls: any[] = [];
  // Company Overview is pre-mounted and reads the HR summary with dateFrom/dateTo.
  // HR Reports uses the register period (`from`/`to` or a BS selector).
  const reportCalls = <T extends object>(calls: readonly T[]) =>
    withoutCompanyOverviewPrewarm(calls);
  clearRecentBootstrapCache();
  window.history.replaceState({}, '', '/');
  seedSession('hr-reports');
  const restoreEventSource = installEventSource();
  const restoreApi = installApiStubs({
    getBootstrapState: async () => filled,
    getBsMonths: async () => ({ months: BS_MONTHS }),
    getHrWorkforceReport: async (options: unknown) => {
      workforceCalls.push(options);
      return report;
    },
    getHrPayrollReport: async (options: unknown) => {
      payrollCalls.push(options);
      return payrollReport;
    },
    getHrAlerts: async () => {
      alertCalls.push(true);
      return alertsReport;
    },
    getHrSensitiveAccessLog: async () => {
      accessCalls.push(true);
      return accessLogReport;
    },
    getHrJobs: async () => {
      jobsCalls.push(true);
      return jobsResponse;
    },
    getHrEmployeeRetention: async () => {
      retentionCalls.push(true);
      return retentionResponse;
    },
  });
  const tree = mountAppRouteTree();

  try {
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Active headcount')),
      'the workforce report must render'
    );
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Payroll cost')),
      'the payroll report must render'
    );
    assert.equal(window.location.pathname, '/people/reports');
    const text = tree.container.textContent || '';
    assert.match(text, /HR Reports/);
    assert.match(text, /Active headcount/);
    assert.match(text, /1 present/);
    assert.match(text, /1 absent/);
    assert.match(text, /Report Branch A/);
    assert.match(text, /Report Branch B/);
    assert.match(text, /Operations/);
    assert.match(text, /Report Annual/);
    assert.match(text, /Report Sick/);
    assert.match(text, /Unpaid/);
    assert.match(text, /Attrition & separations/);
    assert.match(text, /Stored separation dates/);
    assert.match(text, /Attrition rate/);
    assert.match(text, /Headcount at start/);
    assert.match(text, /25%/);
    assert.doesNotMatch(text, /No separations were recorded/);
    assert.match(text, /Leave liability/);
    assert.match(text, /Balance year 2026/);
    assert.match(text, /days remaining/);
    assert.match(text, /Leave figures are days, not a monetary value/i);
    assert.match(text, /Gross payroll/);
    assert.match(text, /Payroll cost/);
    assert.match(text, /By pay period/);
    assert.match(text, /Overtime/);
    assert.match(text, /Report Alice/);
    assert.match(text, /SSF & TDS filing/);
    assert.match(text, /Employee SSF/);
    assert.match(text, /Employer SSF/);
    assert.match(text, /SSF payable reconciliation/);
    assert.match(text, /SSF payable by employee/);
    assert.match(text, /RPT-A1/);
    assert.match(text, /Reconciled/);
    assert.match(text, /TDS withheld/);
    assert.match(text, /4,080/);
    assert.match(text, /HR compliance alerts/);
    assert.match(text, /PASSPORT expires/);
    assert.match(text, /Contract expires/);
    assert.match(text, /Overdue 1/);
    assert.match(text, /Due 1/);
    assert.match(text, /2 days overdue/);
    assert.equal(alertCalls.length, 1, 'the screen must read the alerts exactly once on mount');
    assert.match(text, /Sensitive access log/);
    assert.match(text, /Privacy Admin/);
    assert.match(text, /Report Alice/);
    assert.match(text, /panNumber/);
    assert.match(text, /GET \/api\/employees\/:id/);
    assert.match(text, /Scheduled HR jobs/);
    assert.match(text, /Monthly leave accrual/);
    assert.match(text, /Year-end leave carry-forward/);
    assert.match(text, /6 balance row\(s\) accrued for 2026-11/);
    assert.match(text, /Carry-forward could not resolve the BS expiry date/);
    assert.match(text, /SUCCESS/);
    assert.match(text, /FAILED/);
    assert.match(text, /Last run failed/);
    assert.match(text, /Employee data retention/);
    assert.match(text, /Old Exit/);
    assert.match(text, /RPT-OLD/);
    assert.match(text, /Anonymised Exit/);
    assert.match(text, /RPT-PURGE/);
    assert.match(text, /2019-01-01/);
    assert.match(text, /2026-01-01/);
    assert.match(text, /2029-01-01/);
    assert.match(text, /Eligible for anonymisation/);
    assert.match(text, /Eligible for purge/);
    assert.equal(
      jobsCalls.length,
      1,
      'the screen must read the scheduled jobs exactly once on mount'
    );
    assert.equal(
      retentionCalls.length,
      1,
      'the screen must read the retention list exactly once on mount'
    );
    assert.equal(
      accessCalls.length,
      1,
      'the screen must read the sensitive access log exactly once on mount'
    );
    const mountedWorkforce = reportCalls(workforceCalls);
    const mountedPayroll = reportCalls(payrollCalls);
    assert.equal(
      mountedWorkforce.length,
      1,
      'the screen must read the workforce aggregate exactly once on mount'
    );
    assert.equal(
      mountedPayroll.length,
      1,
      'the screen must read the payroll aggregate exactly once on mount'
    );
    assert.match(mountedWorkforce[0].from, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(mountedWorkforce[0].to, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(mountedPayroll[0], mountedWorkforce[0], 'both reports must use the same period');
    assert.equal(
      tree.container.querySelector('#hr-report-period'),
      null,
      'the AD-only preset dropdown is replaced by the shared period controls'
    );

    let monthSelect: HTMLSelectElement | null = null;
    assert.ok(
      await settleUntil(() => {
        monthSelect = tree.container.querySelector(
          'select[aria-label="BS month"]'
        ) as HTMLSelectElement | null;
        return Boolean(monthSelect);
      }),
      'the BS month preset renders'
    );
    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype,
      'value'
    )?.set;
    inAct(() => {
      valueSetter?.call(monthSelect, '2083-04');
      monthSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.ok(
      await settleUntil(() =>
        reportCalls(workforceCalls).length === 2 &&
        reportCalls(payrollCalls).length === 2 &&
        alertCalls.length === 2 &&
        accessCalls.length === 2 &&
        jobsCalls.length === 2 &&
        retentionCalls.length === 2
      ),
      'selecting a BS month must refetch both reports, alerts, the access log, jobs and retention'
    );
    const monthWorkforce = reportCalls(workforceCalls);
    const monthPayroll = reportCalls(payrollCalls);
    assert.equal(monthWorkforce[1].calendar, 'BS');
    assert.equal(monthWorkforce[1].bsMonth, '2083-04');
    assert.deepEqual(monthPayroll[1], monthWorkforce[1], 'both reports must follow the BS preset');

    const refresh = tree.container.querySelector('button[aria-label="Refresh HR report"]');
    assert.ok(refresh, 'the screen needs its refresh control');
    inAct(() => (refresh as HTMLButtonElement).click());
    assert.ok(
      await settleUntil(() =>
        reportCalls(workforceCalls).length === 3 &&
        reportCalls(payrollCalls).length === 3 &&
        alertCalls.length === 3 &&
        accessCalls.length === 3 &&
        jobsCalls.length === 3 &&
        retentionCalls.length === 3
      ),
      'Refresh must re-read both aggregates, alerts, the access log, jobs and retention'
    );
  } finally {
    tree.unmount();
    restoreApi();
    restoreEventSource();
    applyEffectivePermissions(null);
  }
});

test('an empty scope renders explicit empty states for every report family', async () => {
  const restoreApi = installApiStubs({
    getHrWorkforceReport: async () => emptyReport,
    getHrPayrollReport: async () => emptyPayrollReport,
    getHrAlerts: async () => emptyAlerts,
    getHrSensitiveAccessLog: async () => emptyAccessLog,
    getHrJobs: async () => emptyJobsResponse,
    getHrEmployeeRetention: async () => emptyRetentionResponse,
  });
  const tree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [] } },
      createElement(HrReports, { currentUser: smokeUser, dateMode: 'AD' })
    )
  );
  try {
    assert.ok(
      await settleUntil(() =>
        (tree.container.textContent || '').includes('No active employees in this reporting scope')
      ),
      'the empty state must render after the successful read'
    );
    const text = tree.container.textContent || '';
    assert.match(text, /No active employees in this reporting scope/);
    assert.match(text, /No compliance alerts in this scope/);
    assert.match(text, /No sensitive-field access is recorded in this scope/);
    assert.match(text, /No leave balances are configured for the current year/);
    assert.match(text, /No posted payroll runs in this reporting period/);
    assert.match(text, /No overtime was recorded on posted payroll runs/);
    assert.match(text, /No SSF or TDS was withheld on posted payroll runs/);
    assert.match(text, /No scheduled HR jobs are available/);
    assert.match(text, /No exited employees are in the retention flow for this scope/);
    assert.match(text, /No employees are in this reporting scope/);
    assert.match(
      text,
      /No employees with a recorded joining date were employed at the start of the period/
    );
    assert.match(text, /Stored separation dates/);
  } finally {
    tree.unmount();
    restoreApi();
    applyEffectivePermissions(null);
  }

  const noSeparations = {
    ...report,
    attrition: {
      ...report.attrition,
      separations: 0,
      ratePercent: 0,
      byBranch: report.attrition.byBranch.map((row) => ({
        ...row,
        separations: 0,
        ratePercent: 0,
      })),
    },
  };
  const restoreNoSeparations = installApiStubs({
    getHrWorkforceReport: async () => noSeparations,
    getHrPayrollReport: async () => payrollReport,
    getHrAlerts: async () => emptyAlerts,
    getHrSensitiveAccessLog: async () => emptyAccessLog,
    getHrJobs: async () => emptyJobsResponse,
    getHrEmployeeRetention: async () => emptyRetentionResponse,
  });
  const noSeparationsTree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [] } },
      createElement(HrReports, { currentUser: smokeUser, dateMode: 'AD' })
    )
  );
  try {
    assert.ok(
      await settleUntil(() =>
        (noSeparationsTree.container.textContent || '').includes('No separations were recorded')
      ),
      'a zero-separation period must show its explicit empty state'
    );
    assert.match(noSeparationsTree.container.textContent || '', /No separations were recorded/);
    assert.match(noSeparationsTree.container.textContent || '', /Report Branch A/);
  } finally {
    noSeparationsTree.unmount();
    restoreNoSeparations();
    applyEffectivePermissions(null);
  }
});

test('a role without the HR read grant gets the refusal without calling the endpoint', () => {
  applyEffectivePermissions([], 'FRONT_DESK');
  let reads = 0;
  let payrollReads = 0;
  let alertReads = 0;
  let accessReads = 0;
  let jobReads = 0;
  let retentionReads = 0;
  const restoreApi = installApiStubs({
    getHrWorkforceReport: async () => {
      reads += 1;
      return report;
    },
    getHrPayrollReport: async () => {
      payrollReads += 1;
      return payrollReport;
    },
    getHrAlerts: async () => {
      alertReads += 1;
      return alertsReport;
    },
    getHrSensitiveAccessLog: async () => {
      accessReads += 1;
      return accessLogReport;
    },
    getHrJobs: async () => {
      jobReads += 1;
      return jobsResponse;
    },
    getHrEmployeeRetention: async () => {
      retentionReads += 1;
      return retentionResponse;
    },
  });
  const frontDesk = {
    ...bootstrapFixture,
    id: 'u-front-desk',
    role: 'FRONT_DESK',
    branchId: 'WH001',
  } as any;
  const tree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [] } },
      createElement(HrReports, { currentUser: frontDesk, dateMode: 'AD' })
    )
  );
  try {
    assert.match(tree.container.textContent || '', /do not have permission to view HR reports/i);
    assert.equal(reads, 0, 'the refusal must not call the workforce report endpoint');
    assert.equal(payrollReads, 0, 'the refusal must not call the payroll report endpoint');
    assert.equal(alertReads, 0, 'the refusal must not call the alerts endpoint');
    assert.equal(accessReads, 0, 'the refusal must not call the access-log endpoint');
    assert.equal(jobReads, 0, 'the refusal must not call the jobs endpoint');
    assert.equal(retentionReads, 0, 'the refusal must not call the retention endpoint');
  } finally {
    tree.unmount();
    restoreApi();
    applyEffectivePermissions(null);
  }
});

test('scheduled jobs panel runs a job with the entered period, refreshes and shows errors', async () => {
  let jobsReads = 0;
  let failRun = false;
  const runCalls: Array<{ jobKey: string; input: { periodKey?: string; branchId?: string } }> = [];
  const restoreApi = installApiStubs({
    getHrWorkforceReport: async () => report,
    getHrPayrollReport: async () => payrollReport,
    getHrAlerts: async () => ({
      ...alertsReport,
      jobFailureWarning: {
        warning: true,
        failureCount: 1,
        jobs: [
          {
            key: 'LEAVE_CARRY_FORWARD',
            name: 'Year-end leave carry-forward',
            periodKey: '2026',
            errorMessage: 'Carry-forward could not resolve the BS expiry date.',
            failedAt: '2026-11-09T09:20:00.000Z',
          },
        ],
      },
    }),
    getHrSensitiveAccessLog: async () => accessLogReport,
    getHrJobs: async () => {
      jobsReads += 1;
      return jobsResponse;
    },
    getHrEmployeeRetention: async () => retentionResponse,
    runHrJob: async (jobKey: unknown, input: unknown) => {
      const typedKey = String(jobKey);
      const typedInput = (input || {}) as { periodKey?: string; branchId?: string };
      runCalls.push({ jobKey: typedKey, input: typedInput });
      if (failRun) throw new Error('HR job LEAVE_ACCRUAL failed: database unavailable');
      return {
        jobKey: typedKey,
        periodKey: typedInput.periodKey || '2026-11',
        branchId: null,
        skipped: false,
        run: {
          ...jobsResponse.jobs[0].recentRuns[0],
          id: 'job-run-accrual-2',
          periodKey: typedInput.periodKey || '2026-11',
        },
      };
    },
  });
  const tree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [] } },
      createElement(HrReports, { currentUser: smokeUser, dateMode: 'AD' })
    )
  );
  try {
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Scheduled HR jobs')),
      'the scheduled jobs panel must render'
    );
    const text = tree.container.textContent || '';
    assert.match(text, /Scheduled HR job failure/);
    assert.ok(
      tree.container.querySelector('a[href="#hr-jobs"]'),
      'the failure warning must link to the jobs panel'
    );
    assert.match(text, /Last run failed/);
    assert.match(text, /Carry-forward could not resolve the BS expiry date/);

    const periodInput = tree.container.querySelector(
      'input[aria-label="Monthly leave accrual period"]'
    ) as HTMLInputElement | null;
    assert.ok(periodInput, 'the accrual period input must render');
    setInputValue(periodInput, '2026-12');
    const runButton = tree.container.querySelector(
      'button[aria-label="Run Monthly leave accrual"]'
    ) as HTMLButtonElement | null;
    assert.ok(runButton, 'the accrual run button must render');
    inAct(() => runButton.click());
    assert.ok(
      await settleUntil(() => runCalls.length === 1 && jobsReads === 2),
      'running a job must call the endpoint and refresh the jobs panel'
    );
    assert.deepEqual(runCalls[0], { jobKey: 'LEAVE_ACCRUAL', input: { periodKey: '2026-12' } });
    assert.match(tree.container.textContent || '', /Monthly leave accrual completed for 2026-12/);

    failRun = true;
    const rerunButton = tree.container.querySelector(
      'button[aria-label="Run Monthly leave accrual"]'
    ) as HTMLButtonElement | null;
    assert.ok(rerunButton);
    inAct(() => rerunButton.click());
    assert.ok(
      await settleUntil(() =>
        (tree.container.textContent || '').includes('HR job LEAVE_ACCRUAL failed: database unavailable')
      ),
      'a failed run must show the server error message'
    );
    assert.equal(runCalls.length, 2);
    assert.equal(jobsReads, 2, 'a failed run must not refresh as if it succeeded');
  } finally {
    tree.unmount();
    restoreApi();
    applyEffectivePermissions(null);
  }
});

test('retention panel sends confirmation codes and shows validation and refusal errors', async () => {
  let retentionReads = 0;
  let refuseAnonymise = false;
  const anonymiseCalls: Array<[string, string]> = [];
  const purgeCalls: Array<[string, string]> = [];
  const restoreApi = installApiStubs({
    getHrWorkforceReport: async () => report,
    getHrPayrollReport: async () => payrollReport,
    getHrAlerts: async () => alertsReport,
    getHrSensitiveAccessLog: async () => accessLogReport,
    getHrJobs: async () => jobsResponse,
    getHrEmployeeRetention: async () => {
      retentionReads += 1;
      return retentionResponse;
    },
    anonymiseHrEmployee: async (id: unknown, code: unknown) => {
      anonymiseCalls.push([String(id), String(code)]);
      if (refuseAnonymise) throw new Error('Active employees cannot be anonymised or purged.');
      return { employee: retentionResponse.rows[0] };
    },
    purgeHrEmployee: async (id: unknown, code: unknown) => {
      purgeCalls.push([String(id), String(code)]);
      return { employee: retentionResponse.rows[1] };
    },
  });
  const tree = mountTree(
    createElement(
      BootstrapDataProvider,
      { initial: { branches: [] } },
      createElement(HrReports, { currentUser: smokeUser, dateMode: 'AD' })
    )
  );
  try {
    assert.ok(
      await settleUntil(() => (tree.container.textContent || '').includes('Employee data retention')),
      'the retention panel must render'
    );
    const text = tree.container.textContent || '';
    assert.match(text, /Anonymise 7 years after separation/);
    assert.match(text, /purge 10 years after separation/);
    assert.match(text, /Old Exit/);
    assert.match(text, /RPT-OLD/);
    assert.match(text, /2019-01-01/);
    assert.match(text, /2026-01-01/);
    assert.match(text, /2029-01-01/);
    assert.match(text, /Eligible for anonymisation/);
    assert.match(text, /Anonymised Exit/);
    assert.match(text, /Eligible for purge/);
    assert.equal(retentionReads, 1);

    const anonymiseButton = tree.container.querySelector(
      'button[aria-label="Anonymise RPT-OLD"]'
    ) as HTMLButtonElement | null;
    assert.ok(anonymiseButton, 'the anonymise action must render');
    inAct(() => anonymiseButton.click());
    assert.ok(
      await settleUntil(() =>
        (tree.container.textContent || '').includes('Type the employee code to confirm anonymisation')
      ),
      'an empty confirmation code must show a readable validation message'
    );
    assert.equal(anonymiseCalls.length, 0, 'an empty code must not call the endpoint');

    const oldCodeInput = tree.container.querySelector(
      'input[aria-label="Confirm employee code for RPT-OLD"]'
    ) as HTMLInputElement | null;
    assert.ok(oldCodeInput);
    setInputValue(oldCodeInput, 'RPT-OLD');
    inAct(() => anonymiseButton.click());
    assert.ok(
      await settleUntil(() => anonymiseCalls.length === 1 && retentionReads === 2),
      'anonymise must send the confirmation code and refresh the list'
    );
    assert.deepEqual(anonymiseCalls[0], ['hr-rpt-ret-old', 'RPT-OLD']);
    assert.match(tree.container.textContent || '', /RPT-OLD was anonymised/);

    const purgeCodeInput = tree.container.querySelector(
      'input[aria-label="Confirm employee code for RPT-PURGE"]'
    ) as HTMLInputElement | null;
    assert.ok(purgeCodeInput);
    setInputValue(purgeCodeInput, 'RPT-PURGE');
    const purgeButton = tree.container.querySelector(
      'button[aria-label="Purge RPT-PURGE"]'
    ) as HTMLButtonElement | null;
    assert.ok(purgeButton, 'the purge action must render');
    inAct(() => purgeButton.click());
    assert.ok(
      await settleUntil(() => purgeCalls.length === 1 && retentionReads === 3),
      'purge must send the confirmation code and refresh the list'
    );
    assert.deepEqual(purgeCalls[0], ['hr-rpt-ret-purge', 'RPT-PURGE']);
    assert.match(tree.container.textContent || '', /RPT-PURGE was purged/);

    refuseAnonymise = true;
    const retryInput = tree.container.querySelector(
      'input[aria-label="Confirm employee code for RPT-OLD"]'
    ) as HTMLInputElement | null;
    const retryButton = tree.container.querySelector(
      'button[aria-label="Anonymise RPT-OLD"]'
    ) as HTMLButtonElement | null;
    assert.ok(retryInput && retryButton);
    setInputValue(retryInput, 'RPT-OLD');
    inAct(() => retryButton.click());
    assert.ok(
      await settleUntil(() =>
        (tree.container.textContent || '').includes('Active employees cannot be anonymised or purged.')
      ),
      'an active-staff refusal from the API must be readable on screen'
    );
    assert.equal(anonymiseCalls.length, 2);
  } finally {
    tree.unmount();
    restoreApi();
    applyEffectivePermissions(null);
  }
});
