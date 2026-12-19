# Performance audit and fix mission — master note

Date opened: 2026-12-19
Repository: `/home/clientadmin/isp-live` (WSL), branch `main`, base commit `e860cd2`.
Status: IN PROGRESS. This file is the single source of truth for scope, decisions and progress.

## 1. Mission and rules

Goal: remove the measured and code-proven performance problems found in the read-only audit, without changing any financial figure.

Hard rules (from `AGENTS.md` and the audit):
- All SQL stays in `server/src/models/*.repo.ts` or service layer; never add inline SQL to controllers.
- Keep dual-date rules, branch scope and permission scope intact.
- No new dependencies. No push, no deploy. Do not apply a migration to a real database.
- Do not weaken or delete a guard or test. Change a test only when the contract deliberately changes, and state why.
- Financial outputs must stay byte-for-byte equal after every change that touches report data.
- After each batch: typecheck, build/bundle check for client changes, targeted tests, no-inline-SQL guard.
- Report only measured numbers. Write "not measured" when a value was not measured.
- Local host is 2 cores / 4 threads: do not run the full six-shard suite locally.

## 2. Audit findings (facts with references)

### 2.1 Heavy calculations: React vs SQL
| Area | Finding | Evidence |
|---|---|---|
| Dashboard | `totalStockValuation` uses `.reduce()` with `products.find()` inside. O(stock x products). | `client/src/features/dashboard/Dashboard.tsx:218-227` |
| Dashboard | Low-stock scan iterates products x active branches. Special-hardware list filters all products. Branch breakdown re-sums inside render. | `Dashboard.tsx:229-254`, `:292-315`, `:580-605`, `:850-880` |
| Stock Valuation | Server sends product/branch pair rows (cap 5000). Client groups, multiplies cost/selling price and totals. | `server/src/models/stockValuationRegister.repo.ts:58-114`, `server/src/controllers/stockValuationRegister.controller.ts:26`, `client/src/features/inventory/StockValuation.tsx:136-235` |
| Stock Movement Ledger | Client builds matrix for all products and runs `products.find()` per log row. 12 total reduces and export reduces. Server aggregates opening/totals. | `server/src/controllers/stockMovementRegister.controller.ts:98-111`, `client/src/features/inventory/StockMovementLedger.tsx:156-250`, `:297-306` |
| Reorder / Branch Stock / Damaged Stock | Client builds product x branch matrices from bootstrap stock and sums values. | `ReorderStockTracking.tsx:83-159`, `BranchStockTracking.tsx:48-65`, `DamagedStockTracking.tsx:306-361` |
| Finance Dashboard | 8 parallel statement calls, prior-year P&L/BS, 2 aging calls. Branch comparison calls 2 endpoints per branch. Client builds cash-month buckets. | `FinanceDashboard.tsx:434`, `:469-482`, `:533-599`, `:616-650` |
| Company Overview | 7 report HTTP reads on activation (HR workforce/payroll, cash flow, AR/AP aging, 2 budget). | `CompanyOverview.tsx:355`, `:446-449`, `:496-498`, `:544-570` |
| Server-preaggregated (good) | Bootstrap financial summary = 8 aggregate queries in Promise.all; HR reports use GROUP BY; aging allocates FIFO in Node; stock valuation/movement aggregate in SQL; statements use SQL service. | `server/src/services/financialSummary.service.ts:151-196`; `server/src/models/hrReports.repo.ts:38-47`; `server/src/services/accountingAging.service.ts:237-320` |

### 2.2 Page/tab switch recalculations
- KeepMounted keeps activated top-level screens mounted and hides them with `display:none`; state survives. `client/src/components/common/KeepMounted.tsx:80-114`.
- 59 feature files call `useActivationKey`, so effects refetch on every hidden -> visible transition. Hook: `KeepMounted.tsx:147-175`. Examples: `FinanceDashboard.tsx:434`, `CompanyOverview.tsx:355`, `HrReports.tsx:469`, `TrialBalanceRegister.tsx:52`, `AgingRegister.tsx:38`.
- Finance Dashboard comparison effect includes `view` in deps. `FinanceDashboard.tsx:533-599`.
- Nested conditional tabs unmount sub-panels: `StockOperations.tsx:551-572`, `PurchaseInvoices.tsx:806`, `:1111`, `:1129`, `PurchaseOrders.tsx:549`, `:873`, `:895`, `AttendanceLeave.tsx:1210-2009`.
- `refreshAllData` bumps all register counters and invalidates every shared store. `client/src/App.tsx:844-865`. SSE bursts also bump counters and invalidate slices: `client/src/hooks/useSyncStream.ts:143-199`. Version poll 60 s / 30 s. `useSyncStream.ts:209-238`.
- Hidden screens with `sseRefreshKey` or `registerRefresh.*` still fetch while hidden.

