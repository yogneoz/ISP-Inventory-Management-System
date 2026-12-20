# Performance audit and fix mission — master note

Date opened: 2026-12-19
Repository: `/home/clientadmin/isp-live` (WSL), branch `main`, base commit `e860cd2`.
Status: COMPLETE (local verification). All phase items, section 6 items and all four optional follow-ups are closed. PR #88 merged the optimization work and PR #89 merged the report-cache and manual Refresh fix (`284ed8d`). The follow-up completions (browser counts, browser server-cache check, production-volume index benchmark/tuning, read-model decision, server response cache, grouped branch-comparison SQL, SQL FIFO aging, nested conditional-tab state, batched bootstrap hydration, and doc updates) are uncommitted on `main` because no commit/push was requested. On user request, migrations 0105 and 0106 were applied to the local development database `inventory_db` (0105 on 2026-12-19, 0106 on 2026-12-20); production is untouched.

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

These are the original audit findings at base commit `e860cd2`. See sections 3-6 for what changed.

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
  - GL balance fallback sums `gl_journal_lines` from inception unless snapshot/period table applies. Balance Sheet and Branch Balance Sheet closing view use `fiscal_year_balances` at a closed year end with snapshot rows, `gl_period_balances` at a contiguous whole-period end from inception, and raw `gl_journal_lines` otherwise. Branch comparison resolves its Balance Sheet window for its `to` date separately from P&L. `accounting.repo.ts:1310-1326`; `accountingStatements.service.ts` window resolver and Balance Sheet builders.
  - Aging reads raw `gl_subledger_entries`, then FIFO in Node. `accounting.repo.ts:1270-1296`; `accountingAging.service.ts:295-320`.
  - Stock valuation/movement derive opening from current `inventory_stock` minus later `transaction_logs`/window aggregates. `stockValuationRegister.repo.ts:58-114`; `stockMovementRegister.repo.ts:44-68`.
  - No response cache for any report/statement endpoint. Server caches: bootstrap ETag, catalog cache (5 s, master data only), runtimeState reference mirrors, Redis state/invalidation.
- Pre-calculated tables:
  - `gl_period_balances` (schema `:7834-7856`) used for exact monthly-period windows and month-end Balance Sheet as-of dates from inception (`accountingStatements.service.ts` window resolver; `readModels.repo.ts` `PERIOD_ALIGNED_WINDOW_SQL`, `PERIOD_ALIGNED_ASOF_SQL` and period balance row queries). Read by Trial Balance, Profit & Loss, Balance Sheet Movement, Balance Sheet, Branch Balance Sheet closing view and branch comparison.
  - `gl_party_period_balances` exists (`schema.sql:7860-7878`) and read SQL exists (`readModels.repo.ts:176-194`) but no server caller uses it. Aging still uses raw subledger.
  - `branch_stock_balances` exists (`schema.sql:6372-6388`, trigger `:6483`), read SQL exists (`readModels.repo.ts:15-33`) but no server caller uses it.
  - `fiscal_year_balances` used for closed full-year windows and closed fiscal-year-end Balance Sheet as-of dates when snapshot rows exist (`accountingStatements.service.ts` `closedYearSnapshotFor`). Read by Trial Balance, Profit & Loss, Balance Sheet Movement, Balance Sheet, Branch Balance Sheet closing view and branch comparison. A closed year without snapshot rows falls back to raw `gl_journal_lines`. `fiscal_year_opening_stock` used for past-year valuation.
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

All phase items are ticked below. PR #88 merged the optimization work. PR #89 merged the report-cache and manual Refresh fix as `284ed8db987e520dc06ffce78854740f8d1a1954`.

