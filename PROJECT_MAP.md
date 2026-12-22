# PROJECT MAP — durable orientation

> Written 2026-12-01 against commit `5fd7604` on `main`. Read this first after a
> chat or model change: it is the map, not the log. Where this file disagrees
> with the code, **the code wins** — then fix this file in the same commit.
>
> The chronological decision log is `SESSION_NOTES.md`; the short current-state
> page is `SESSION_HANDOFF.md`; the deep architecture notes are `handoff.md`
> and `docs/`.

---

## 0. The canonical working copy (read this before touching anything)

The code lives in **WSL**: `wsl.exe -d Ubuntu-24.04 -u clientadmin -- bash -lc 'cd /home/clientadmin/isp-live && …'`.

`D:\inventory-dev\ISP-Inventory-Management-System` is a **stale duplicate**. Only
`.build-staging/` under it is used (the verify harness, screenshots, throwaway
scripts). Do not edit, test, build or commit in the Windows folder — work that
landed there once had to be copied into the WSL clone by hand and cost a
session.

The dev database also lives in WSL (`127.0.0.1:5432`). `localhost` on Windows
resolves to IPv6 and does not reach it; from Windows use the distro address
(`wsl.exe -d Ubuntu-24.04 -u clientadmin -- hostname -I`).

---

## 1. What the system is

An enterprise, multi-branch **ISP ERP**: inventory and stock, serial/device
tracking, procurement, sales, fixed assets, two-sided warranty, HR/payroll and
a full double-entry accounting core with Nepali (Bikram Sambat) fiscal support.

Single repository, single `package.json`. Not a monorepo and not Next.js.

---

## 2. Stack

| Layer | Choice |
| --- | --- |
| Client | React 19, TypeScript 5.8 (strict), Vite 6, Tailwind CSS 4, lucide-react |
| Server | Node 24, Express 4, `pg`, helmet, compression, pdfmake, exceljs |
| Database | PostgreSQL (tested on 18), 160 top-level tables + monthly partitions |
| Shared state | Redis 7 (required by any production boot) |
| Tests | `node:test` via `tsx`, real HTTP + real PostgreSQL |
| Build | `vite build` + `esbuild` server bundle to `dist/server.cjs` |

---

## 3. Repository layout

```
/home/clientadmin/isp-live
├── client/src/          React app (Vite root is client/)
├── server/              index.ts (boot) + src/ (app, routes, controllers, services, models, …)
├── shared/              code and data used by BOTH client and server
├── scripts/             schema.sql, migrations/, seeders, guards, test runner, ops
├── tests/               node:test suites + harness/ + fixtures/
├── docs/                current docs, audits, contracts, ADRs, session notes
├── worklist/            plan notes; parked.md holds triggers for deferred work
├── mobile-expo/         separate Expo app (excluded from root tsconfig)
├── AGENTS.md            rules that agents must follow (guards, ownership boundary)
├── README.md            installation, deployment, feature reference
├── SESSION_HANDOFF.md   one-page current state / gates / port gotcha
├── SESSION_NOTES.md     chronological decision log (current state block on top)
├── handoff.md           long-form architecture reference
└── UPDATEPROCESS.md     production patching / migration / rollback procedure
```

Sizes at `5fd7604`: 1,328 tracked files; 284 under `server/src`; 328 under
`client/src`; 381 `*.test.ts` files; 78 migrations.

---

## 4. Server (`server/src`)

### Boot

- `server/index.ts` — the only entry. Validates `AUTH_TOKEN_SECRET` in
  production, resolves the first-launch `SETUP_TOKEN`, initialises Redis-backed
  shared state, checks out startup leadership, runs schema/seed **once** across
  workers, starts the SSE subscriber and cache invalidator, warms the pool,
  listens on `0.0.0.0:PORT`, attaches the lifecycle (fail-boot exits 1, signals
  drain then exit 0).
- `server/src/app.ts` — composition root **and** compatibility facade. New code
  imports from the owning module, not from here.
- `server/src/boot/dbBoot.ts` — applies `scripts/schema.sql`, seeds reference
  data and the permission matrix.

### Request pipeline (order matters)