### 2.3 Client caching today
- Bootstrap snapshot: `localStorage`, user+branch+FY key, 2-minute TTL. `client/src/utils/sessionCache.ts:11-12`, `:164-208`; hydrate `App.tsx:803-819`.
- In-flight GET dedup only; settled GETs refetch. `client/src/services/api/http.ts:137-172`, `:266-272`.
- Shared stores: `shipmentOverviewStore`, `serialRegisterStore`, `branchStockStore`, `exchangeDeviceStore`, `procurementPendingStore`, `availableAssetsCache`. No shared report-response TTL cache exists.
- `useFixedAssetOverview` is hook-local and refetches on deps/refreshToken. `client/src/services/useFixedAssetOverview.ts:34-56`.

### 2.4 Eager vs lazy and bundle
- 97 lazy screens in `client/src/routes/lazyScreens.ts`.
- 5 static route screens: `Dashboard`, `ReceiveInboundWarehouse`, `SuppliersManagement`, `BranchesManagement`, `LoginLocks`. `client/src/routes/screenRoutes.tsx:15-19`.
- Eager shell modals: `BarcodeScannerModal`, `GlobalSearchModal`, `NotificationCenter`, `ProfileSwitchModal`. `client/src/components/layout/AppShell.tsx:26-29`.
- Existing `dist/` snapshot was built at 2026-12-19 03:02 UTC, older than HEAD. Audit baseline: entry 9,507 B gzip, 65 preloaded files / 237,692 B gzip, 290 JS assets. Note: startup budget gate in `scripts/check_bundle_budget.mjs:178-181` uses `* 1024` (binary kB), so `235 kB` = 240,640 B gzip and entry `23.375 kB` = 23,936 B gzip. Audit 237,692 B is already over the numeric 235*1024 gate unless the old dist differs; Phase 0 rebuild decides.
- `exceljs` is static in `client/src/utils/excel.ts:14`, reached only by lazy `BsCalendarUtility`. `vendor-excel` is not preloaded.
- No chart library; BS date pickers are custom.

### 2.5 Backend query structure and gaps
- Bootstrap: ETag/304 `bootstrap.controller.ts:114-121`; fiscal year awaited first `:127`; parallel wave `:180-196`. First paint = branches/users/company only `bootstrap.repo.ts:275-288`.
- Deferred slices: client fires 15 local bootstrap keys in parallel. `App.tsx:687-709`, `:755-758`; server reads one key per call `bootstrap.controller.ts:444-489`.
- Sequential awaits:
  - statement window resolution: `accountingStatements.service.ts:642`, `:672`, `:696-697`.
  - trial balance balances -> controls -> groups: `:998`, `:1039-1040`.
  - P&L, BS, BS movement: `:1171-1176`, `:1547-1551`, `:1808-1814`.
  - branch matrices loop per branch: `:1256-1261`, `:1382-1393`.
  - fiscal-year balances header then list: `accounting.controller.ts:815-819`.
  - analysis comparison after main query: `analysis.controller.ts:367`, `:385`.
  - stock movement: aggregates and page list are started together via Promise.all, then list is awaited after aggregates' Promise.all resolves (`stockMovementRegister.controller.ts:141-150`). It starts both aggregate queries and page query only after `aggregates()` finishes internally? Check before editing: `Promise.all([aggregates(), Promise.resolve(listQ)])` starts both, so page query starts immediately; aggregate queries run in parallel inside. Already parallel enough; do not change without proof.
- Raw scans / no cache:
  - GL balance fallback sums `gl_journal_lines` from inception unless snapshot/period table applies. `accounting.repo.ts:1310-1326`; `accountingStatements.service.ts:748-766`.
  - Aging reads raw `gl_subledger_entries`, then FIFO in Node. `accounting.repo.ts:1270-1296`; `accountingAging.service.ts:295-320`.
  - Stock valuation/movement derive opening from current `inventory_stock` minus later `transaction_logs`/window aggregates. `stockValuationRegister.repo.ts:58-114`; `stockMovementRegister.repo.ts:44-68`.
  - No response cache for any report/statement endpoint. Server caches: bootstrap ETag, catalog cache (5 s, master data only), runtimeState reference mirrors, Redis state/invalidation.
