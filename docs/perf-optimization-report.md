# Performance optimization report (2026-12-19)

Base: branch `main`, commit `e860cd2`, WSL repo `/home/clientadmin/isp-live`.
Master plan: `docs/perf-optimization-master-plan.md`.
Status: implemented and verified locally; NOT committed (no commit/push requested).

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
- Added `tests/reportCache.test.ts` (7 tests). Existing `tests/apiDedup.test.ts` and `tests/registerRefreshDomains.test.ts` were not weakened and still pass.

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
- `GET /api/accounting/statements/branch-comparison`: consolidated Finance Dashboard endpoint (gl-view permission, resolved branch scope, one statement window) returning every scoped branch's posted P&L and Balance Sheet plus per-branch partial error strings. Each row is built by the same service functions as the standalone endpoints; branch builds use bounded concurrency 4. Client API `getBranchComparison` and `FinanceDashboard.tsx` now use it.

### Phase 4 — Index migration (not applied to the development database)
- Added `scripts/migrations/0105_perf_report_indexes.sql` and mirrored the same indexes in `scripts/schema.sql`:
  - `gl_journal_lines (branch_id, journal_date_ad)`
  - `gl_subledger_entries (account_id, branch_id, entry_date_ad)`
  - `sales_invoices (branch_id, invoice_date_ad)`
  - `sales_invoices (fiscal_year_id) WHERE fiscal_year_id IS NOT NULL`
  - `stock_operations (branch_id, date_ad)`
  - `serial_log (branch_id, status)`
  - `transaction_logs (product_id, branch_id, timestamp_ad)`
- Used plain `CREATE INDEX IF NOT EXISTS` (not `CONCURRENTLY`) because the migration runner records each migration inside a transaction, matching existing migration convention. Index write overhead and before/after EXPLAIN: not measured.

## 2. Measured results

| Metric | Before (HEAD build) | After | Source |
|---|---:|---:|---|
| Startup chunks | 65 | 56 | `node scripts/check_bundle_budget.mjs` |
| Entry chunk gzip | 9.3 kB | 9.1 kB | same |
| Startup total gzip | 233.3 kB | 203.8 kB | same |
| Startup budget | 235 kB (binary, 240,640 B) | PASS | same |
| On-demand chunks | 97 | 105 | same |

Startup reduction: 29.5 kB gzip displayed, 9 fewer startup chunks. Budget script uses `* 1024` (binary kB).

Not measured:
- First-load and switch-back network counts in a running browser (no authenticated browser session started): not measured.
- Finance Dashboard / Stock Valuation request latency: not measured.
- EXPLAIN (ANALYZE, BUFFERS) before/after and index write overhead: not measured (the audit identified the query shapes; no benchmark was run).
- Read-model parity (`gl_period_balances`, `gl_party_period_balances`, `branch_stock_balances`): not run; these read models were NOT wired.

## 3. Verification run

All commands run from `/root/isp-live`.

| Check | Result |
|---|---|
| `npx tsc --noEmit` | PASS (0 errors) |
| `npm run build` | PASS |
| `node scripts/check_bundle_budget.mjs` | PASS: 56 chunks, entry 9.1 kB, total 203.8 kB / 235 kB |
| `npm run check:no-inline-sql` | PASS: no raw SQL in 80 controllers |
| `node --import tsx --test tests/reportCache.test.ts` | PASS: 7/7 |
| `node --import tsx --test tests/apiDedup.test.ts` | PASS: 4/4 |
| `node --import tsx --test tests/registerRefreshDomains.test.ts` | PASS: 48/48 |
| `tests/accountingStatements.api.test.ts` (real HTTP + PostgreSQL test DB) | PASS: 19/19 (includes branch-comparison parity/scope test) |
| `tests/scale2ClientRegisterPaging.test.ts` | PASS: 4/4 (includes hidden-pager deferral test) |
| `tests/df13StatementsRefresh.test.ts` | PASS: 1/1 |
| `tests/navTabKeyGuard.test.ts` | PASS: 2/2 (literal keys match screenRoutes; ReturnsRegister 4/4 and StockOperations 10/10 routes covered; activeTab props match route keys) |
| `tests/appShellRenderCount.test.ts` | PASS: 6/6 (lazy overlays awaited inside `act()`) |
| `tests/screenPreload.test.ts` | PASS: 3/3 (all lazy routes including the four new ones have preloaders) |
| `tests/reportCache.test.ts` + `tests/registerRefreshDomains.test.ts` + `tests/df13StatementsRefresh.test.ts` combined run | PASS: 56/56 |
| `tests/analysis.api.test.ts` (real HTTP + throwaway PostgreSQL) | PASS: 8/8 |
| Guards: `schemaSource.parity`, `schema.drift.guard`, `schemaMigrations`, `docsTruth.guard`, `docsCounts.guard`, `appRouteRegistry`, `appRouteTree`, `globalSearchContract`, `profileEditReseed` | PASS: 50/50 |
| `npm run docs:sync-tests -- 3567` | PASS: 5 current-state claims set to 3567 |
| `npm run shards:build` + `npm run check:shard-plan` | PASS: 464 files, 5719.8 s measured plan |

`schemaMigrations.test.ts` replayed the numbered migrations (including 0105) against its throwaway database. No migration was applied to the development/production database.