### Phase 0 — Baseline and guardrails (no behavior change)
- [x] 0.1 Confirm HEAD and clean tree; base commit recorded as `e860cd2`.
- [x] 0.2 Build and bundle budget measured. Initial audit baseline: 65 preloaded files and 237,692 B gzip. Phase 2 build: 56 startup chunks and 203.6 kB gz. PR #89 check: 56 startup chunks, entry 9.1 kB gz, startup 203.9 kB gz / 235 kB.
- [x] 0.3 Typecheck, `check:no-inline-sql`, and register-refresh guards run for the baseline.
- [x] 0.4 Authenticated browser request counts measured on the PR #89 production build (fresh client cache per tab, headless Chrome, local PostgreSQL/Redis): Dashboard first open 3 report GETs / 245 ms total / 262 ms ready, switch-back 0 GETs / 117 ms ready; Company Overview first open 7 GETs / 2,152 ms / 1,371 ms ready, switch-back 0 GETs / 91 ms ready; Finance Dashboard first open 9 GETs / 2,924 ms / 1,346 ms ready, switch-back 0 GETs / 254 ms ready. Header Refresh while Finance was active made 8 active Finance report GETs plus `/api/shipments/overview`; hidden Dashboard made 0 `/api/transaction-logs` requests. Header Refresh while Company Overview was active made only `/api/shipments/overview`; hidden Finance made 0 endpoint requests. These browser runs were before the server response cache in 3.7; a later browser run after 3.7 verified server cache hits (see 3.7). Original UI preference restored to `{activeTab: accounting-chart, dateMode: BS, theme: light}`.
- [x] 0.5 EXPLAIN/write and read-model parity measured. `tests/readModels.test.ts` and `tests/glPeriodBalances.test.ts` passed 22/22 on throwaway PostgreSQL (trigger = rebuild, party split = control, period model = ledger query, whole-period window served from model = ledger read, mid-period stays on ledger). On the read-only dev DB, `branch_stock_balances` matched `inventory_stock` 80/80 rows with 0 quantity mismatches and 0 missing rows (demo has no nonzero damaged/reserved/incoming); `gl_party_period_balances` had 134 rows / 114 party keys against 143 subledger entries. Read models remain unwired (see 3.6). EXPLAIN/write results are in 4.4. Migration 0105 was not applied to a real DB at that point; it was already applied to local dev `inventory_db` on 2026-12-19 (see 4.2).

### Phase 1 — Stale-aware client report cache and refetch control
- [x] 1.1 `client/src/utils/reportCache.ts`: TTL cache, request identity key, scope clear, report allowlist, and generation guard.
- [x] 1.2 Shared HTTP integration in `client/src/services/api/http.ts`: cache report GETs, keep in-flight dedup, clear on data mutations and scope changes, and support `reportCache: false`.
- [x] 1.3 Invalidation wired through `App.tsx` `refreshAllData`, `useSyncStream.ts`, and logout/scope changes.
- [x] 1.4 Finance Dashboard branch comparison: `view` removed from the comparison effect deps; branch-comparison endpoint added with bounded concurrency (4).
- [x] 1.5 Hidden-screen gating: `useKeysetPager` accepts `active`; `KeepMounted` exports `useAnyTabActive` and `useDeferredKey`; refresh keys are held while hidden. Browser proof across all screens remains open (section 6).
- [x] 1.6 Tests: TTL, scope separation, invalidation, mutation clearing, UI preference preservation, manual Refresh clearing, generation guard, and cache bypass. `tests/reportCache.test.ts` has 9 tests.
- [x] PR #89 follow-up: UI preference writes (`/api/preferences`, `/api/company-overview/card-order`) no longer clear the cache. Manual Refresh/Reload clears the cache before reload on the shared register shell and 13 screen Refresh files that reload cached endpoints. See section 5.