- Pre-calculated tables:
  - `gl_period_balances` (schema `:7834-7856`) used only for exact monthly-period windows (`accountingStatements.service.ts:697`, `:707-714`, `:759-764`; `readModels.repo.ts:125-163`).
  - `gl_party_period_balances` exists (`schema.sql:7860-7878`) and read SQL exists (`readModels.repo.ts:176-194`) but no server caller uses it. Aging still uses raw subledger.
  - `branch_stock_balances` exists (`schema.sql:6372-6388`, trigger `:6483`), read SQL exists (`readModels.repo.ts:15-33`) but no server caller uses it.
  - `fiscal_year_balances` used for closed full-year windows (`accountingStatements.service.ts:754-758`, `:722-731`). `fiscal_year_opening_stock` used for past-year valuation.
  - No materialized views.
- Index gaps:
  - `gl_journal_lines`: no `(branch_id, journal_date_ad)`; existing `(account_id, branch_id, journal_date_ad)` `schema.sql:2562`.
  - `gl_subledger_entries`: no `(account_id, branch_id, entry_date_ad)`; existing `(account_id, branch_id)` `:2650`.
  - `sales_invoices`: no `(branch_id, invoice_date_ad)` and no `fiscal_year_id` index; existing single indexes `:1023`, `:1032`.
  - `stock_operations`: no `(branch_id, date_ad)`; existing `branch` `:4887`, `date_ad` `:4889`.
  - `serial_log`: no `(branch_id, status)`; existing `branch_id` `:4983`, `status` `:4984`, `created_at` `:4986`.
  - `transaction_logs`: no `(product_id, branch_id, timestamp_ad)`; existing `(branch_id, timestamp_ad DESC, id DESC)` `:5633`, BRIN `:4917`.
  - Already covered: `inventory_stock(product_id, branch_id)` `:5156`; `gl_journals(branch_id, journal_date_ad)` `:2472`.

## 3. Fix plan (phases, acceptance, rollback)

Each phase is small. Do not start a phase until the previous phase's checks pass. Update section 6 as work moves.

### Phase 0 — Baseline and guardrails (no behavior change)
- [ ] 0.1 Confirm HEAD and clean tree; record base commit.
- [ ] 0.2 Run `npm run build` and `node scripts/check_bundle_budget.mjs`; record entry/startup gzip bytes and file count. Read budget units (already confirmed: 1024 bytes/kB).
- [ ] 0.3 Run `npx tsc --noEmit`, `npm run check:no-inline-sql`, targeted guard `tests/registerRefreshDomains.test.ts` (or source guard subset) to know the pre-change baseline.
- [ ] 0.4 Network counts: if a dev server and login are available, measure first load and switch-back for Dashboard, Finance Dashboard and Company Overview. Otherwise record "not measured". Do not fake numbers.
- [ ] 0.5 EXPLAIN and reconciliation tests: only if a test DB is available; otherwise record "not measured" and do not wire read models without parity. Never apply migrations to a real database.

### Phase 1 — Stale-aware client report cache and refetch control
Design decision: cache at the shared HTTP layer so all report-fetching screens benefit without editing 59 fetch effects. The cache is keyed by full request identity and only for report GET paths.

- [ ] 1.1 Create `client/src/utils/reportCache.ts`:
  - `getCachedReport(key)`, `setCachedReport(key, data, ttlMs)`, `invalidateReportCache(domains?)`, `clearReportCache()`, `isReportEndpoint(url)`, `buildReportCacheKey(parts)`.
  - Key = URL (includes query) + user id + role + branch context + active branch + fiscal year + auth token hash? Do not store token. User id + role + branch scope + FY is enough; clear on auth/user/branch/FY change.
  - TTL 30 s default. Extra GET options endpoint allowlist for report paths.
  - Domain-aware invalidation: if domains passed and all entries have domains, clear matching; entries do not store domains, so map domains to endpoint prefixes; unknown/empty domains clear all (safe).
  - Testable pure module with no DOM dependency except optional localStorage? Use in-memory only (not persisted). Clears on logout/user/branch switch.
- [ ] 1.2 Integrate in `client/src/services/api/http.ts`:
  - For GET report endpoints, return cached data before `fetch` while TTL valid.
  - Do not cache bootstrap, auth, sync, SSE, settings mutations, downloads/blobs, or non-report lists. Keep in-flight dedup.
  - On successful non-GET (mutation), invalidate report cache domains inferred from URL; simplest safe rule: clear all report cache on any mutation, then refine by API domain if mapping is obvious. State in code comment why.
  - On `setUserContext`, `setActiveBranchContext`, `setFiscalYearContext` changes, clear cache when identity/scope changes; `setAuthToken(null)` clears.
  - Support `config.reportCache === false` to opt out, optional TTL.