```
httpMetrics
→ read-routing context (SCALE-3: a request that writes stays on the primary)
→ helmet (CSP off only on the dev server) / compression / JSON limits
→ /api: authenticateUser
→ /api: apiKeyAuth (partner keys become a synthetic principal)
→ public-route bypass (login, setup, forgot-password, /v1/auth/*, health)
→ /api/sync/*: requireSseAuth (+ per-IP cap on the stream)
→ requireAuth
→ requirePostgres
→ bumpStateVersionOnWrite
→ enforceFiscalYearWriteAccess
→ enforceOperationalPermissions
→ enforceBranchAccess
→ domain routers (registerAllRoutes)
→ errorHandler (last)
```

`createApp()` builds everything up to the routers; `registerAllRoutes()`
registers 23 route modules then the error handler.

### Layering (enforced, not advisory)

| Layer | Owns | Must not |
| --- | --- | --- |
| `routes/*.routes.ts` | thin forwarders | hold logic |
| `controllers/*.controller.ts` | HTTP, validation, auth, audit, response shape | contain SQL |
| `services/*.service.ts` | business logic, transactions | contain raw SQL outside repos |
| `models/*.repo.ts` | **every SQL string + param builder** | make HTTP decisions |
| `middleware/` | auth, PG gate, fiscal gate, RBAC, branch scope, SSE auth/limits | — |
| `state/` | runtime mirrors, cache invalidation, shared store, locks | — |
| `db/` | transactions, after-commit queue, read routing, metrics | — |
| `errors/` | `ApiError` + central handler | — |

- `pgPool` is the primary pool; `withTransaction` retries deadlock (`40P01`) and
  serialization (`40001`) failures three times with jitter.
- `db/afterCommit.ts` is an `AsyncLocalStorage` queue: SSE broadcasts and audit
  mirror writes run only after `COMMIT` and are discarded on rollback. One queue
  per attempt, so a replay cannot re-announce aborted work.
- `db/readRouting.ts` sends replica-eligible reads to `DATABASE_READ_URL` while
  lag is under `REPLICA_MAX_LAG_MS`; a write in the request pins it to primary.

### State, cache and realtime

- `state/runtimeState.ts` holds ESM live-binding mirrors of business tables
  (read caches and the PG-down fallback).
- `state/cacheInvalidation.ts` fans reference-cache writes out to every worker.
  The permission matrix, overrides and set grants use the reserved name
  `permissions`; `permission_epoch` + a 1 s poll close the pub/sub message-loss
  gap.
- `realtime/sse.ts` broadcasts `{domain, dataVersion}` over SSE; clients
  re-fetch only that domain (or the targeted register).
- Redis is required in production (`assertSharedStateForWorkers`); dev and unit
  tests may use the in-process store.

### Accounting engine (`services/accounting.service.ts`)

`postJournal(client, input)` validates:
1. a branch, an existing branch, ≥2 lines (cap `MAX_JOURNAL_LINES`), ≤
2. each account exists, is active, and is not owned by another branch,
3. each line has exactly one of debit/credit, a valid active cost centre,
4. a **control account line must carry the matching `subledgerType` and a
   party**; a non-control line must not carry one,
5. debits == credits, positive total,
6. every control account has an active subledger book,
7. the period is open (`ensureOpenPeriod`, `FOR SHARE` so a close cannot land
   between the read and the insert) and the journal month partition exists.

Then it allocates the journal number, writes header + lines + subledger entries.
`postJournalLegs` is the leg-based wrapper used by domain posting services.
`reverseJournal` writes the contra. `fiscal_year_balances` snapshots are
immutable; a close takes `FOR SHARE` on the fiscal-year row.

Invariant: **a control account always equals the sum of its party subledger.**
Proved across every posting path by `tests/controlAgreement.test.ts` and checked
by `npm run check:control-agreement` (CI + weekly restore job).

### Data model (grouped)

- Masters: `branches`, `users`, `fiscal_years`, `suppliers`, `categories`,
  `product_groups`, `products`, `uom`, `locations`, `customers` (in
  `customer_records`), `sales_agents`, `areas`, `bill_terms`, `lenders`.