### Phase 2 — Client loops and startup bundle
- [x] 2.1 `Dashboard.tsx`: product Map and memoized valuations.
- [x] 2.2 `StockMovementLedger.tsx`: product Map and memoized matrices/totals.
- [x] 2.3 Optional matrices in `ReorderStockTracking`, `BranchStockTracking`, and `DamagedStockTracking`: checked; no `products.find` remained, so no change was needed.
- [x] 2.4 Lazy shell modals in `AppShell.tsx`.
- [x] 2.5 Lazy-load `SuppliersManagement`, `BranchesManagement`, `LoginLocks`, and `ReceiveInboundWarehouse`; preloaders added after CI round 1.
- [x] 2.6 Build and budget: 65 -> 56 startup chunks; 233.3 -> 203.6 kB gz; budget gate passes.

### Phase 3 — Backend parallelization and caching (only safe, proven changes)
- [x] 3.1 Read connection model and cap per-branch concurrency at 4.
- [x] 3.2 `accountingStatements.service.ts`: independent window reads parallelized where safe.
- [x] 3.3 `analysis.controller.ts`: comparison query starts in parallel with the main query when a compare window exists.
- [x] 3.4 `stockMovementRegister.controller.ts`: checked; no change needed beyond existing parallel reads.
- [x] 3.5 Branch matrix endpoints: bounded Promise.all (cap 4). Branch comparison endpoint `GET /api/accounting/statements/branch-comparison` added with per-branch P&L and Balance Sheet plus partial errors. Grouped branch SQL follow-up completed: one grouped balance read per statement (`ACCOUNT_BALANCE_ROWS_BY_BRANCH_SQL`, `PERIOD_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL`, `FISCAL_YEAR_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL`) replaces the per-branch reads; the per-branch path remains as failure fallback for partial errors.
- [x] 3.6 Read-model wiring evaluated; decision: leave `branch_stock_balances` and `gl_party_period_balances` unwired. The stock model lacks `damaged_qty`, `reserved_qty`, `incoming_qty`, `min_reorder_level`, `average_cost` and is derived only from the latest `transaction_logs` row, so pre-ledger `inventory_stock` rows would disappear; the party model has period totals only, while aging/reconciliation need line-level subledger detail, which SQL FIFO aging now reads directly. `gl_period_balances` stays wired for whole-period windows and Balance Sheet period-end as-of dates, and `fiscal_year_balances` for closed full-year windows and closed-year-end Balance Sheet reads when snapshot rows exist; both are covered by parity tests.
- [x] 3.7 Server response cache added in `server/src/state/reportResponseCache.ts` for `financial-summary`, `financial-summaries`, and statement JSON routes (print/export excluded): 15 s TTL, max 500 entries, SHA-256 key over shared state version + user scope + optional `x-date-mode` + original URL (branch/FY/window/calendar). `stateVersion.ts` clears the local map synchronously on successful non-GET writes and advances the Redis-backed shared version (`isp:state:version`); cache is disabled under `NODE_ENV=test` unless `REPORT_RESPONSE_CACHE_TESTS=1`, with `REPORT_RESPONSE_CACHE=off` kill switch. Tests in `tests/sharedState.test.ts` (23/23; 5 new cache tests) prove TTL/version cache hits, write-middleware clearing, shared-version invalidation without local clear, scope/query separation, and no caching of 503 responses. Residual: shared version increments after `res.on('finish')` (same as bootstrap ETag), so a cross-worker read within one Redis round trip of a write can still see the old entry; same-worker writes clear immediately. Browser check on the production build after 3.7: after >15 s TTL expiry, Header Refresh on Finance Dashboard made 8 Finance report GETs plus `/api/shipments/overview`; the 5 statement routes on cached endpoints all returned `X-Report-Cache: hit` on an immediate second Refresh, cutting cached-route total time from 1,632 ms to 211 ms and total 9-entry report time from 3,136 ms to 1,138 ms.
- [x] 3.8 SQL FIFO aging: `AGING_SUBLEDGER_ROWS_SQL` now allocates credits to charges FIFO in SQL with cumulative charge/credit windows (one repo query); `accountingAging.service.ts` maps item rows and computes buckets/totals. Added a multi-charge/credit FIFO regression test in `tests/accountingAging.api.test.ts`; file 9/9.
- [x] 3.9 Nested conditional tab state: `StockOperations`, `PurchaseInvoices`, `PurchaseOrders` and `AttendanceLeave` now use `KeepMounted`. Purchase create/edit forms use a nonce key that resets only on explicit close, so drafts survive tab switches.
- [x] 3.10 Batched deferred bootstrap hydration: `GET /api/bootstrap/local/batch?keys=...` returns requested slices in one request with per-key errors and `dataVersion`; `App.tsx` hydrates and retries deferred slices once, while `/api/bootstrap/local?key=` remains for SSE. Tests `bootstrapSlices.test.ts` + `bootstrapTrim.test.ts` pass 31/31 including an HTTP test for all 15 deferred keys.