- [ ] 1.3 Wire invalidation into existing paths:
  - `App.tsx` `refreshAllData` calls `invalidateReportCache()` alongside store invalidations.
  - `useSyncStream.ts` on targeted domain and full fallback calls `invalidateReportCache(domains)` (or all on full).
  - Logout path clears cache (handled by token clear + explicit call).
- [ ] 1.4 Finance Dashboard branch comparison:
  - Remove `view` from the comparison effect deps and fetch both views in one comparison payload or cache per (FY, window, branch set). The report cache already covers repeated GETs; effect must not rerun when `view` changes.
  - Verify switching Overview <-> Comparison within TTL makes 0 network calls.
- [ ] 1.5 Hidden screen gating:
  - For screens that already have a tab-active hook (TrialBalance, P&L, BS, Aging, Finance Dashboard), ensure SSE/registerRefresh effects do not fetch while hidden. Where a shared pager drives fetches, gate on `useTabActive`.
  - Screens without tab context may keep current behavior; list them in the report as remaining.
- [ ] 1.6 Tests:
  - New `tests/reportCache.test.ts`: TTL hit/miss, scope separation (user/branch/FY/query), invalidation by domain and all, non-report URL never cached, in-flight dedup still works, mutation clears cache. Use fetch spy to assert zero network on cached second call and one call after invalidation.
  - Update `tests/apiDedup.test.ts` last test only if report cache applies to `/api/products` (it must NOT; products is not a report endpoint, so test stays unchanged). If it does, restrict allowlist instead of weakening the test.
  - Add/adjust `tests/registerRefreshDomains.test.ts` only if contract changed; do not remove screen coverage.
- Acceptance: targeted tests pass; Finance Dashboard/Overview/Comparison no refetch on sub-view toggle; no stale data after a mutation because cache cleared.

### Phase 2 — Client loops and startup bundle
- [ ] 2.1 `Dashboard.tsx`:
  - Add `productsById` Map in `useMemo`; replace `products.find()` in total valuation and any per-row log/logic lookups.
  - Wrap `totalStockValuation`, `consolidatedLowStockProducts`, `specialProducts` (and branch breakdown data if practical) in `useMemo` with exact deps.
  - Keep output identical.
- [ ] 2.2 `StockMovementLedger.tsx`:
  - Add product Map and use it for opening/movement matrices and per-log product lookup instead of `products.find()`.
  - Memoize derived matrices/totals where dependency arrays are clear.
- [ ] 2.3 Optional matrices: `ReorderStockTracking`, `BranchStockTracking`, `DamagedStockTracking` use maps only if low risk and outputs identical.
- [ ] 2.4 Lazy shell modals in `AppShell.tsx`:
  - `React.lazy` + `Suspense` for `GlobalSearchModal`, `BarcodeScannerModal`, `NotificationCenter`, `ProfileSwitchModal`; render only when open state is true. Check existing tests that render these components may need direct imports unaffected. Do not change behavior of open handlers.
  - If a modal is always rendered hidden by state, gate with `{open && <Modal/>}`.
- [ ] 2.5 Lazy-load `SuppliersManagement`, `BranchesManagement`, `LoginLocks`, `ReceiveInboundWarehouse`:
  - Add exports to `lazyScreens.ts`; import from there in `screenRoutes.tsx`.
  - Check `screenPreload.ts` continue to import directly from feature file (preloaders should still work) and tests that import screens directly remain valid.
  - Do not add preload of these chunks unless route preload table already does; on-demand is fine.
- [ ] 2.6 Build + budget check. Record new entry/startup gzip bytes vs Phase 0.

### Phase 3 — Backend parallelization and caching (only safe, proven changes)
- [ ] 3.1 Read connection model first. `pgPool.query` uses a pool; check whether inside a transaction client. If code passes a single `client`, do not claim Promise.all speedup. Cap per-branch concurrency (e.g. 4) if parallelizing.
- [ ] 3.2 `accountingStatements.service.ts` window resolution:
  - Inspect `resolveStatementWindow`; parallelize independent lookups only if all use pool and do not depend on each other. Do not break closed-year snapshot ordering.
  - `buildTrialBalance`: if `loadControls` and `loadGroupRows` are independent and use pool, run with `Promise.all`. Verify outputs with accounting tests.