- Inventory: `inventory_stock`, `serial_log` (partitioned), `stock_operations`
  (partitioned), `damage_records`, `shipments`, `fixed_assets`,
  `asset_lifecycle_events`, `warranty_coverages`, `warranty_claims`,
  `customer_device_records`, `branch_stock_balances`.
- Trade: `purchase_orders`, `purchase_invoices` (partitioned), `vendor_payments`,
  `sales_invoices` (partitioned), `customer_payments`,
  `customer_payment_allocations`, `purchase_returns`, `sales_returns`,
  `payment_settlements`.
- Accounting: `gl_account_groups`, `gl_accounts`, `gl_subledgers`, `gl_periods`,
  `gl_journals` + `gl_journal_lines` (partitioned, append-only), registries,
  `gl_subledger_entries` (partitioned), `gl_party_period_balances`,
  `gl_period_balances`, `fiscal_year_balances`, `gl_budgets*`,
  `gl_recurring_*`, `gl_close_*`, `daily_cash_closes`, `bank_statement_lines`,
  `bank_reconciliation_sessions`, `party_reconciliation_*`,
  `cheque_instruments`, `accounting_outbox`.
- HR: `employees` plus ~40 `hr_*` / `payroll_*` tables.
- Platform: `api_keys`, `api_key_audit_logs`, `integration_partners`,
  `external_refs`, `integration_inbox/outbox/delivery_attempts`,
  `mobile_*`, `idempotency_keys`, `document_identity_registry`,
  `permission_*`, `app_settings`, `user_preferences`, `audit_logs`,
  `transaction_logs`, `read_model_outbox`.

Partitioned tables: `gl_journals`, `gl_journal_lines`, `gl_subledger_entries`,
`stock_operations`, `serial_log`, `sales_invoices`. Monthly children are created
on demand; each has a `_default` child declared in `schema.sql`.

---

## 5. Cheque register (the most recent feature, commits `8f452e1`→`5fd7604`)

Two sources, one register (`models/chequeRegister.repo.ts`):

- **VOUCHER** — a posted journal carrying a cheque number. Status is derived:
  a matched bank-statement line is `CLEARED`, a future cheque date is `PENDING`,
  otherwise `UNCLEARED`. Read-only here; correct the voucher instead.
- **MANUAL** — a row in `cheque_instruments`. Captured by hand, or captured from
  the credit sale / credit purchase it arrived with.

Lifecycle:

```
UNCLEARED ──PATCH status=CLEARED (+ clearedOn)──▶ CLEARED ──POST /:id/post──▶ posted journal
     └──────────── POST /:id/cancel (reason) ─────▶ CANCELLED (invoice stays unpaid)
```

- A CHEQUE sale/purchase posts the invoice **as credit** — no payment row at the
  event; `recordChequeInstrument` stores number, AD/BS date, bank, amount, party
  and the source document, inside the invoice transaction.
- `postChequeClearance` writes: received = Dr bank / Cr AR control (+ customer
  subledger); issued = Dr AP control (+ supplier subledger) / Cr bank. It links
  `posted_journal_id` and `settlement_account_id`, and settles the linked invoice
  (`amount_paid`, `PAID`/`PARTIAL`, method `CHEQUE`) in the same transaction.
- Posting defaults come from posting roles; a missing role, inactive or
  non-bank/cash settlement ledger refuses with a named reason.
- The invoice forms capture the same instrument fields as the register's
  "Add cheque" dialog through the shared `ChequeInstrumentFields` component:
  number, date, direction (shown but locked to the document), branch,
  payee/drawer, bank, amount and notes. The drawer defaults to the customer or
  supplier, but the name written on the paper is what is stored.
- A vendor bill may be settled at the counter: **Credit**, **Cash**, **Bank
  transfer** or **Cheque**. Cash and bank post a vendor payment (CP/BP number)
  in the same transaction as the bill, so AP nets to zero but the vendor ledger
  keeps the payable and its settlement; a cheque keeps the bill unpaid until
  the register posts its clearance.
- Every write is `gl-post` gated and branch-scoped. A posted cheque's money
  fields are fixed (reverse the journal first); a cancelled cheque is closed; a
  posted cheque cannot be deleted.