### Phase 4 — Indexes (migration only, do not apply)
- [x] 4.1 Migration runner and last migration number reviewed.
- [x] 4.2 Migration 0105 created with `IF NOT EXISTS` indexes for the listed tables. Production-volume tuning added migration 0106 (`0106_drop_redundant_subledger_index.sql`) to drop `idx_gl_subledger_account_branch_date` (the existing `(account_id, branch_id)` index plus monthly pruning already covers it); `scripts/schema.sql` mirrors the final six indexes:
  - `gl_journal_lines (branch_id, journal_date_ad)`
  - `sales_invoices (branch_id, invoice_date_ad)`
  - `sales_invoices (fiscal_year_id) WHERE fiscal_year_id IS NOT NULL`
  - `stock_operations (branch_id, date_ad)`
  - `serial_log (branch_id, status)`
  - `transaction_logs (product_id, branch_id, timestamp_ad)`
- [x] 4.3 `scripts/schema.sql` mirror updated. Migration was replayed in a throwaway database. It has not been applied to the dev database or any real database.
- [x] 4.4 Production-volume EXPLAIN/write benchmark run on a throwaway synthetic DB `inventory_perf_scale_bench` (created from `scripts/schema.sql`, dropped after; migration not applied to a real DB):
  - Rows: `gl_journals` 75,000; `gl_journal_lines` 300,000; `gl_subledger_entries` 200,000; `sales_invoices` 150,000; `stock_operations` 150,000; `serial_log` 150,000; `transaction_logs` 300,000 across 8 branches and 24 monthly partitions plus default.
  - All 7 index families (175 child indexes) built in 2,425.5 ms with 256 MB `maintenance_work_mem`. Sizes per family across 25 partitions: GL branch/date 2.68 MB, subledger 1.96 MB (later dropped), sales branch/date 1.58 MB, sales `fiscal_year_id` 1.58 MB, stock ops 1.58 MB, serial 1.58 MB, transaction logs 2.68 MB. The six kept indexes total 11.68 MB.
  - Read medians (5 runs), without -> with indexes: GL lines direct 3.414 -> 2.379 ms (-30%); GL lines joined 37.197 -> 38.608 ms (join dominated by `gl_journals` partition scan); subledger direct 0.146 -> 0.056 ms with the same existing `idx_gl_subledger_account_branch` plan; sales branch/date 2.446 -> 1.452 ms (-41%); sales partial date 0.646 -> 0.360 ms (-44%); sales fiscal-year 60.085 -> 13.083 ms (-78%); stock ops branch/date 1.341 -> 1.394 ms (flat, mixed old/new plan); serial branch/status 6.761 -> 2.775 ms (-59%); transaction product/branch/time 0.426 -> 0.063 ms (-85%).
  - Tuning: migration 0106 drops `idx_gl_subledger_account_branch_date` and `scripts/schema.sql` omits it because it was never chosen and the existing `(account_id, branch_id)` index with monthly partition pruning gave the same plan/time. Stock ops whole-month shape was flat; it was kept for date-narrowed branch filters (the same pattern that improved sales partial dates), but its narrow-date benefit was not measured separately.
  - Single-row write medians (rolled back, 15 runs, without -> with all 7 indexes): `gl_journal_lines` INSERT 69.494 -> 63.124 ms (trigger-heavy), `gl_subledger_entries` INSERT 10.603 -> 10.385 ms, `sales_invoices` INSERT 1.221 -> 0.742 ms, `stock_operations` INSERT 1.421 -> 0.681 ms, `serial_log` INSERT 0.703 -> 0.556 ms, `transaction_logs` INSERT 0.860 -> 0.565 ms. The with-index phase ran second on a warm buffer cache, so treat these writes as no clear regression, not as a speedup.
  - Earlier demo-size copy (`inventory_perf_explain`) used `Seq Scan` on all 7 shapes and forced-plan checks; it is superseded by this production-volume run.