Tests added/updated:
- Added `tests/reportCache.test.ts` (7 tests) for allowlist, TTL hit, scope separation, mutation invalidation, TTL/generation guard and opt-out.
- Added branch-comparison test in `tests/accountingStatements.api.test.ts` (row parity with standalone P&L/Balance Sheet, branch scope, permission and reversed-date checks); measured duration updated to 42,629 ms.
- Added hidden-pager deferral test in `tests/scale2ClientRegisterPaging.test.ts` (no fetch while hidden, pending refresh/query applied once on activation, no refetch with unchanged keys); measured duration updated to 3,298 ms.
- Added `tests/navTabKeyGuard.test.ts` (2 tests, measured 666 ms): every literal key passed to `useAnyTabActive`/`useDeferredKey` must be a `screenRoute` key; every route rendering a hooked screen must be covered by its literal key list (with explicit 4-route ReturnsRegister and 10-route StockOperations assertions); route-provided `activeTab` hooks must receive a matching `activeTab` prop. A revert proof (typo in `CustomersManagement`'s key) made the test fail, then was restored.
- Added its measured duration (264 ms) for `tests/reportCache.test.ts` and the 666 ms entry for `tests/navTabKeyGuard.test.ts`, then rebuilt `scripts/testShardPlan.json` because `check:shard-plan` requires every test file in the plan.
- Updated current-state test-count claims in `README.md`, `handoff.md`, `SESSION_NOTES.md` to 3567 per repo guard.
- No existing test expectation was weakened or deleted; `registerRefreshDomains.test.ts` only added the new `getBranchComparison` call to the Finance Dashboard allowed API list.

## 4. Chart of Accounts pre-calculation (answer)
- Pre-calculated and used: `gl_period_balances` for exact whole-month windows; `fiscal_year_balances` for closed full fiscal-year windows; `fiscal_year_opening_stock` for prior-year/opening stock valuation.
- Pre-calculated but not wired to server callers before this change: `gl_party_period_balances` (aging still reads raw `gl_subledger_entries` and allocates FIFO in Node) and `branch_stock_balances` (stock reads still use `inventory_stock`/`transaction_logs`). They remain unwired after this change because parity proof was not run.
- Computed per request: P&L, Balance Sheet, Trial Balance totals/groupings, Cash Flow, Cash Book, aging FIFO, stock valuation/movement and transaction-log CTEs, financial summary and HR/analysis aggregates. No materialized views exist.
- Changed in this mission: backend statement/analysis queries now run independent reads concurrently; branch matrices run the same per-branch reads with bounded concurrency; no accounting formula or definition changed.

## 5. Skipped / follow-ups (not hidden)
1. Hidden KeepMounted screens: SSE refresh keys are now held while hidden for the wired pager and custom-effect screens, and pending keys load once on activation. Browser network counts confirming this were NOT measured; screens that listen to a non-refresh mechanism were left unchanged.
2. Server response cache for financial summary/statements (short TTL in memory/Redis with write-path invalidation): NOT implemented. Reason: no safe cross-worker invalidation proof in this pass; financial correctness outranks speed.
3. Read-model wiring (`gl_party_period_balances`, `branch_stock_balances`, partial `gl_period_balances`): NOT started. It needs Phase 0 parity tests first; no parity test was written/run.
4. Consolidated Finance Dashboard branch comparison: single endpoint ADDED and wired (one HTTP request instead of 2 x branches). It still builds per-branch statements with bounded concurrency; a single SQL GROUP BY query remains a follow-up if row counts grow.
5. Nested conditional tabs that unmount and lose state (`StockOperations` switch, invoice/PO internal tabs, Attendance/Leave): NOT changed.
6. Node-side FIFO aging, 15 deferred bootstrap slice requests, Stock Valuation/Reorder/Damaged client-side matrix rework: remain follow-ups from the audit.
7. Exact network counts and latency benchmarks: not measured; run against a running app with authenticated data before claiming runtime speedups.

## 6. Risks
- Report cache TTL is 30 s per browser tab (memory only). A change from another worker/device arrives through SSE invalidation or within 30 s after a manual reload; mutations in the same tab clear it immediately.
- Cache allowlist includes all GETs under `/api/accounting` and `/api/reports`; if any such GET has server-side side effects, caching it would be unsafe (none were found in the audited read paths).
- Cached responses depend on user/role/branch/fiscal-year identity; direct manual mutation of global context setters clears the cache. `Authorization` token change clears it too.
- AppShell overlays now mount on open, so their first open waits for the lazy chunk; direct component tests still pass.
- Bounded branch-matrix concurrency uses up to 4 pool queries at once; on a single transaction client the driver queues them, so no parallel speedup applies in that path.
- New indexes add write cost on hot `transaction_logs`, `gl_journal_lines`, `gl_subledger_entries` and `serial_log` tables. EXPLAIN verification was not run, so drop any index that does not help after measuring on a copy.
- Hidden-tab deferral is client-side only and has not been exercised in a browser. `useDeferredKey` updates refs during render; behavior is covered by the pager test and source guards, not by an end-to-end UI render.
- Branch comparison now depends on the new route; older cached client bundles will keep calling the per-branch endpoints, which are unchanged and still pass their tests.
