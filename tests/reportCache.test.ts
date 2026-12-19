/**
 * Short-lived report response cache (Phase 1).
 *
 * PROVES:
 *  1. Only report GET endpoints are cached; ordinary lists (/api/products)
 *     keep the old in-flight-only behaviour.
 *  2. A second GET to a report endpoint within the TTL makes zero network
 *     calls and returns the cached body.
 *  3. User / branch / fiscal-year scope changes do not reuse another scope's
 *     cached report.
 *  4. Any successful data mutation clears the cache, so the next report GET
 *     refetches fresh data.
 *  5. UI preference writes (activeTab/theme and overview card order) do not
 *     clear the cache or bump its generation.
 *  6. Manual Refresh controls clear the cache before reloading, so Refresh
 *     always reads fresh figures.
 *  7. The generation guard rejects an in-flight response that started before
 *     an invalidation.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

(globalThis as any).window = { dispatchEvent: () => true };
(globalThis as any).CustomEvent = class {
  type: string;
  detail: any;
  constructor(type: string, init?: { detail?: any }) {
    this.type = type;
    this.detail = init?.detail;
  }
};

const realFetch = globalThis.fetch;
const { fetchJson, setFiscalYearContext, setUserContext, setActiveBranchContext } = await import(
  '../client/src/services/api/http'
);
const {
  isReportEndpoint,
  getCachedReport,
  setCachedReport,
  invalidateReportCache,
  getReportCacheGeneration,
  isUiPreferenceWrite,
  reportCacheSize,
} = await import('../client/src/utils/reportCache');

let calls: string[] = [];

function installFetch() {
  calls = [];
  globalThis.fetch = ((input: any) => {
    const url = String(input);
    calls.push(url);
    return Promise.resolve(
      new Response(JSON.stringify({ url, n: calls.length }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
  }) as any;
}

describe('report response cache', () => {
  beforeEach(() => {
    installFetch();
    invalidateReportCache();
    setUserContext({ id: 'u1', role: 'ACCOUNTANT', branchId: 'B1' } as any);
    setActiveBranchContext('B1');
    setFiscalYearContext('FY-1');
  });

  test('report endpoint allowlist excludes ordinary lists and auth/bootstrap', () => {
    assert.equal(isReportEndpoint('/api/accounting/statements/trial-balance?from=2025-07-01'), true);
    assert.equal(isReportEndpoint('/api/reports/financial-summary?branchId=B1'), true);
    assert.equal(isReportEndpoint('/api/hr/reports/workforce?branchId=B1'), true);
    assert.equal(isReportEndpoint('/api/stock-valuation/register?branchId=B1'), true);
    assert.equal(isReportEndpoint('/api/transaction-logs?page=1&pageSize=8'), true);
    assert.equal(isReportEndpoint('/api/products'), false);
    assert.equal(isReportEndpoint('/api/bootstrap'), false);
    assert.equal(isReportEndpoint('/api/auth/login'), false);
    assert.equal(isReportEndpoint('/api/accounting/accounts'), true);
  });

  test('a report GET inside the TTL makes zero network calls', async () => {
    const first = await fetchJson<{ n: number }>('/api/accounting/statements/trial-balance?from=2025-07-01');
    const second = await fetchJson<{ n: number }>('/api/accounting/statements/trial-balance?from=2025-07-01');
    assert.equal(calls.length, 1, 'second report GET must be served from cache');
    assert.deepEqual(second, first);
  });

  test('ordinary list GETs are not cached and still refetch after settling', async () => {
    await fetchJson('/api/products?r=1');
    await fetchJson('/api/products?r=1');
    assert.equal(calls.length, 2, 'non-report GET must keep the in-flight-only contract');
  });

  test('query, branch, fiscal-year and user scope do not share a cached body', async () => {
    await fetchJson('/api/accounting/statements/profit-and-loss?from=2025-07-01');
    await fetchJson('/api/accounting/statements/profit-and-loss?from=2025-08-01');
    assert.equal(calls.length, 2, 'different query string must miss');

    setFiscalYearContext('FY-2');
    await fetchJson('/api/accounting/statements/profit-and-loss?from=2025-07-01');
    assert.equal(calls.length, 3, 'fiscal-year change must miss');

    setActiveBranchContext('B2');
    await fetchJson('/api/accounting/statements/profit-and-loss?from=2025-07-01');
    assert.equal(calls.length, 4, 'active branch change must miss');

    setUserContext({ id: 'u2', role: 'ACCOUNTANT', branchId: 'B1' } as any);
    await fetchJson('/api/accounting/statements/profit-and-loss?from=2025-07-01');
    assert.equal(calls.length, 5, 'user change must miss');
  });

  test('a successful mutation clears cached reports', async () => {
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    assert.equal(calls.length, 1);
    // cache hit before the mutation
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    assert.equal(calls.length, 1);

    await fetchJson('/api/accounting/journals', { method: 'POST', body: '{}' });
    assert.equal(calls.length, 2, 'mutation request');
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    assert.equal(calls.length, 3, 'mutation must force a fresh report GET');
  });

  test('UI preference writes keep cached reports', async () => {
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    assert.equal(calls.length, 1, 'report GET is cached before the preference write');

    const generation = getReportCacheGeneration();
    await fetchJson('/api/preferences', {
      method: 'PUT',
      body: JSON.stringify({ activeTab: 'dashboard' }),
    });
    assert.equal(calls.length, 2, 'preference PUT is the second request');
    assert.equal(
      getReportCacheGeneration(),
      generation,
      'a UI preference write must not bump the cache generation'
    );
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    assert.equal(calls.length, 2, 'activeTab preference write must leave the cached report usable');

    await fetchJson('/api/company-overview/card-order', { method: 'PUT', body: '{}' });
    assert.equal(calls.length, 3, 'card-order PUT is the third request');
    await fetchJson('/api/accounting/statements/balance-sheet?to=2026-03-31');
    assert.equal(calls.length, 3, 'card-order preference write must leave the cached report usable');

    assert.equal(isUiPreferenceWrite('/api/preferences'), true);
    assert.equal(isUiPreferenceWrite('/api/company-overview/card-order'), true);
    assert.equal(isUiPreferenceWrite('/api/accounting/journals'), false);
    assert.equal(isUiPreferenceWrite('/api/preferences/bulk'), false);
  });

  test('manual Refresh controls clear cached reports before reloading', async () => {
    const reportUrl = '/api/accounting/statements/balance-sheet?manual-refresh=1';
    await fetchJson(reportUrl);
    await fetchJson(reportUrl);
    assert.equal(calls.length, 1, 'report GET is cached before the manual refresh');

    invalidateReportCache();
    await fetchJson(reportUrl);
    assert.equal(calls.length, 2, 'manual refresh invalidation must force a fresh GET');

    const manualRefreshFiles = [
      'client/src/components/accounting/AccountingRegisterShell.tsx',
      'client/src/components/accounting/BankReconciliationPanel.tsx',
      'client/src/components/accounting/WalletReconciliationPanel.tsx',
      'client/src/components/accounting/LenderTdsWorklist.tsx',
      'client/src/features/finance/DailyCashClose.tsx',
      'client/src/features/finance/SubledgersManagement.tsx',
      'client/src/features/finance/VatReturn.tsx',
      'client/src/features/finance/RecurringCloseRegister.tsx',
      'client/src/features/finance/LendersManagement.tsx',
      'client/src/features/finance/PartyReconciliationRegister.tsx',
      'client/src/features/finance/DayBookRegister.tsx',
      'client/src/features/finance/VoucherEntries.tsx',
      'client/src/features/hr/HrReports.tsx',
    ];
    for (const rel of manualRefreshFiles) {
      const source = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.ok(
        source.includes("import { invalidateReportCache } from '../../utils/reportCache';"),
        `${rel} must import report-cache invalidation for manual Refresh`
      );
      assert.match(
        source,
        /invalidateReportCache\(\)/,
        `${rel} must clear the report cache on manual Refresh`
      );
    }

    const shell = fs.readFileSync(
      path.resolve('client/src/components/accounting/AccountingRegisterShell.tsx'),
      'utf8'
    );
    assert.match(
      shell,
      /invalidateReportCache\(\);\s*onRefresh\(\);/,
      'the shared Refresh button must clear the cache before calling onRefresh'
    );
  });

  test('direct cache API respects TTL and generation guard', () => {
    invalidateReportCache();
    const gen = getReportCacheGeneration();
    setCachedReport('k', { value: 1 }, 50, gen, 1000);
    assert.deepEqual(getCachedReport('k', 1020), { hit: true, value: { value: 1 } });
    assert.deepEqual(getCachedReport('k', 1051), { hit: false });

    // An in-flight response that began before an invalidation must not cache.
    setCachedReport('stale', { value: 2 }, 50, gen, 1000);
    invalidateReportCache();
    setCachedReport('stale-after', { value: 3 }, 50, gen, 1000);
    assert.deepEqual(getCachedReport('stale-after', 1001), { hit: false });
    assert.equal(reportCacheSize(), 0);
  });

  test('reportCache: false bypasses the cache', async () => {
    await fetchJson('/api/accounting/statements/trial-balance?bypass=1', undefined, { reportCache: false });
    await fetchJson('/api/accounting/statements/trial-balance?bypass=1', undefined, { reportCache: false });
    assert.equal(calls.length, 2);
  });
});

process.on('exit', () => {
  globalThis.fetch = realFetch;
});