- [ ] 3.3 `analysis.controller.ts`: start comparison query in parallel with main query when compare window exists; assemble after. Preserve response byte equality.
- [ ] 3.4 `stockMovementRegister.controller.ts`: verify whether page list is truly parallel; if it is already started in Promise.all with aggregates, leave it. Only change if code proves list waits on aggregates.
- [ ] 3.5 Branch matrix endpoints: design one SQL GROUP BY branch_id, account_id or bounded Promise.all with pool; do not change branch scope rules. This is larger; if risky or no DB parity, document as not done rather than partial.
- [ ] 3.6 Read-model wiring (`branch_stock_balances`, `gl_party_period_balances`): only behind parity proof. If no test DB available or parity not proven, STOP and leave unwired. Record exact reason and example if mismatch.
- [ ] 3.7 Server response cache (short TTL, memory/Redis) for `financialSummary` and statements:
  - Check existing `cacheInvalidation.ts` and Redis helper before adding. Key includes user scope, branch, FY, window, date mode, ledger version.
  - Invalidate on writes through existing invalidation path. Add only if targeted tests can prove invalidation; otherwise defer and document.
- Acceptance: existing accounting/analysis/HR/stock tests pass, no output diff. Typecheck and build.

### Phase 4 — Indexes (migration only, do not apply)
- [ ] 4.1 Read migration runner and last migration number (`scripts/migrations/`), plus mirror requirement for `scripts/schema.sql`.
- [ ] 4.2 Create next sequential migration with `IF NOT EXISTS` for:
  - `gl_journal_lines (branch_id, journal_date_ad)`
  - `gl_subledger_entries (account_id, branch_id, entry_date_ad)`
  - `sales_invoices (branch_id, invoice_date_ad)`
  - `sales_invoices (fiscal_year_id)`
  - `stock_operations (branch_id, date_ad)`
  - `serial_log (branch_id, status)`
  - `transaction_logs (product_id, branch_id, timestamp_ad)`
- [ ] 4.3 Mirror in `scripts/schema.sql` only if schema-sync guards require it; schema.sql is idempotent and applied on boot. For partitioned tables, `CREATE INDEX` creates partitioned indexes automatically; follow repo convention (likely non-concurrent in migration because runner wraps transaction; state form and why). Do not apply to a real DB.
- [ ] 4.4 EXPLAIN before/after if safe test DB available; otherwise "not measured". Note write overhead, especially `transaction_logs`, `gl_journal_lines`, `serial_log`.
- [ ] 4.5 Run `npm run check:partitions`? Not needed without DB. Run schema/fresh-install guards if they run without DB; typecheck and targeted guard tests.

### Phase 5 — Final verification and report
- [ ] 5.1 `npx tsc --noEmit`.
- [ ] 5.2 `npm run build && node scripts/check_bundle_budget.mjs` (client changes).
- [ ] 5.3 `npm run check:no-inline-sql`.
- [ ] 5.4 `node --import tsx --test tests/reportCache.test.ts tests/apiDedup.test.ts tests/registerRefreshDomains.test.ts` (and any changed-module tests).
- [ ] 5.5 Write `docs/perf-optimization-report.md` with actual changed files, measured numbers, tests, skipped/risky items and follow-ups. Update this master note progress log.
- [ ] 5.6 Do not commit/push unless the user asks. If commits are requested later, use one atomic commit per phase.

## 4. Explicitly out of scope unless requested later
- Applying migrations or running writes on a production/real database.
- Full six-shard test suite on this 2-core host.
- Replacing Node-side FIFO aging with SQL (high risk; follow-up after parity proof).
- Fixing every nested conditional tab that unmounts (list as follow-up unless time remains).
- Removing all 15 deferred bootstrap slices (needs payload redesign; follow-up).