- Endpoints: `GET/POST /api/accounting/cheques`,
  `PATCH/DELETE /:id`, `POST /:id/post`, `POST /:id/cancel`.
- UI: `client/src/features/finance/ChequeRegister.tsx` — Actions column (edit,
  delete), clearance/posting/cancel dialogs, modal reuse.
- Tests: `tests/chequeRegister.api.test.ts` (16 cases).

---

## 6. Client (`client/src`)

- `main.tsx` — mounts under `AppErrorBoundary` → `AppProviders`; preloads the
  initial screen and keeps the static splash until a real screen commits.
- `App.tsx` — session/scope, permissions, bootstrap data, routing, SSE, the
  action hooks. Chrome and its UI state live in `components/layout/AppShell`.
- `routes/screenRoutes.tsx` — **every tab declared exactly once**, in render
  order, via `screenRoute`; `ScreenRouteProps` is one typed tuple bundle.
  `routes/appRoutes.tsx` owns keep-mounted rendering.
- `routes/appPaths.ts` — canonical URLs; legacy `?tab=` redirects.
- `routes/tabPermissions.ts` — the navigation permission rule used by both the
  sidebar and the route table.
- `services/api/*` — one module per domain, assembled by a barrel; `http.ts`
  owns auth headers, `x-fiscal-year-id`, branch scope, GET dedup, 401 logout and
  the toast contract.
- `services/` — SSE, caches (shipments, branch stock, devices, assets, serial
  register), bootstrap slices.
- `features/` — 42 finance screens, 23 HR, 20 inventory (+ stockops), 14
  settings, 9 procurement, 7 sales, plus dashboard/dev/warranty.
- `utils/registerRefreshDomains.ts` — SSE domain → register refresh mapping,
  source-guarded by `tests/registerRefreshDomains.test.ts`.
- Bundle ceilings are hard: entry 23.375 kB, startup 330 kB. New weight is paid
  for by lazy-loading, never by raising the ceiling.

---

## 7. Shared (`shared/`)

`bsCalendarYears.json` (single patro-verified BS month-length source, read by
client, server, seeder and DB), `businessDate.ts`, `billTerms.ts`,
`depreciation.ts`, `fixedAssetSchedule.ts`, `lineQuantity.ts`, `macAddress.ts`,
`warranty*.ts`, `workplaceCapabilities.ts`, `companyOverview.ts`.

---

## 8. Scripts and verification

- `scripts/schema.sql` — full idempotent schema; mirror of migrations.
- `scripts/migrations/NNNN_*.sql` — immutable once recorded.
- `scripts/run_tests.mjs` — forces `NODE_ENV=test`, runs the suite, then the
  docs-count gate against that run's real total; prints CI annotations on the
  runner.
- `scripts/testShardPlan.{json,mjs}` + `testDurations.json` — time-balanced
  shards; `check:shard-plan` must stay green after adding suites.
- Guards: `check_no_inline_sql`, `check_audit_await`, `check_branch_predicates`,
  `check_no_raw_dialogs`, `check_contract_parity`, `check_bundle_budget`,
  `check:shard-plan`, `check:redis`.
- Ops: `backup.sh`, `restore.sh`, `check_restore_drill.mjs`,
  `verify_fresh_install.mjs`, `smoke_test.mjs`, `check_control_agreement.ts`.
- Seed: `scripts/seed/verificationDataset.ts` is the one demo dataset.

---

## 9. Testing

- `node:test` with `tsx`; suites use **real HTTP against a real PostgreSQL**
  (mostly a throwaway database per suite, from `tests/fixtures/`).
- `tests/fixtures/referenceData.ts` provisions the chart, fiscal year and BS
  dates; importing it at module top binds the pool — load it lazily when a suite
  must control its own database.
- The full suite runs on its OWN database: `TEST_DATABASE_URL` when set,
  otherwise `<database>_test` derived from `DATABASE_URL` (created and
  schema-applied by `scripts/run_tests.mjs`). A URL naming the `.env`
  development database is refused by the runner and at `server/db.ts` import.
  The runner appends `?options=-c%20inventory.allow_ledger_purge%3Don`; a full
  run is ~25 min.
- Suite total is pinned: currently **3,169** tests.

