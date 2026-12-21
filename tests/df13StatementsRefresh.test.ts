/**
 * DF-13 — the finance landing screen follows its live tab and avoids hidden
 * polling.
 *
 * The screen is keep-mounted and pre-mounted at workspace start. Its
 * posted-ledger reads run once while hidden (the prewarm that calculates the
 * dashboard before the first visit), then skip while hidden and re-run when a
 * register refresh, the Retry action or re-activation bumps its keys. The
 * source pin covers the fetch shape that keeps an open dashboard current
 * without polling a hidden tab.
 *
 * PROVES (source pin — the screen fetches through ESM API methods and there is
 * no behavioural harness for the full dashboard; see A6):
 *   1. The screen knows whether its keep-mounted tab is visible.
 *   2. The load effect runs one prewarm read while hidden (retrying if the
 *      workspace settles mid-read), skips later hidden reads, and reuses
 *      that read on first activation.
 *   3. Re-activation/Retry/refresh keys are in the effect dependencies.
 *   4. The independent posted-ledger reads are loaded as one batch.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('DF-13: finance dashboard prewarms once, skips later hidden reads and follows activation/refresh', () => {
  const source = fs.readFileSync(
    path.resolve('client/src/features/finance/FinanceDashboard.tsx'),
    'utf8'
  );

  assert.ok(
    source.includes("useTabActive('financial-statements')"),
    'the screen must know whether its keep-mounted tab is visible'
  );
  assert.ok(
    /if \(!scope\.allowed\) return;\s*\n\s*const prewarm = !prewarmedRef\.current;\s*\n\s*if \(!isActive && !prewarm\) return;/.test(source),
    'the posted-ledger batch must prewarm once while hidden, then skip while the tab is hidden'
  );
  assert.ok(
    source.includes('prewarmedRef.current = true;'),
    'the prewarm must be recorded so hidden tabs do not poll the ledger'
  );
  assert.match(
    source,
    /let finished = false;/,
    'the prewarm must track whether it finished before a dependency change cancels it'
  );
  assert.ok(
    source.includes('if (!finished) prewarmedRef.current = false;'),
    'a cancelled prewarm must be allowed to retry while the workspace settles'
  );
  assert.ok(
    source.includes("usePrewarmLifecycle(\n    'financial-statements',\n    refreshToken\n  )"),
    'the prewarm lifecycle must drive first-open recovery and refresh tokens'
  );
  assert.ok(
    source.includes('markLoaded(loadToken);') && source.includes('markFailed();'),
    'the batch must report its outcome so a failed prewarm retries on first open'
  );
  const postedLedger = source.slice(
    source.indexOf('const prewarm = !prewarmedRef.current;'),
    source.indexOf('if (!isActive || !comparisonRequested')
  );
  const deps = postedLedger.match(/exhaustive-deps\s*\}, \[([\s\S]*?)\]\);/);
  assert.ok(deps, 'the posted-ledger load effect must keep its dependency list');
  assert.match(
    deps[1],
    /activationKey,\s*reloadKey,\s*revalidateKey,/,
    'activation, retry and prewarm-revalidation keys must re-run the batch'
  );
  assert.ok(
    source.includes('if (scopeChanged) setData(null);'),
    'a same-scope background refresh must keep the prewarmed figures visible'
  );
  assert.equal(
    /\bisActive\b/.test(deps[1]),
    false,
    'the prewarm read must be the first activation read (activationKey drives it, not an isActive dep)'
  );
  assert.ok(
    source.includes('Promise.allSettled('),
    'the independent posted-ledger reads must be batched'
  );
  for (const call of [
    'api.getProfitAndLoss(',
    'api.getBalanceSheet(',
    'api.getCashFlow(',
    'api.getCashBook(',
    'api.getAging(',
  ]) {
    assert.ok(source.includes(call), `${call} must remain part of the dashboard read`);
  }

  // Branch comparison reuses the same posted-ledger reads per branch, while
  // the drilldowns fetch the exact journal lines behind a KPI/control.
  assert.ok(source.includes('FinanceBranchComparison'), 'the branch-comparison mode must remain wired');
  assert.ok(source.includes("view === 'comparison'"), 'the comparison view must remain selectable');
  assert.ok(source.includes('LedgerDrilldownDialog'), 'KPI/control drill-through must remain wired');
  assert.ok(source.includes('window.print()'), 'the print action must remain available');
  assert.ok(source.includes('exportToCSV('), 'the CSV export action must remain available');

  // The dialog owns the line reads, so pin that surface where it lives.
  const drilldown = fs.readFileSync(
    path.resolve('client/src/components/accounting/LedgerDrilldownDialog.tsx'),
    'utf8'
  );
  assert.ok(
    drilldown.includes('api.getStatementGroupLines('),
    'statement drill-through must read posted group lines'
  );
  assert.ok(
    drilldown.includes('api.getTrialBalanceAccountLines('),
    'account/control drill-through must read posted account lines'
  );
});