## 5. Progress log (append newest on top)
- 2026-12-19 (continuation): Finished consolidated branch-comparison endpoint and hidden-screen refresh deferral.
  - Nav-tab key guard: verified every literal key passed to `useAnyTabActive`/`useDeferredKey` exists in `screenRoutes.tsx` and covers every route rendering its screen. ReturnsRegister covers `purchase-returns`, `create-purchase-return`, `sales-returns`, `create-sales-return`; StockOperations covers all 10 routes (`create-transfer`, `receive-branch-transfer`, `pullout`, `damage`, `pullout-report`, `damage-report`, `assign-asset`, `consumable-issue`, `consumables-register`, `device-exchange`). Added `tests/navTabKeyGuard.test.ts` (2 tests, measured 666 ms); revert proof failed as expected and was restored. Test count synced to 3567; shard plan rebuilt: 464 files, 5723.3 s, check passes.
  - Checks: local static checks, targeted tests, build, bundle budget and CI parity (see final report).
  - CI round 1: all static/build/boot/Windows/mobile/docker jobs and 4 of 6 test shards passed; shards 3 and 5 failed on `appShellRenderCount` (lazy overlay tests did not await the chunk) and `screenPreload` (four new lazy routes had no preloader entries, and the eager example named Suppliers). Added preloaders for `receive-shipment`, `suppliers`, `branches`, `login-locks`; updated the shell render-count tests to await lazy overlays inside `act()`; updated the preload guard to use Dashboard as the eager example. Those tests pass (6/6 and 3/3), tsc/build/bundle pass, durations updated and shard plan rebuilt: 464 files, 5719.8 s.
  - Phase 1.5 DONE: `useKeysetPager` gained `active` (holds pending reset/refresh keys while hidden, loads once on activation, no refetch for unchanged keys); `KeepMounted` exports `useAnyTabActive` and `useDeferredKey`; pager registers and SSE/refresh-token screens hold refresh keys while hidden. Browser network counts still not measured.
  - Phase 3.5 DONE: `GET /api/accounting/statements/branch-comparison` added (gl-view scope, one window, per-branch P&L + Balance Sheet with partial errors, bounded concurrency 4); client API + Finance Dashboard wired. Single SQL GROUP BY remains an optional follow-up.
  - Tests: `accountingStatements.api` 19/19 (new parity/scope/400 test), `scale2ClientRegisterPaging` 4/4 (new hidden-pager deferral test), `reportCache` 7/7, `registerRefreshDomains` 48/48, `df13StatementsRefresh` 1/1. Durations updated for the two changed test files and shard plan rebuilt: 463 files, 5722.6 s, check passes. Docs counts synced to 3565.
  - Checks: tsc 0; build pass; bundle pass (56 startup chunks, entry 9.1 kB gz, startup 203.8 kB gz / 235 kB); no-inline-sql pass; `npm run check:shard-plan` pass.
  - No git commit or push. Server response cache, read-model wiring, EXPLAIN/write overhead and browser request counts remain NOT done/measured; see report section 5.
- 2026-12-19 (final): Mission work completed as far as safely verifiable. See `docs/perf-optimization-report.md` for full details, measured results and skipped items.
  - Phase 0: typecheck/build/bundle/no-inline-sql baseline done. DB available. Network counts, latency, EXPLAIN and read-model parity: NOT measured.
  - Phase 1: reportCache + HTTP integration + App/SSE invalidation + Finance comparison view deps + tests DONE. Hidden-screen SSE gating NOT done.
  - Phase 2: Dashboard and Stock Movement Ledger maps/memos DONE; lazy shell modals and 4 static screens DONE. Bundle: 65 -> 56 startup chunks, 233.3 -> 203.6 kB gz. Optional Reorder/Branch/Damaged map work: no `products.find` remained in those files, no change needed.
  - Phase 3: independent statement/analysis reads parallelized, branch matrices bounded Promise.all (cap 4) DONE; fiscal-year snapshot header/list parallel DONE. Server response cache and read-model wiring NOT done (no parity/invalidation proof).
  - Phase 4: migration 0105 + schema.sql mirror DONE; not applied to dev DB; EXPLAIN/write-overhead NOT measured; replay test passed in throwaway DB.
  - Verification: tsc 0; build pass; bundle pass; no-inline-sql pass; reportCache 7/7; apiDedup 4/4; registerRefreshDomains 48/48; accountingStatements.api 18/18; analysis.api 8/8; schema/route guards 50/50; docs count 3563; shard plan rebuilt and check passes.
  - No git commit or push (user did not request commits).
- 2026-12-19: Master note created. Base commit e860cd2. Next: Phase 0 baseline.

## 6. Open questions / blockers
- Read-model parity and EXPLAIN remain unmeasured; do not wire read models until parity tests pass and do not claim measured speedups for query latency.
- Server response cache remains deferred pending safe invalidation proof; hidden-screen gating is implemented at the client refresh-key/pager layer but has not been measured in an authenticated browser.
- Authenticated browser request counts for Dashboard, Finance Dashboard and Company Overview were not measured.