- [x] 4.5 Schema/route guards passed (50/50); `check:partitions` was not run without a database.

### Phase 5 — Final verification and report
- [x] 5.1 `npx tsc --noEmit` passes.
- [x] 5.2 Build and bundle budget pass.
- [x] 5.3 `npm run check:no-inline-sql` passes.
- [x] 5.4 Targeted tests pass: `tests/reportCache.test.ts` 9/9, `tests/registerRefreshDomains.test.ts` 48/48, `tests/df13StatementsRefresh.test.ts`, accounting statements, analysis, and schema/route guards.
- [x] 5.5 `docs/perf-optimization-report.md` written; this master note records PR #89.
- [x] 5.6 Commit/push rule followed as requested: PR #88 merged the optimization work; PR #89 merged the cache fix as `284ed8db987e520dc06ffce78854740f8d1a1954`.

## 4. Explicitly out of scope unless requested later
- Applying migrations or running writes on a production/real database.
- Full six-shard test suite on this 2-core host.
- All four optional follow-ups were requested and completed on 2026-12-20 (SQL FIFO aging, nested conditional-tab state, batched bootstrap hydration, production-volume index benchmark/tuning); details are in section 5.

## 5. Progress log (append newest on top)
- 2026-12-20 (Balance Sheet read-model wiring): Balance Sheet and Branch Balance Sheet use `fiscal_year_balances` at a closed year end with snapshot rows, `gl_period_balances` at a contiguous whole-period end from inception, and raw `gl_journal_lines` otherwise. Branch comparison resolves a separate Balance Sheet window for its `to` date. Added a closed-year test with no snapshot rows that proves Balance Sheet and Branch Balance Sheet fall back to raw ledger. Focused checks: lint; `tests/glPeriodBalances.test.ts` + `tests/readModels.test.ts` 24/24; `tests/accountingStatements.api.test.ts` 21/21. Report: `docs/perf-optimization-report.md` section 4.
- 2026-12-20 (follow-up completion): all four optional follow-ups are done and locally verified.
  - Production-volume index benchmark: synthetic `inventory_perf_scale_bench` (dropped) seeded 1.325M rows across 24 monthly partitions plus default; all 7 index families built in 2,425.5 ms (175 child indexes, 13.64 MB; six kept total 11.68 MB). Read medians improved for kept indexes (GL direct 3.414 -> 2.379 ms; sales branch/date 2.446 -> 1.452 ms; sales fiscal-year 60.085 -> 13.083 ms; serial 6.761 -> 2.775 ms; transaction 0.426 -> 0.063 ms). `idx_gl_subledger_account_branch_date` was never chosen and is dropped by follow-up migration 0106 (and absent from schema.sql); stock ops branch/date was flat (1.341 -> 1.394 ms) and kept. Write medians showed no clear regression (with phase ran warm; trigger-heavy GL INSERT ~63-69 ms).
  - SQL FIFO aging: `AGING_SUBLEDGER_ROWS_SQL` does cumulative charge/credit window FIFO in one repo query; `accountingAging.service.ts` maps item rows and computes totals/buckets. Added multi-charge/credit FIFO regression test; `tests/accountingAging.api.test.ts` passes 9/9.
  - Nested conditional tabs: `StockOperations`, `PurchaseInvoices`, `PurchaseOrders` and `AttendanceLeave` use `KeepMounted`; purchase create/edit form state resets only on explicit close (`createFormNonce` key).
  - Bootstrap hydration: `GET /api/bootstrap/local/batch?keys=...` returns requested slices in one request with per-key errors and `dataVersion`; `App.tsx` hydrates and retries deferred slices once, while `/api/bootstrap/local?key=` remains for SSE. `tests/bootstrapSlices.test.ts` + `tests/bootstrapTrim.test.ts` pass 31/31 including HTTP test for all 15 deferred keys.
  - Test count: 3579; docs count pins synced with `npm run docs:sync-tests -- 3579`.
  - Local migration apply on user request: `inventory_db` already had 0105 applied on 2026-12-19 with all 7 indexes. Restored 0105 unchanged (same checksum) and applied `0106_drop_redundant_subledger_index` through `runSchemaMigrations` on 2026-12-20; `schema_migrations` records 0106 and the six kept parent indexes each have 25 partition children. Production was not touched.