---

## 10. Guards and document pins (move together in one commit)

| Pin | File | Current value |
| --- | --- | --- |
| README table-count claims | `tests/docsTruth.guard.test.ts` | **160** top-level tables |
| Schema declarations incl. partition children | `tests/schema.drift.guard.test.ts` | 168 |
| Live-DB parity | `tests/schemaSource.parity.test.ts` | same 168 definitions |
| Current-state test count | README, `handoff.md`, `SESSION_NOTES.md` | **3,073** |
| Permission operations | `tests/financeMicroPermissions.test.ts` | 72 |
| Feature screens | `tests/registerRefreshDomains.test.ts` | 124 (113 in table, 11 pinned) |

Running `npm test` enforces the docs-count gate; `check:contract-parity` fails a
`/api/v1/*` or `/api/partner/v1/*` route without a line in `docs/contracts/`.

---

## 11. Table-count reconciliation (why three different numbers are all true)

This confusion has bitten before, so it is recorded here:

- **160** — top-level tables declared by `scripts/schema.sql`. This is what the
  README's four claims mean and what `tests/docsTruth.guard.test.ts` pins
  (counted as `CREATE TABLE` lines that are not `PARTITION OF`).
- **168** — every `CREATE TABLE IF NOT EXISTS` block in `schema.sql`, i.e. the
  160 plus eight `_default` partition children. `tests/schema.drift.guard.test.ts`
  pins this.
- **360** — base tables in the *running* dev database: monthly partitions are
  created on demand at runtime, so `information_schema` necessarily reports more
  than the schema file declares.
- **185** — raw occurrences of the string `CREATE TABLE` in the file, including
  comments and DDL inside function bodies. **Never quote this as a table count.**

The README was checked on 2026-12-01: all four claims read 160, the guard passes
3/3, and no correction was needed. The numbers only disagree when the
definitions are mixed.

---

## 12. Live development environment (verified 2026-12-01, `5fd7604`)

- `main == origin/main == 5fd7604eac60e38ac200168f4d9810b566e16557`; tree clean.
- Dev server on `0.0.0.0:3000`; PostgreSQL on `5432`; Redis on `6379` (active).
- `inventory_db` login: `inventory_user` / `securepassword` (superuser on this
  dev cluster; the `postgres` role is **not** this project's login).
- Sign in as `superadmin@example.com` / `Demo@123`.
- Fixtures: 2 party reconciliation sessions `OPEN`; permission overrides exactly
  `usr-auditor gl-view deny` and `usr-frontdesk gl-view grant`;
  `cheque_instruments` 0 rows.
- Windows reaches the app at the distro address (`hostname -I`) port 3000.

---

## 13. Open / parked work

- **Field capture** — offline capture and automatic follow-up into
  devices/invoices (work orders + proof-of-work shipped).
- **Subscription billing** — plan exists, no code.
- **Parked with triggers** (`worklist/parked.md`): `CUST-TRANSFER`,
  `CUST-LOSS`, `CUST-SERIAL`, `STOCK-2`, plus the older A/B/C items.
- Do not reopen a parked item without its recorded trigger; add new evidence to
  `parked.md` first.

---

## 14. Where the detail lives

| Question | Read |
| --- | --- |
| What is the state right now? | `SESSION_HANDOFF.md` |
| Why was this decided? | `SESSION_NOTES.md`, `docs/session-notes/2026.md` |
| How does the architecture work? | `handoff.md` §3–§15 |
| What are the agent rules? | `AGENTS.md` |
| What is the mobile/partner wire shape? | `docs/contracts/mobile-v1.md`, `partner-v1.md` |
| What was audited and when? | `docs/audit-*.md`, `docs/*-audit-*.md` |
| What is planned next? | `worklist/README.md`, `docs/tasks/README.md` |
| How is production patched? | `UPDATEPROCESS.md`, `docs/disaster-recovery-runbook.md` |

---

## 15. Keeping this file true

Update it in the **same commit** as a change to: the request pipeline, the
layering rules, the table-count definitions, the gate list, the test total, the
canonical working copy, or the live dev credentials. A stale map is worse than
none — it sends the next reader to the wrong place with confidence.
