/**
 * Hidden dashboard prewarm quietness + per-screen lifecycle wiring.
 *
 * The three Overview tabs are mounted hidden at workspace start. This test
 * mounts the real App on a non-dashboard tab and counts every dashboard read:
 * each prewarm read runs once, and the count stays unchanged after the app
 * settles, so no timer or hidden repeated fetch appears. Source pins keep the
 * three dashboards wired to the shared lifecycle hook (failed retry + stale
 * refresh) and forbid polling timers in those hidden surfaces.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import {
  installApiStubs,
  installEventSource,
  mountAppRouteTree,
  seedSession,
  settle,
  settleUntil,
} from './harness/appRouteTreeProbe';
import { clearRecentBootstrapCache } from '../client/src/utils/sessionCache';

const DASHBOARD_READS = [
  'getHrWorkforceReport',
  'getHrPayrollReport',
  'getCashFlow',
  'getAging',
  'getAccountingBudgetAlerts',
  'getAccountingBudgetVarianceUtilisation',
  'getTransactionLogs',
  'getFixedAssetOverview',
  'getProfitAndLoss',
  'getBalanceSheet',
  'getCashBook',
] as const;

test('hidden prewarmed dashboards read once and do not repeat on a timer', async () => {
  const originalUrl = window.location.href;
  const calls: Record<string, number> = {};
  const countThenFail = (name: string) => async () => {
    calls[name] = (calls[name] ?? 0) + 1;
    throw new Error('quiet-test offline');
  };
  const overrides: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    getShipmentOverview: async () => ({
      counts: {},
      total: 0,
      pending: [],
      recent: [],
      pendingCapped: false,
    }),
  };
  for (const name of DASHBOARD_READS) overrides[name] = countThenFail(name);

  clearRecentBootstrapCache();
  window.history.replaceState({}, '', '/');
  seedSession('assign-asset');
  const restoreEventSource = installEventSource();
  const restoreApi = installApiStubs(overrides);
  const tree = mountAppRouteTree();

  try {
    const prewarmed = await settleUntil(
      () =>
        (calls.getHrWorkforceReport ?? 0) >= 1 &&
        (calls.getTransactionLogs ?? 0) >= 1 &&
        (calls.getProfitAndLoss ?? 0) >= 1 &&
        (calls.getAccountingBudgetAlerts ?? 0) >= 2 &&
        (calls.getAccountingBudgetVarianceUtilisation ?? 0) >= 1,
      30
    );
    assert.ok(prewarmed, `all three hidden dashboards must prewarm: ${JSON.stringify(calls)}`);

    await settle(12);
    const expected: Record<string, number> = {
      getHrWorkforceReport: 1,
      getHrPayrollReport: 1,
      getCashFlow: 2,
      getAging: 4,
      getAccountingBudgetAlerts: 2,
      getAccountingBudgetVarianceUtilisation: 1,
      getTransactionLogs: 1,
      getFixedAssetOverview: 1,
      getProfitAndLoss: 1,
      getBalanceSheet: 1,
      getCashBook: 1,
    };
    assert.deepEqual(calls, expected, 'each hidden dashboard read must run exactly once');

    // Let any short timer fire. Hidden prewarm must stay silent.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    await settle(6);
    assert.deepEqual(calls, expected, 'hidden dashboards must not repeat reads on a timer');
  } finally {
    tree.unmount();
    window.history.replaceState(null, '', originalUrl);
    restoreApi();
    restoreEventSource();
  }
});

test('all prewarmed dashboards use the lifecycle hook and contain no polling timer', () => {
  const screens = [
    'client/src/features/dashboard/CompanyOverview.tsx',
    'client/src/features/dashboard/Dashboard.tsx',
    'client/src/features/finance/FinanceDashboard.tsx',
    'client/src/features/dashboard/DashboardBudgetAlerts.tsx',
  ];
  for (const file of screens) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /\bsetInterval\s*\(/, `${file} must not poll while hidden`);
    assert.doesNotMatch(source, /\bsetTimeout\s*\(/, `${file} must not schedule hidden repeats`);
  }

  const company = readFileSync(screens[0], 'utf8');
  assert.ok(company.includes("usePrewarmLifecycle(\n    'company-overview',\n    refreshToken\n  )"));
  assert.ok(company.includes("markLoaded(refreshToken, 'hr')"));
  assert.ok(company.includes("markLoaded(refreshToken, 'liquidity')"));
  assert.ok(company.includes("markLoaded(refreshToken, 'budget')"));
  assert.ok(company.includes("markFailed('hr')") && company.includes("markFailed('liquidity')"));
  assert.ok(company.includes("markFailed('budget')"));

  const dashboard = readFileSync(screens[1], 'utf8');
  assert.ok(dashboard.includes("usePrewarmLifecycle('dashboard', rawSseRefreshKey)"));
  assert.ok(dashboard.includes('dashboardRefreshKey'));
  assert.ok(dashboard.includes("markDashboardLoaded(loadToken, 'recent-logs')"));
  assert.ok(dashboard.includes("markDashboardFailed('recent-logs')"));
  assert.ok(dashboard.includes("markDashboardLoaded(rawSseRefreshKey, 'assets')"));
  assert.ok(dashboard.includes("markDashboardFailed('assets')"));
  assert.ok(dashboard.includes("markDashboardLoaded(token, 'budget-alerts')"));
  assert.ok(dashboard.includes("markDashboardFailed('budget-alerts')"));
  assert.doesNotMatch(dashboard, /useDeferredKey/);
});