- 2026-12-19 (follow-up, grouped branch comparison): completed the branch-comparison SQL follow-up from section 6.
  - Added `ACCOUNT_BALANCE_ROWS_BY_BRANCH_SQL` and `FISCAL_YEAR_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL` in `accounting.repo.ts` and `PERIOD_BALANCE_ACCOUNT_ROWS_BY_BRANCH_SQL` in `readModels.repo.ts`.
  - `buildBranchComparison` now loads chart groups once and balances once per statement (3 queries total instead of 4 per branch), then builds each branch through the same pure P&L/Balance Sheet helpers as standalone statements. The previous per-branch path remains as fallback, so partial branch error strings still work when the grouped read fails.
  - Parity: `tests/accountingStatements.api.test.ts` 20/20 (includes new grouped-query count, period/snapshot selector, empty-branch, fallback and branch-vs-standalone parity assertions). Read-only dev DB check: grouped raw and period-model queries matched the original per-branch queries for all 5 branches; snapshot grouped SQL executed (no snapshot rows on dev).
  - Checks: `npx tsc --noEmit` 0; `npm run build` pass; bundle 56 chunks / entry 9.1 kB / startup 203.9 kB gz; `check:no-inline-sql`, `check:branch-predicates`, `check:imports-declared` pass; `docs:sync-tests -- 3576` pass; `git diff --check` pass.
  - CI follow-up: PR #90 shard 6 exposed a `duplicate_table` (42P07) race when two transactions provision `stock_operations_202612`. `withTransaction` and `replayOnContention` now replay 42P07 as contention; `tests/transactionRetryMetrics.test.ts` covers it and `tests/sellerWarrantyCapture.api.test.ts` passes.
