# Performance optimization report (2026-12-19)

Base: branch `main`, commit `e860cd2`, WSL repo `/home/clientadmin/isp-live`.
Master plan: `docs/perf-optimization-master-plan.md`.
Status: PR #88 and PR #89 are merged. Follow-up completion work (browser counts, browser server-cache check, EXPLAIN/write checks, read-model decision, server response cache, grouped branch-comparison SQL, and report updates) is verified locally and uncommitted (no commit/push requested).

## 1. What changed

### Phase 1 — Client report cache and refetch control
- Added `client/src/utils/reportCache.ts`:
  - In-memory TTL response cache for report GET endpoints only (default 30 s).
  - Endpoint allowlist: `/api/accounting*`, `/api/reports*`, `/api/hr/reports*`, stock valuation/movement/damaged/audit, transaction logs, fixed-assets overview, shipments overview, serial/consumables register, `/api/analysis*`.
  - Cache key includes full URL/query, user id, role, branch context, active branch and fiscal year.
  - Any non-GET mutation, SSE domain burst, `refreshAllData`, logout/token change, user switch, branch switch, or fiscal-year switch clears the cache. A generation guard prevents an in-flight pre-mutation GET from repopulating the cache.
- `client/src/services/api/http.ts`: integrated cache, added `reportCache?: boolean | number` config, mutation invalidation, scope-change clearing, generation guard. Existing in-flight GET dedup is unchanged.
- `client/src/App.tsx`: `refreshAllData` calls `invalidateReportCache()`.
- `client/src/hooks/useSyncStream.ts`: every SSE burst invalidates the report cache before targeted/full refresh.
- `client/src/features/finance/FinanceDashboard.tsx`: comparison data is fetched once per scope when Comparison is first opened; removed `view` from the fetch effect deps so toggling Overview <-> Comparison does not refetch 2 x branches requests. The comparison now calls one consolidated endpoint instead of 2 x branches calls.
- Hidden-screen gating: `useKeysetPager` gained an `active` option that holds pending `resetKey`/`refreshKey` changes while a keep-mounted tab is hidden and re-reads once on activation (unchanged keys do not refetch). `KeepMounted.tsx` exports `useAnyTabActive` and `useDeferredKey`; `StockOperations` and the SSE/refresh-token screens (`Dashboard`, `VatRegister`, `FixedAssetRegister`, `DepreciationRegister`, `CustomerMasterDirectory`, `CustomersManagement`, `ApprovalWorkflowCenter`, `AssetDeployments`, `Shipments`, `CustomerLedger`, `VendorLedger`, `FiscalYearClosingWizard`) hold refresh counters while hidden. Existing pager screens pass their nav-tab active state. `registerRefreshDomains.test.ts` only had `getBranchComparison` added to the Finance Dashboard API surface pin.
- Added `tests/reportCache.test.ts` (7 tests; 9 after PR #89). Existing `tests/apiDedup.test.ts` and `tests/registerRefreshDomains.test.ts` were not weakened and still pass.

### Phase 2 — Client loops and lazy startup
- `client/src/features/dashboard/Dashboard.tsx`:
  - Added `productsById` Map; replaced `products.find()` inside valuation reduce and branch/stock loops (total valuation is now O(stock), not O(stock x products)).
  - Memoized allowed branches, filtered stock, total stock valuation, consolidated low-stock list, special-tracked categories and special-products filter.
- `client/src/features/inventory/StockMovementLedger.tsx`:
  - Added product maps by id and SKU and a shared lookup for log filtering/export; replaced per-row `products.find()`.
- `client/src/components/layout/AppShell.tsx`: `BarcodeScannerModal`, `GlobalSearchModal`, `NotificationCenter` and `ProfileSwitchModal` are `React.lazy`, wrapped in `Suspense`, and mounted only while open. The shell render-count tests now await the lazy overlay chunk inside `act()` before asserting open/close and focus behavior.
- `client/src/routes/lazyScreens.ts` + `client/src/routes/screenRoutes.tsx`: lazy-loaded `ReceiveInboundWarehouse`, `SuppliersManagement`, `BranchesManagement`, `LoginLocks`. Only `Dashboard` stays a static route screen. Added preloaders for these lazy routes in `client/src/screenPreload.ts` so saved-tab boot preloading and the `screenPreload` guard stay aligned.

### Phase 3 — Backend parallelization
- `server/src/services/accountingStatements.service.ts`:
  - `resolveStatementWindow`: closed-year snapshot and period-aligned checks run with `Promise.all`.
  - `buildTrialBalance`: account balances, controls and chart groups run together.
  - `buildProfitAndLoss`, `buildBalanceSheet`, `buildBalanceSheetMovement`: balances and chart groups run together.
  - Branch P&L and Balance Sheet matrices: per-branch statements are built with a bounded concurrency helper (cap 4) and merged in the original branch order so rounding/order stay identical.
- `server/src/controllers/analysis.controller.ts`: main and comparison queries are issued together.
- `server/src/controllers/accounting.controller.ts`: fiscal-year snapshot header and row list run together.
- `GET /api/accounting/statements/branch-comparison`: consolidated Finance Dashboard endpoint (gl-view permission, resolved branch scope, one statement window) returning every scoped branch's posted P&L and Balance Sheet plus per-branch partial error strings. Balances are read once per statement with grouped branch SQL (`ACCOUNT_BALANCE_ROWS_BY_BRANCH_SQL`, `PERIOD_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL`, `FISCAL_YEAR_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL`) and each branch row uses the same pure P&L/Balance Sheet builders; the per-branch bounded path remains as failure fallback for partial errors. Client API `getBranchComparison` and `FinanceDashboard.tsx` now use it.
- Added `server/src/state/reportResponseCache.ts`: 15 s server response cache (max 500 entries) for `/api/reports/financial-summary`, `/api/reports/financial-summaries`, and statement JSON routes (print/export excluded). Key = shared state version + user id/email/role/branch/allowed branches/API key + optional `x-date-mode` + original URL. `stateVersion.ts` clears the local map on successful non-GET writes and advances the shared Redis version. Disabled under `NODE_ENV=test` unless `REPORT_RESPONSE_CACHE_TESTS=1`; `REPORT_RESPONSE_CACHE=off` disables it.

### Phase 4 — Index migration (not applied to the development database)
- Added `scripts/migrations/0105_perf_report_indexes.sql` and mirrored the same indexes in `scripts/schema.sql`:
  - `gl_journal_lines (branch_id, journal_date_ad)`
  - `gl_subledger_entries (account_id, branch_id, entry_date_ad)`
  - `sales_invoices (branch_id, invoice_date_ad)`
  - `sales_invoices (fiscal_year_id) WHERE fiscal_year_id IS NOT NULL`
  - `stock_operations (branch_id, date_ad)`
  - `serial_log (branch_id, status)`
  - `transaction_logs (product_id, branch_id, timestamp_ad)`
- Used plain `CREATE INDEX IF NOT EXISTS` (not `CONCURRENTLY`) because the migration runner records each migration inside a transaction, matching existing migration convention. EXPLAIN and write overhead were checked on a throwaway demo copy; see section 2.

## 2. Measured results

| Metric | Before (HEAD build) | After | Source |
|---|---:|---:|---|
| Startup chunks | 65 | 56 | `node scripts/check_bundle_budget.mjs` |
| Entry chunk gzip | 9.3 kB | 9.1 kB | same |
| Startup total gzip | 233.3 kB | 203.8 kB | same |
| Startup budget | 235 kB (binary, 240,640 B) | PASS | same |
| On-demand chunks | 97 | 105 | same |

Startup reduction: 29.5 kB gzip displayed, 9 fewer startup chunks. Budget script uses `* 1024` (binary kB).

### Authenticated browser measurements
Run on the PR #89 production build with headless Chrome, local PostgreSQL/Redis, fresh client report cache per tab, and restored UI preference (`accounting-chart` / `BS` / `light`). Taken before the 3.7 server response cache was added.

| Action | Report GETs | Total report time | Ready |
|---|---:|---:|---:|
| Dashboard first open | 3 | 245 ms | 262 ms |
| Dashboard switch-back | 0 | 0 ms | 117 ms |
| Company Overview first open | 7 | 2,152 ms | 1,371 ms |
| Company Overview switch-back | 0 | 0 ms | 91 ms |
| Finance Dashboard first open | 9 | 2,924 ms | 1,346 ms |
| Finance Dashboard switch-back | 0 | 0 ms | 254 ms |

- Header Refresh while Finance was active: 8 active Finance report GETs plus `/api/shipments/overview`; hidden Dashboard made 0 `/api/transaction-logs` requests. Dashboard activation afterward made 3 GETs (282 ms total, 181 ms ready).
- Header Refresh while Company Overview was active: only `/api/shipments/overview`; hidden Finance made 0 endpoint requests. Finance activation afterward made 8 GETs (3,490 ms total, 856 ms ready).
- Server cache browser check after 3.7 (same production build, headless Chrome): Finance Dashboard Header Refresh after >15 s TTL expiry made 8 Finance report GETs plus `/api/shipments/overview`; the 5 requests on cached statement routes returned `X-Report-Cache: hit` on an immediate second Refresh (5/5). Cached-route time fell from 1,632 ms to 211 ms; total 9-entry report time fell from 3,136 ms to 1,138 ms.

### EXPLAIN, write overhead, and read-model parity
- Throwaway DB `inventory_perf_explain` (copied from demo, dropped after; migration not applied): rows `gl_journal_lines` 374, `gl_subledger_entries` 143, `sales_invoices` 72, `stock_operations` 16, `serial_log` 84, `transaction_logs` 160. New indexes across 25 partitions total about 1.97 MB (`gl_journal_lines` ~320 kB, subledger ~320 kB, sales branch/date ~304 kB, sales `fiscal_year_id` ~304 kB, serial ~208 kB, stock ops ~216 kB, transaction logs ~296 kB).
- Default planner used `Seq Scan` on all 7 query shapes with and without the new indexes at this tiny size. With `enable_seqscan=off`, it chose the new GL branch/date index, new sales branch/date and fiscal-year indexes, and new transaction-log product/branch/time index; without them the sales fiscal-year shape fell back to `Seq Scan`.
- Single-row write medians (rolled back, 15 runs, with new indexes vs without): `transaction_logs` UPDATE 0.379 vs 0.387 ms; `serial_log` UPDATE 0.477 vs 0.566 ms; `gl_journal_lines` INSERT 2.689 vs 2.018 ms (append-only trigger blocks UPDATE; insert clone used). Demo tables are tiny; these are not production predictions.
- Read-model parity tests `tests/readModels.test.ts` + `tests/glPeriodBalances.test.ts`: 22/22 pass on throwaway PostgreSQL. Read-only dev DB: `branch_stock_balances` matched `inventory_stock` 80/80 rows, 0 quantity mismatches, 0 missing rows (no nonzero damaged/reserved/incoming in demo); `gl_party_period_balances` had 134 rows / 114 party keys against 143 subledger entries.

Not measured / limits:
- Production-volume EXPLAIN and index benefit: not measured (demo rows are too small).
- Browser proof of hidden-tab deferral on screens other than Dashboard, Company Overview, and Finance Dashboard: not measured.
- Browser hit rate of the 3.7 server response cache: measured at 5/5 cached statement requests on an immediate second Finance Refresh (see above); invalidation is covered by 5 targeted tests in `tests/sharedState.test.ts`.

## 3. Verification run

All commands run from `/root/isp-live`.

| Check | Result |
|---|---|
| `npx tsc --noEmit` | PASS (0 errors) |
| `npm run build` | PASS |
| `node scripts/check_bundle_budget.mjs` | PASS: 56 chunks, entry 9.1 kB, total 203.9 kB / 235 kB |
| `npm run check:no-inline-sql` | PASS: no raw SQL in 80 controllers |
| `node --import tsx --test tests/reportCache.test.ts` | PASS: 9/9 after PR #89 (7 in the original pass) |
| `node --import tsx --test tests/apiDedup.test.ts` | PASS: 4/4 |
| `node --import tsx --test tests/registerRefreshDomains.test.ts` | PASS: 48/48 |
| `tests/accountingStatements.api.test.ts` (real HTTP + PostgreSQL test DB) | PASS: 20/20 (includes branch-comparison parity/scope test plus grouped-query count, selector, empty-branch and fallback test) |
| `tests/scale2ClientRegisterPaging.test.ts` | PASS: 4/4 (includes hidden-pager deferral test) |
| `tests/df13StatementsRefresh.test.ts` | PASS: 1/1 |
| `tests/navTabKeyGuard.test.ts` | PASS: 2/2 (literal keys match screenRoutes; ReturnsRegister 4/4 and StockOperations 10/10 routes covered; activeTab props match route keys) |
| `tests/appShellRenderCount.test.ts` | PASS: 6/6 (lazy overlays awaited inside `act()`) |
| `tests/screenPreload.test.ts` | PASS: 3/3 (all lazy routes including the four new ones have preloaders) |
| `tests/reportCache.test.ts` + `tests/registerRefreshDomains.test.ts` + `tests/df13StatementsRefresh.test.ts` combined run | PASS: 56/56 |
| `tests/analysis.api.test.ts` (real HTTP + throwaway PostgreSQL) | PASS: 8/8 |
| Guards: `schemaSource.parity`, `schema.drift.guard`, `schemaMigrations`, `docsTruth.guard`, `docsCounts.guard`, `appRouteRegistry`, `appRouteTree`, `globalSearchContract`, `profileEditReseed` | PASS: 50/50 |
| `node --import tsx --test tests/sharedState.test.ts` | PASS: 23/23 (18 existing + 5 new server response cache tests) |
| `node --import tsx --test tests/readModels.test.ts tests/glPeriodBalances.test.ts` | PASS: 22/22 (throwaway PostgreSQL) |
| `npm run docs:sync-tests -- 3576` | PASS: 5 current-state claims set to 3576 |
| `tests/transactionRetryMetrics.test.ts` (with seller warranty + stock partition API suites) | PASS: 21/21 combined; includes new 42P07 duplicate-table replay test |
| Authenticated browser server-cache check after 3.7 | PASS: immediate second Finance Refresh hit 5/5 cached statement routes; cached-route time 1,632 -> 211 ms; total report time 3,136 -> 1,138 ms |
| `npm run shards:build` + `npm run check:shard-plan` | PASS: 464 files, 5719.8 s measured plan |

`schemaMigrations.test.ts` replayed the numbered migrations (including 0105) against its throwaway database. No migration was applied to the development/production database.

Tests added/updated:
- Added `tests/reportCache.test.ts` (7 tests initially, 9 after PR #89) for allowlist, TTL hit, scope separation, mutation invalidation, TTL/generation guard and opt-out.
- Added 5 server report cache tests to `tests/sharedState.test.ts`: cache hit, write-middleware clear, shared-version invalidation without local clear, scope/query separation, and no caching of 503 responses. File passes 23/23.
- Added branch-comparison test in `tests/accountingStatements.api.test.ts` (row parity with standalone P&L/Balance Sheet, branch scope, permission and reversed-date checks), then added grouped branch SQL assertions (3 queries, period/snapshot SQL selection, empty-branch no query, per-branch fallback); file passes 20/20.
- Added hidden-pager deferral test in `tests/scale2ClientRegisterPaging.test.ts` (no fetch while hidden, pending refresh/query applied once on activation, no refetch with unchanged keys); measured duration updated to 3,298 ms.
- Added `tests/navTabKeyGuard.test.ts` (2 tests, measured 666 ms): every literal key passed to `useAnyTabActive`/`useDeferredKey` must be a `screenRoute` key; every route rendering a hooked screen must be covered by its literal key list (with explicit 4-route ReturnsRegister and 10-route StockOperations assertions); route-provided `activeTab` hooks must receive a matching `activeTab` prop. A revert proof (typo in `CustomersManagement`'s key) made the test fail, then was restored.
- Added its measured duration (264 ms) for `tests/reportCache.test.ts` and the 666 ms entry for `tests/navTabKeyGuard.test.ts`, then rebuilt `scripts/testShardPlan.json` because `check:shard-plan` requires every test file in the plan.
- Updated current-state test-count claims in `README.md`, `handoff.md`, `SESSION_NOTES.md` to 3567 per repo guard.
- No existing test expectation was weakened or deleted; `registerRefreshDomains.test.ts` only added the new `getBranchComparison` call to the Finance Dashboard allowed API list.

## 4. Chart of Accounts pre-calculation (answer)
- Pre-calculated and used: `gl_period_balances` for exact whole-month windows; `fiscal_year_balances` for closed full fiscal-year windows; `fiscal_year_opening_stock` for prior-year/opening stock valuation.
- Pre-calculated but not wired to server callers: `gl_party_period_balances` (aging still reads raw `gl_subledger_entries` and allocates FIFO in Node) and `branch_stock_balances` (stock reads still use `inventory_stock`/`transaction_logs`). Parity tests passed 22/22 and the demo check matched `inventory_stock` 80/80, but they remain unwired: the stock model lacks `damaged_qty`, `reserved_qty`, `incoming_qty`, `min_reorder_level`, `average_cost` and pre-ledger rows; the party model has no line detail for FIFO/reconciliation.
- Computed per request: P&L, Balance Sheet, Trial Balance totals/groupings, Cash Flow, Cash Book, aging FIFO, stock valuation/movement and transaction-log CTEs, financial summary and HR/analysis aggregates. No materialized views exist.
- Changed in this mission: backend statement/analysis queries now run independent reads concurrently; branch matrices run the same per-branch reads with bounded concurrency; server response cache added for financial summary and statement JSON reads (15 s TTL, shared state version invalidation); no accounting formula or definition changed.

## 5. Skipped / follow-ups (not hidden)
1. Hidden KeepMounted screens: SSE refresh keys are now held while hidden for the wired pager and custom-effect screens, and pending keys load once on activation. Browser counts proved hidden Dashboard made 0 `/api/transaction-logs` requests during Finance Refresh and hidden Finance made 0 endpoint requests during Company Overview Refresh; other screens were not individually measured in a browser. Screens that listen to a non-refresh mechanism were left unchanged.
2. Server response cache: implemented in `server/src/state/reportResponseCache.ts` for financial summary and statement JSON endpoints with 15 s TTL, max 500 entries, scope/URL/version key, local clear in `stateVersion.ts`, and Redis shared-version invalidation. Five new tests in `tests/sharedState.test.ts` prove cache hit, write-middleware clear, shared-version invalidation, scope/query separation, and no caching of failed responses (file 23/23). Browser check on the production build proved 5/5 cached statement requests hit on an immediate second Finance Refresh (cached-route time 1,632 -> 211 ms). Residual: cross-worker shared increment runs after `res.on('finish')`, so a read within one Redis round trip of a write can see the old entry; TTL bounds out-of-band edits.
3. Read-model wiring (`gl_party_period_balances`, `branch_stock_balances`): evaluated and left unwired. `tests/readModels.test.ts` + `tests/glPeriodBalances.test.ts` pass 22/22; `gl_period_balances` stays wired for whole-period windows. Wiring the other two would change behavior because of missing stock fields/pre-ledger rows and missing party line detail.
4. Consolidated Finance Dashboard branch comparison: single endpoint ADDED and wired (one HTTP request instead of 2 x branches). It now reads balances once per statement with grouped branch SQL (3 queries total) and builds each branch with the same pure builders; per-branch reads remain only as a failure fallback for partial errors.
5. Nested conditional tabs that unmount and lose state (`StockOperations` switch, invoice/PO internal tabs, Attendance/Leave): NOT changed.
6. Node-side FIFO aging, 15 deferred bootstrap slice requests, Stock Valuation/Reorder/Damaged client-side matrix rework: remain follow-ups from the audit.
7. Exact network counts and latency were measured for Dashboard, Company Overview, and Finance Dashboard on the PR #89 production build (section 2); server cache browser hit rate was measured after 3.7 (5/5 cached statement requests). Production-volume query benchmarks are still not measured.

## 6. Risks
- Client report cache TTL is 30 s per browser tab (memory only); mutations in the same tab clear it immediately. Server response cache TTL is 15 s with local clear on writes and Redis shared-version invalidation; a cross-worker read within one Redis round trip of a write can still see the old entry, and an out-of-band SQL edit can be stale until TTL expiry.
- Cache allowlist includes all GETs under `/api/accounting` and `/api/reports`; if any such GET has server-side side effects, caching it would be unsafe (none were found in the audited read paths).
- Cached responses depend on user/role/branch/fiscal-year identity; direct manual mutation of global context setters clears the cache. `Authorization` token change clears it too.
- AppShell overlays now mount on open, so their first open waits for the lazy chunk; direct component tests still pass.
- Bounded branch-matrix concurrency uses up to 4 pool queries at once; on a single transaction client the driver queues them, so no parallel speedup applies in that path.
- New indexes add write cost on hot `transaction_logs`, `gl_journal_lines`, `gl_subledger_entries` and `serial_log` tables. On the tiny throwaway demo copy, single-row medians were flat for `transaction_logs` and `serial_log`, while `gl_journal_lines` INSERT rose 2.018 -> 2.689 ms; forced-plan tests showed the new indexes are chosen, but default scans stayed `Seq Scan`. Measure on a production-size copy and drop any index that does not help.
- Hidden-tab deferral is client-side only. Browser Refresh checks covered hidden Dashboard and hidden Finance on three screens; other screens rely on the pager test and source guards, not an end-to-end browser run. `useDeferredKey` updates refs during render.
- Branch comparison now depends on the new route; older cached client bundles will keep calling the per-branch endpoints, which are unchanged and still pass their tests.