- 2026-12-19 (post-PR #89 completion): remaining plan items 0.4, 0.5, 3.6, 3.7, and 4.4 closed; all checkboxes are ticked.
  - Authenticated browser request counts (headless Chrome, PR #89 production build, local PostgreSQL/Redis, fresh client cache per tab; taken before the 3.7 server cache):

    | Action | Report GETs | Total report time | Ready |
    |---|---:|---:|---:|
    | Dashboard first open | 3 | 245 ms | 262 ms |
    | Dashboard switch-back | 0 | 0 ms | 117 ms |
    | Company Overview first open | 7 | 2,152 ms | 1,371 ms |
    | Company Overview switch-back | 0 | 0 ms | 91 ms |
    | Finance Dashboard first open | 9 | 2,924 ms | 1,346 ms |
    | Finance Dashboard switch-back | 0 | 0 ms | 254 ms |

  - Header Refresh while Finance was active: 8 active Finance report GETs plus `/api/shipments/overview`; hidden Dashboard made 0 `/api/transaction-logs` requests; Dashboard activation afterward made 3 GETs (282 ms total, 181 ms ready). Header Refresh while Company Overview was active: only `/api/shipments/overview`; hidden Finance made 0 endpoint requests; Finance activation afterward made 8 GETs (3,490 ms total, 856 ms ready). Original preference restored to `{activeTab: accounting-chart, dateMode: BS, theme: light}`.
  - Read-model parity: `tests/readModels.test.ts` + `tests/glPeriodBalances.test.ts` passed 22/22 on throwaway PostgreSQL. Read-only dev DB: `branch_stock_balances` matched `inventory_stock` 80/80 rows, 0 quantity mismatches, 0 missing rows; `gl_party_period_balances` had 134 rows / 114 party keys against 143 subledger entries. Decision: leave stock and party models unwired (missing fields/pre-ledger rows; no line detail); `gl_period_balances` stays wired for whole-period windows.
  - EXPLAIN/write checks on throwaway copy `inventory_perf_explain` (dropped): tiny demo tables made default planning use `Seq Scan` with and without new indexes; forced planning selected new GL branch/date, sales branch/date, sales fiscal-year, and transaction-log indexes. Single-row medians with vs without new indexes: `transaction_logs` UPDATE 0.379 vs 0.387 ms, `serial_log` UPDATE 0.477 vs 0.566 ms, `gl_journal_lines` INSERT 2.689 vs 2.018 ms. Demo-size only; migration remains unapplied.
  - Server response cache: added `server/src/state/reportResponseCache.ts` (15 s TTL, max 500 entries, state-version + scope + date-mode + URL key), wired to financial summary/batch and statement JSON routes, local clear in `stateVersion.ts`, shared Redis version invalidation. Added 5 targeted tests in `tests/sharedState.test.ts`; file passes 23/23. Residual: shared version increments after response finish on cross-worker writes. Browser check after 3.7: immediate second Finance Refresh hit 5/5 cached statement routes; cached-route time 1,632 -> 211 ms, total report time 3,136 -> 1,138 ms.
  - Checks: `npx tsc --noEmit` 0; `npm run build` pass; bundle 56 chunks, entry 9.1 kB gz, startup 203.9 kB gz / 235 kB; `check:no-inline-sql` pass; `docs:sync-tests -- 3574` pass; `git diff --check` pass.
- 2026-12-19 (PR #89): Report cache and manual Refresh fix merged.
  - PR #89 merged as `284ed8db987e520dc06ffce78854740f8d1a1954` (`fix(reporting): keep cache on preference writes; clear on Refresh (#89)`). Branch `fix/reporting-cache-refresh` deleted.
  - UI preference writes (`/api/preferences`, `/api/company-overview/card-order`) no longer clear the report cache. Tab switch-back still sends `PUT /api/preferences` but makes 0 report GETs.
  - Manual Refresh/Reload clears the cache before reload in `AccountingRegisterShell`, `BankReconciliationPanel`, `WalletReconciliationPanel`, `LenderTdsWorklist`, `DailyCashClose`, `SubledgersManagement`, `VatReturn`, `RecurringCloseRegister`, `LendersManagement`, `PartyReconciliationRegister`, `DayBookRegister`, `VoucherEntries`, and `HrReports`. Header refresh already cleared it through `refreshAllData`. Retry buttons, non-cached endpoints, and filter Apply buttons were left unchanged.
  - Browser measurement (fixed production build, headless Chrome, local PostgreSQL and Redis):

    | Action | Report GETs | Total report time | Screen ready |
    |---|---:|---:|---:|
    | First Finance Dashboard open | 9 | 3,981 ms | 1,332 ms |
    | Switch away and back | 0 | 0 ms | 95 ms |
    | First Refresh | 8 | 2,248 ms | 742 ms |
    | Second Refresh | 8 | 2,656 ms | 983 ms |
    | Period A -> B first time | 8 | 885 ms | 192 ms |
    | Period B -> A return | 0 | 0 ms | 56 ms |
    | Period A -> B again | 0 | 0 ms | 61 ms |

  - Tab switch-back was 8 report GETs and 954 ms ready before the fix; now it is 0 GETs and 95 ms.
  - Second Refresh was cached at 0 GETs and 21 ms before the fix; now it makes 8 GETs and takes 983 ms.
  - Tests: `tests/reportCache.test.ts` 9/9. The two new regression tests failed when the fix was removed, then passed when restored. The source guard lists the 13 screen Refresh files.
  - Checks: `npx tsc --noEmit`, static checks, build, bundle budget, shard plan (464 files, 5720.1 s), and docs count gate (3569) passed. CI on PR #89: all runnable jobs passed; expected skips were `test-suite-unsharded`, `restore-drill`, and `arm auto-merge`.
- 2026-12-19 (continuation, PR #88): branch comparison and hidden-screen refresh deferral finished.
  - Phase 1.5 done: `useKeysetPager` gained `active`; `KeepMounted` exports `useAnyTabActive` and `useDeferredKey`; pager registers and SSE/refresh-token screens hold refresh keys while hidden. Nav-tab key guard added in `tests/navTabKeyGuard.test.ts`; revert proof failed as expected and was restored.
  - Phase 3.5 done: `GET /api/accounting/statements/branch-comparison` added (gl-view scope, one window, per-branch P&L and Balance Sheet with partial errors, bounded concurrency 4); client API and Finance Dashboard wired. Single SQL GROUP BY remains an optional follow-up.
  - CI round 1 fixes: added preloaders for `receive-shipment`, `suppliers`, `branches`, and `login-locks`; updated shell render-count tests to await lazy overlays; updated the preload guard. All rerun checks passed.
- 2026-12-19 (first pass, PR #88): optimization work completed as far as safely verifiable. See `docs/perf-optimization-report.md` for details.
  - Phase 0: typecheck, build, bundle, and no-inline-SQL baseline done. DB available. Network counts, latency, EXPLAIN, and read-model parity not measured at that point.
  - Phase 1: reportCache, HTTP integration, App/SSE invalidation, Finance comparison view deps, and tests done.
  - Phase 2: Dashboard and Stock Movement Ledger maps/memos done; lazy shell modals and 4 static screens done. Bundle: 65 -> 56 startup chunks; 233.3 -> 203.6 kB gz. Optional matrices: no `products.find` remained, so no change was needed.
  - Phase 3: independent statement/analysis reads parallelized; branch matrices bounded Promise.all (cap 4); fiscal-year snapshot header/list parallel done. Server response cache and read-model wiring deferred.
  - Phase 4: migration 0105 and schema.sql mirror done; replay test passed in a throwaway DB; not applied to the dev database. EXPLAIN and write-overhead not measured.
  - Verification: tsc, build, bundle, no-inline-SQL, reportCache 7/7 at that time, apiDedup, registerRefreshDomains, accounting statements, analysis, and schema/route guards passed.
- 2026-12-19: Master note created. Base commit `e860cd2`.

## 6. Current remaining items / blockers
- No open plan items, follow-ups or blockers. All phase checkboxes and all four optional follow-ups are closed. Migrations 0105 and 0106 are applied to the local development database `inventory_db`; production is untouched.
- The production-volume benchmark is synthetic (1.325M rows), not a copy of real production data; write medians have the warm-order caveat noted in 4.4. Monitor production write latency after applying 0105/0106 to production.
- Stock Valuation/Reorder/Damaged client-side matrix rework remains an optional audit item outside this follow-up set.
- Browser evidence: authenticated counts and Refresh behavior were measured for Dashboard, Company Overview and Finance Dashboard, including hidden-screen requests during header Refresh. Other screens were not individually measured in a browser. Server response cache hits were proven by targeted tests and by the production-browser Refresh check after 3.7 (5/5 cached statement requests hit; cached-route time 1,632 -> 211 ms); the main browser table was taken before 3.7 was added.
