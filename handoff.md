# Project Handoff Document — Inventory Management System

> **Full project analysis, architecture, database relationships, and developer guide.**  
> Updated: 2026-10-29 | Version: 1.7

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [Tech Stack](#2-tech-stack)
3. [Architecture Overview](#3-architecture-overview)
4. [Directory Structure & File Map](#4-directory-structure--file-map)
5. [Database Schema & Relationships](#5-database-schema--relationships)
6. [API Endpoints Reference](#6-api-endpoints-reference)
7. [Authentication & Authorization](#7-authentication--authorization)
8. [Role-Based Access Control (RBAC)](#8-role-based-access-control-rbac)
9. [Frontend Architecture](#9-frontend-architecture)
10. [Key Business Flows](#10-key-business-flows)
11. [Serial Log Register & Dual-Panel Serial Editing](#11-serial-log-register--dual-panel-serial-editing)
12. [Utility Modules](#12-utility-modules)
13. [Configuration & Environment](#13-configuration--environment)
14. [Deployment](#14-deployment)
15. [Known Patterns & Design Decisions](#15-known-patterns--design-decisions)
16. [Quick Reference for New Developers](#16-quick-reference-for-new-developers)

---

## 1. Project Overview

**Inventory Management System** is a full-stack, multi-branch inventory management and enterprise resource planning system built specifically for **ISP/Fiber operations in Nepal**. It supports:

- Multi-branch inventory tracking with inter-branch stock transfers
- Purchase order → Invoice → Goods Receipt workflow
- Serial Log Register: one row per physical device (Device Serial / PON Serial / MAC) with lifecycle history, duplicate prevention, dual-panel conflict resolution, and cross-table cascade corrections
- Two-sided warranty coverage: supplier terms captured at purchase/asset receipt, seller terms captured at issue/sale/exchange, with exact expiry dates and two separate registers
- Fixed asset register with depreciation (Straight Line, Declining Balance, WDV)
- Customer device (ONU/Router) tracking with PON serial, MAC address
- Physical stock audit & reconciliation with variance reports
- Nepali Bikram Sambat (BS) ↔ AD (Gregorian) dual-calendar system
- Fiscal year management with year-end closing wizard
- Document Numbering Setup page for dynamic voucher prefixes/sequences
- VAT purchase register, financial statements, vendor payments sub-ledger & vendor ledger
- 5-step fiscal year closing wizard with IRD audit certificate
- Demo data seeding (`is_demo` flag system) vs. real production data
- Real-time SSE-based multi-user synchronization
- People & HR: employee master, documents, attendance/leave, effective-dated salary structures and the generated payroll run with payslips, register, bank file and the read-only Finance payroll-postings register. Employee self-service has a read-only **My Profile** at `/people/profile`, **My Payslips** at `/people/payslips`, **My Leave** at `/people/leave`, **My Attendance** at `/people/attendance` and **My Documents** at `/people/documents`, all gated on `hr-self-service`: the profile API resolves `employees.user_id` from the session, the payslip API returns only that employee's POSTED/PAID run snapshots and excludes DRAFT/APPROVED runs, the leave API returns only that employee's balances (usage derived from approved requests) and request history, the attendance API returns only that employee's records for the rolling 90 days ending today, and the documents API returns only that employee's vault metadata with a 30-day expiry state and a summary derived from the same rows. All refuse employee/user and document selectors and branch widening, re-apply branch scope and have no write path. The vault has no issue-date column, so `issuedOnAD` is explicitly null rather than using the upload time; downloads reuse the existing authenticated content route with an own-employee check. The HR management register now lives at `/people/attendance-register`. **HR Reports** at `/people/reports` is the read-only analytics screen: session-scoped active headcount by branch/department, current-year leave balances in days, payroll cost by branch/pay period (gross, allowances, deductions, net), overtime by employee/branch/department, and SSF/TDS filing per pay period, all from stored POSTED/PAID payroll run-line snapshots (drafts and approved runs excluded). Attrition counts employees whose stored `separation_date_ad` falls in the selected period, divides by period-start headcount, and returns a null rate with a reason when joining dates make that baseline incomplete; dates are grouped by the employee's current branch and entry does not auto-deactivate the employee. Both report endpoints refuse employee/user/tenant/document selectors and branch widening. **Onboarding & Offboarding** at `/people/lifecycle` completes Phase 4: checklists inherit the employee's branch, offboarding generates the employee's assigned-asset return and linked-account deactivation items, and completing the checklist locks every later write.

---

## 2. Tech Stack

| Layer | Technology | Version |
|---|---|---|
| **Frontend** | React 19 + TypeScript | React 19, TS 5.8 |
| **Styling** | Tailwind CSS 4 | 4.1.x |
| **UI Icons** | Lucide React | 0.5x |
| **Excel I/O** | exceljs | 4.4.x |
| **Build Tool** | Vite 6 | 6.x |
| **Backend** | Node.js + Express | Express 4.21 |
| **Database** | PostgreSQL | 14+ (via `pg` 8.x) |
| **Language** | TypeScript (Full Stack) | 5.8 |
| **Dev Runtime** | tsx | 4.x |
| **Bundler (server)** | esbuild | 0.25 |
| **Process Manager** | PM2 (production) | ecosystem.config.js |
| **Containerization** | Docker (multi-stage) | Dockerfile |

**No ORM is used** — all database queries are hand-written SQL via `pg.Pool` for maximum control and transparency. Every SQL string and param builder lives in the repository layer (`server/src/models/*.repo.ts`); controllers contain no SQL text (enforced by CI — see §15.8).

---

## 3. Architecture Overview

```
┌────────────────────────────────────────────────────────────────────┐
│                        BROWSER CLIENT                              │
│  React 19 SPA (Vite dev server / static dist in production)       │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────────┐  │
│  │ App.tsx   │  │ Feature  │  │Common UI │  │ services/api/    │  │
│  │ (Router)  │→ │ Views    │→ │Components│→ │ (fetch + SSE)    │  │
│  └──────────┘  └──────────┘  └──────────┘  └────────┬─────────┘  │
│                                                       │            │
│  Session: localStorage (auth token, user, theme,      │            │
│           active tab, date mode, permissions matrix)  │            │
└───────────────────────────────────────────────────────┼────────────┘
                                                        │
                              HTTP (fetch) + SSE (/api/sync/stream)
                                                        │
┌───────────────────────────────────────────────────────┼────────────┐
│              Express Server (server/index.ts)         │            │
│  ┌────────────────────────────────────────────────────┤            │
│  │ Middleware Pipeline (in order):                    │            │
│  │  0. helmet (security headers) + JSON body limit   │            │
│  │  1. authenticateUser  (HMAC token → req.user)     │            │
│  │  2. Public route bypass / SSE auth (sseAuth.ts)   │            │
│  │     + per-IP SSE connection cap (sseRateLimit.ts) │            │
│  │  3. requireAuth        (401 if no session)        │            │
│  │  4. requirePostgres    (503 if DB down)           │            │
│  │  5. enforceFiscalYearWriteAccess (423 on closed)  │            │
│  │  6. enforceOperationalPermissions (403 role gate) │            │
│  │  7. enforceBranchAccess    (403 branch scope)     │            │
│  │  8. requirePermission(opId) (per-route operation  │            │
│  │     gate against the permission_matrix table)     │            │
│  └────────────────────────────────────────────────────┤            │
│  ┌──────────────────────────────────────────────────┐ │            │
│  │ API Route Handlers (~130 route registrations)    │ │            │
│  │  - /api/bootstrap (atomic 1-roundtrip sync)      │ │            │
│  │  - /api/auth/*    (login, setup, profile switch) │ │            │
│  │  - /api/products, /api/stock, /api/assets, etc. │ │            │
│  │  - /api/serial-log, /api/inventory/serials/*     │ │            │
│  │  - /api/sync/stream (SSE real-time broadcast)    │ │            │
│  └──────────────────────────────────────────────────┘ │            │
│                          │                             │            │
│  ┌───────────────────────▼─────────────────────────┐  │            │
│  │ PostgreSQL Connection Pool (server/db.ts)       │  │            │
│  │  DATE columns parsed as plain 'YYYY-MM-DD'      │  │            │
│  └─────────────────────────────────────────────────┘  │            │
└───────────────────────────────────────────────────────────────────┘
```

**Key architectural decisions:**
- **Slim composition root**: `app.ts` is a ~260-line facade — `createApp()` (helmet, body
  limit, middleware pipeline), `registerAllRoutes()`, plus re-exports of every historical
  symbol so `import { … } from '../app'` keeps working. The monolith's former contents live
  in focused modules: `state/runtimeState.ts` (shared state as ESM live bindings),
  `boot/dbBoot.ts` (schema sync/seeding), `realtime/sse.ts`, `db/transactions.ts`,
  `services/` (audit, serial edit, doc-number claim, super-admin re-auth) and
  `utils/` (doc numbering, fiscal year, rate limiter).
- **Single bootstrap endpoint** (`GET /api/bootstrap`) returns ALL data in one roundtrip, filtered by `branchId` and `fiscalYearId` query params. Exception (bootstrap trim, 2026-10-08): the three big ledgers — `stockOperations`, `purchaseOrders`, `purchaseInvoices` — are **trimmed from the payload** and hydrated by the client through deferred `GET /api/bootstrap/local?key=<slice>` calls right after bootstrap (the same endpoint the SSE targeted refresh uses), so wholesale consumers keep identical freshness while first paint gets a lighter payload. Follow-up (2026-10-25): the KPI surfaces, vendor-bill open-PO picker and FY closing wizard no longer take those arrays — they read scoped pages (`purchase-orders?status=…&dateFrom…`, `purchase-invoices?page=1&pageSize=1`, `shipments?branchId&dateFrom…`); the movement ledger still takes the deferred slice; global search now issues one bounded, branch/FY-scoped `GET /api/global-search` request per debounced keystroke (5 rows per group, index-backed), so it no longer receives any bootstrap slice. Both the full bootstrap and the targeted `GET /api/bootstrap/local` slices read **live from PostgreSQL** (mirror-drift fix, 2026-10-05): the full payload runs the operational-data fan-out in bootstrap.repo.ts (BOOT-1, 2026-10-26, removed purchase orders, purchase invoices, stock operations and vendor payments from it — the first three fed only the financial summary, which now aggregates in SQL, and no client read the fourth; VOL-3, 2026-10-26, also removed shipments: the register pages through `GET /api/shipments/page` and the shell badges/dashboard/notifications read `GET /api/shipments/overview`, while the FY closing wizard keeps the bounded bare-array `GET /api/shipments` read; VOL-4a, 2026-10-26, removed customers — the national directory (12k modelled, 120k+ target) is served only by the paged, trigram-searchable, branch-scoped `GET /api/customers`, and the pickers fetch ≤20 matches; VOL-4b, 2026-10-26, removed customer devices — the register pages through `GET /api/customer-devices/page`, its KPI cards read `/overview`, and the warranty directory of the time read a paged CPE + fixed-asset union from `/warranty` (that derived union was retired in WTY-6; see §6.4), so the per-unit table no longer rides a login; ASSET-1, 2026-10-27, removed fixed assets — the two registers page through `GET /api/fixed-assets/page`, the dashboard/statements/closing wizard read `/overview` (formula totals from the same shared depreciation function the registers render), the deployment pickers read the bounded `/available` list, and a panel resolves one row via `/lookup`, so the table that grows for the life of the business no longer enters first paint); targeted slices resolve through the same `BOOTSTRAP_TABLES` column mappings (`fetchBootstrapSlice`), the permission matrix via its own SELECT, appSettings via the settings-repo SELECT. The in-memory mirrors are only the operational cache that controllers write/mutate through — never the serving layer for bootstrap reads — so a manual DB edit, a second server instance or a missed cache refresh can never be served stale (live-read failure falls back to the operational-data query, then the cache).
- **In-memory runtime caches** are hydrated from PostgreSQL on startup (via the single `CACHE_LOADS` list in `server/src/app.ts`) and fully re-read from PostgreSQL after every successful mutating API call (an automatic hook re-reads all cache tables before the write response is sent). The arrays are declared `readonly` so the typechecker rejects any hand-maintained mirror mutation — PostgreSQL is the only place writes land, and caches are always re-derived from it.
- **SSE (Server-Sent Events)** for real-time sync: all connected clients get a `broadcastChange()` notification on any mutation, triggering a re-fetch. Every mutation broadcast is tagged with a client `domain` (`server/src/syncDomains.ts`); a recognized domain re-fetches ONLY its bootstrap slice, any unrecognized event falls back to a full bootstrap. Reliability (2026-10-05 sync improvements): reconnects back off exponentially (1s→30s ±20% jitter) with immediate retry on tab-visibility/network recovery; on reconnect and during stream outages (30s `/api/sync/version` polling) the client reconciles the server `dataVersion` against the last applied version and refreshes if mutations were missed; a `BroadcastChannel` relays events + logout across tabs of the same browser; permission-matrix, app-settings, document-number and audit-trail mutations broadcast their own domains so those slices never lag.
- **Server-side permission matrix**: the authoritative matrix lives in the `permission_matrix` table (seeded from the same defaults as the client at startup); clients cache it via the bootstrap payload.
- **Repository layer**: all SQL lives in `server/src/models/*.repo.ts`; controllers execute repo-owned constants and builders only. Enforced in CI by the no-inline-SQL guard (§15.8).
- **Transaction-retry counters for monitoring** (`db/transactionMetrics.ts`): every replay is counted (`total`, `deadlock`, `serializationFailure`, `lastRetryAt`, `lastCode`) and reported on the public liveness endpoint `GET /api/health` under `transactionRetries`, because that endpoint stays reachable while PostgreSQL is down — which is when contention matters. Counters are process-local rate signals (reset on restart), counts only, never request data.
- **Deadlock replay in `withTransaction`** (`db/transactions.ts`): PostgreSQL aborts one participant of a deadlock (SQLSTATE `40P01`) or a serialization conflict (`40001`) by design — nothing that attempt wrote survives — so the runner replays the whole callback, up to three attempts with a short jittered backoff, and logs a warning per retry. Accounting postings contend on shared fiscal-year/period rows; without this, one of two correct concurrent requests surfaced as a 500 (and made `accounting.api` flaky in the parallel suite). Callbacks must stay replay-safe: DB work only, no external side effects. `errorHandler.ts` keeps PostgreSQL's lock-cycle `detail` in the log so an exhausted retry is diagnosable. The statement reads replay through the same loop (`withReadReplay`, same codes, same three attempts, same counters): the posting path provisions a month partition on demand, which is DDL on the journal parents, so a concurrent statement read can be the deadlock victim even though it only holds `AccessShareLock` — a pure read loses nothing by being re-run and must not answer 500. The replay also wraps the ledger reads that sit outside the statement builders — AR/AP aging, the cash book and bank position, the journal list and detail, and the fiscal-year close snapshot — because those read the same journal parents the partition DDL locks.
- **HTTP hardening**: helmet security headers (LAN-safe config — HSTS off on plain HTTP), enforced `JSON_BODY_LIMIT` with 413 passthrough in the error handler, authenticated SSE (`sseAuth.ts` accepts header or `?token=` for EventSource), per-IP concurrent SSE cap (`sseRateLimit.ts`), and login/forgot-password rate limiting (`authRateLimit.ts`) with per-IP + failure-only global per-account buckets.
- **Schema integrity**: `tests/schema.drift.guard.test.ts` compares every `scripts/schema.sql` CREATE TABLE block against the live database's columns on every test run (skips without a DB), so runtime DDL and the schema script can never silently diverge. When adding a column, update BOTH schema.sql and `boot/dbBoot.ts`.

---

## 4. Directory Structure & File Map

The project follows a layered `client/` + `server/` architecture (Express app
instantiation in `server/src/app.ts`, network bootstrap in `server/index.ts`,
thin route registration → controllers → services, structured `ApiError`
handling through a central error middleware).

```
ISP-Inventory-Management-System/
├── client/                            # Frontend (Vite root)
│   ├── index.html                     # SPA entry (vite root is client/)
│   └── src/
│       ├── components/                # Shared, reusable UI elements
│       ├── contexts/                  # React context providers
│       ├── features/                  # Feature modules (inventory, procurement, ...)
│       ├── services/                  # API client (api.ts)
│       ├── types/                     # Shared data structures (vocabulary of the system)
│       └── utils/                     # Frontend helpers (permissions, depreciation, ...)
│
├── server/
│   ├── index.ts                       # Network bootstrap: createApp → registerAllRoutes →
│   │                                  #   syncDatabaseAndIndexes → listen → vite/static serving
│   ├── db.ts                          # PostgreSQL pool (DATE override, DATABASE_URL)
│   └── src/
│       ├── app.ts                     # Slim composition root (~260 lines): createApp() with
│       │                              #   helmet + JSON body limit, middleware pipeline,
│       │                              #   registerAllRoutes() + terminal error handler;
│       │                              #   facade re-exporting every historical symbol
│       ├── state/runtimeState.ts      # Shared runtime state as ESM live bindings + accessors,
│       │                              #   CACHE_LOADS + hydrateOperationalData/refresh
│       ├── boot/dbBoot.ts             # syncDatabaseAndIndexes: full schema DDL sync (54 tables),
│       │                              #   seedInitialPostgresData, permission matrix load,
│       │                              #   serial-log backfill
│       ├── realtime/sse.ts            # sseClients Set + broadcastChange (SSE fan-out)
│       ├── db/transactions.ts         # withTransaction / withConnection helpers
│       ├── services/                  # Core business logic — unit-tested (see tests/)
│       │   ├── damage.service.ts
│       │   ├── serialEditCapture.service.ts
│       │   ├── serials.service.ts
│       │   ├── serialEdit.handler.ts  # handleUpdateSerials + runSerialEditCapture (moved out of app.ts)
│       │   ├── audit.service.ts       # logAuditEvent
│       │   ├── serverDocNumber.ts     # atomic doc-number claim (UPDATE … RETURNING)
│       │   └── superAdminAuth.service.ts # Super Admin re-auth gate
│       ├── utils/                     # Shared server helpers
│       │   ├── copyHelpers.ts         # withPrepended/withAppended/withReplaced/withSorted
│       │   ├── rateLimiter.ts         # sliding-window limiter (login + SSE caps)
│       │   ├── docNumber.ts           # transaction-id generator + issueNextDocNumber
│       │   └── fiscalYear.ts          # toCalendarDate / FY resolvers (pure)
│       ├── config/                    # Seed/config data
│       │   ├── bsCalendar.ts          # BS calendar constants, fallback cache, helpers
│       │   └── seedData.ts            # Company profile, doc numbering, master data, demo users
│       ├── controllers/               # HTTP orchestration (route → controller → service);
│       │                              #   every route forwards to a controller fn whose
│       │                              #   rejection flows to the central error handler
│       │   ├── auth.controller.ts
│       │   ├── inventory.controller.ts / procurement.controller.ts / admin.controller.ts /
│       │   ├── masterdata.controller.ts / shipments.controller.ts / misc.controller.ts /
│       │   └── reports.controller.ts / sync.controller.ts / permissions.controller.ts /
│       │       bootstrap.controller.ts / permissions.core.ts
│       ├── errors/                    # Structured error handling
│       │   ├── ApiError.ts            # throw new ApiError(status, message)
│       │   └── errorHandler.ts        # Central middleware converting ApiError → JSON;
│       │                              #   also passes body-parser 4xx through (413 on
│       │                              #   oversized JSON instead of a masked 500)
│       ├── middleware/                # Middleware chain
│       │   ├── auth.ts                # scrypt hashing, HMAC tokens, session helpers
│       │   ├── index.ts               # auth, PG gate, fiscal lock, RBAC, matrix perms, branch scope
│       │   ├── sseAuth.ts             # SSE auth: HMAC token via header OR ?token= (EventSource)
│       │   ├── sseRateLimit.ts        # per-IP concurrent SSE stream cap (revoke-on-close)
│       │   ├── authRateLimit.ts       # login/forgot-password brute-force limiter
│       │   └── cacheRefreshHook.ts    # write → operational-cache refresh middleware
│       ├── models/                    # Repository layer — every SQL string + param builder lives here
│       │   ├── bootstrap.repo.ts      # Bootstrap fetches + serial history parsing
│       │   ├── columnMappings.ts      # Per-table column mappings (single source)
│       │   ├── masterdata.repo.ts     # Master-data SQL (products, suppliers, branches, customers, …)
│       │   ├── procurement.repo.ts    # PO / purchase-invoice / vendor-payment / ledger SQL
│       │   ├── shipments.repo.ts      # Inter-branch transfer, receipt and cancel-restore SQL
│       │   ├── misc.repo.ts           # Audit trail, txn logs, approval-request lifecycle SQL
│       │   ├── admin.repo.ts          # Admin maintenance, BS-calendar, doc numbering, company profile SQL
│       │   ├── inventory.repo.ts      # Stock, stock ops, assets, CPE devices, serial lookup/log SQL
│       │   ├── auth.repo.ts           # User lookup / super-admin setup / password SQL
│       │   ├── reports.repo.ts        # Financial-summary SQL + composable FY/branch WHERE-scope builders
│       │   └── permissions.repo.ts    # Permission-matrix transaction SQL
│       └── routes/                    # Endpoint layout — every route is a thin forwarder
│           ├── auth.routes.ts / bootstrap.routes.ts / inventory.routes.ts / procurement.routes.ts /
│           ├── shipments.routes.ts / masterdata.routes.ts / admin.routes.ts / fiscal.routes.ts /
│           └── reports.routes.ts / sync.routes.ts / permissions.routes.ts / misc.routes.ts
│
├── server.ts                          # Root shim → re-exports server/src/app
│                                      #   (legacy entry compatibility)
└── tests/                             # Unit + integration tests (node:test) for services,
                                        #   repo query builders, HTTP middleware and the
                                        #   drift/concurrency guards — 3709 tests; CI runs
                                        #   tsc + npm test + the source guards + the
                                        #   production build + the boot-timing gate +
                                        #   npm audit on every push/PR
                                        #   (.github/workflows/ci.yml). The PostgreSQL 18
                                        #   service container lets ALL tests run in CI; the
                                        #   two unconditional skips are Windows-only
                                        #   real-signal checks, so CI is skip-free.
│
├── src/
│   ├── App.tsx                        # Root React component: data state, CRUD handlers,
│   │   │                             #   tab routing, SSE subscription, bootstrap hydration
│   │   │                             #   (shell chrome moved to AppShell since A2)
│   │
│   ├── main.tsx                       # ReactDOM.createRoot entry point
│   ├── index.css                      # Tailwind CSS v4 import + custom CSS vars
│   ├── vite-env.d.ts                  # Vite type declarations
│   │
│   ├── types/
│   │   └── index.ts                   # All TypeScript interfaces (~780 lines)
│   │       ├── CompanyProfile, User, UserRole, Supplier, Branch
│   │       ├── Product, Category, UnitOfMeasure
│   │       ├── InventoryStock, DamageRecord
│   │       ├── Asset (Fixed Asset), POLineItem, PurchaseOrder
│   │       ├── PurchaseInvoiceItem, PurchaseInvoice
│   │       ├── Shipment, ShipmentItem
│   │       ├── StockOperation, PulloutItem, SaleItem, ConsumableIssueItem
│   │       ├── CustomerDeviceRecord, CustomerRecord, SerialLogEntry
│   │       ├── SerialLookupResult, SerialEditPayload
│   │       ├── ApprovalRequest, FiscalYear
│   │       ├── AuditLog, TransactionLog, FinancialSummary
│   │       ├── LocationRecord, DocumentNumberConfig
│   │       └── BootstrapState (full sync payload type)
│   │
│   ├── services/
│   │   └── api.ts                     # Frontend API client (~1,150 lines)
│   │       ├── fetchJson()            # Core HTTP helper with auth headers
│   │       ├── subscribeToSyncStream() # SSE connection manager
│   │       ├── api.getBootstrapState() # Single atomic data fetch
│   │       ├── api.login()            # Auth endpoints
│   │       ├── api.getSerialLog() / createSerialLogEntry()
│   │       ├── api.updateDeviceSerials()      # Single serial correction
│   │       ├── api.lookupSerial()             # Live conflict lookup while typing
│   │       ├── api.updateDeviceSerialsDual()  # Two-device dual correction / swap
│   │       └── ... all other CRUD methods
│   │
│   ├── utils/
│   │   ├── nepaliCalendar.ts          # BS ↔ AD calendar conversion engine
│   │   │   ├── adToBS() / bsToAD()
│   │   │   └── BS year data: 2078–2085
│   │   ├── depreciation.ts            # Fixed asset depreciation calculator
│   │   │   └── Supports: STRAIGHT_LINE, REDUCING_BALANCE, DECLINING_BALANCE, WRITTEN_DOWN_VALUE
│   │   ├── documentNumbering.ts       # Auto document number generation (22 doc types)
│   │   ├── permissionMatrixData.ts    # APP_ROLES (9) + DEFAULT_PERMISSIONS_MATRIX (64)
│   │   ├── permissions.ts             # RBAC engine
│   │   │   ├── isOperationAllowed()   # checks server matrix → localStorage → defaults
│   │   │   ├── canUserSeeAllBranches() / getAllowedBranchIds()
│   │   │   └── setServerMatrix() / savePermissionsMatrix()
│   │   ├── sessionCache.ts            # Client-side session persistence
│   │   │   └── saveRecentBootstrapCache() (instant 0ms UI load)
│   │   ├── warrantyCapture.ts         # Exact-expiry prefill + explicit per-unit covered switch (WTY-4/5)
│   │   ├── nprFormat.ts               # Multi-currency formatting (configurable code/locale/position)
│   │   ├── companyProfile.ts          # Company profile helpers
│   │   ├── exportUtils.ts             # CSV/Excel export helpers
│   │   └── logoImage.ts               # Default logo image constants
│   │
│   ├── components/
│   │   ├── layout/
│   │   │   ├── AppShell.tsx           # Chrome + its own state (sidebar, modals, notifications,
│   │   │   │                          #   dismissed ids, shortcuts); renders App's workspace
│   │   │   │                          #   element unchanged, so shell UI never re-renders tabs
│   │   │   ├── Header.tsx             # Top bar: profile switch, notifications, date mode, search
│   │   │   └── Sidebar.tsx            # Left navigation rail with 25+ menu items
│   │   │
│   │   └── common/
│   │       ├── LoginModal.tsx          # Super Admin first-launch setup & login
│   │       ├── ProfileSwitchModal.tsx  # Impersonate/switch user profiles
│   │       ├── NotificationCenter.tsx  # Audit event feed
│   │       ├── GlobalSearchModal.tsx   # Ctrl+K global search
│   │       ├── BarcodeScannerModal.tsx # Alt+B barcode scanner
│   │       ├── DatabaseSetupBanner.tsx # DB connection status banner
│   │       ├── ClearDemoDataView.tsx   # Admin: delete is_demo=TRUE rows
│   │       ├── TablePagination.tsx     # Reusable pagination component
│   │       ├── DialogProvider.tsx      # App-wide dialog primitives
│   │       ├── DocumentLetterhead.tsx  # Printable letterhead for documents
│   │       ├── FiscalYearSelect.tsx    # Reusable fiscal-year dropdown
│   │       └── HelpDocumentation.tsx   # In-app help center
│   │
│   └── features/
│       ├── dashboard/
│       │   └── Dashboard.tsx           # KPI cards, charts, recent activity
│       │
│       ├── inventory/
│       │   ├── ProductManagement.tsx    # Product catalog CRUD
│       │   ├── BranchStockTracking.tsx  # Per-branch stock levels
│       │   ├── ReorderStockTracking.tsx # Low stock alerts & reorder
│       │   ├── DamagedStockTracking.tsx # Damage records lifecycle
│       │   ├── StockOperations.tsx      # Stock out, pullout, consumable issue, manual adjust
│       │   ├── StockMovementLedger.tsx  # Full transaction history log
│       │   ├── SerialLogRegister.tsx    # Per-device serial register with dual-panel editing
│       │   ├── StockValuation.tsx       # Inventory value reports
│       │   ├── PhysicalStockAudit.tsx   # Physical count & variance reconciliation
│       │   ├── CategoryManagement.tsx   # Product category CRUD
│       │   ├── UomManagement.tsx        # Unit of Measure CRUD
│       │   ├── SupplierWarrantyRegister.tsx # Suppliers coverage register (WTY-6)
│       │   ├── SellerWarrantyRegister.tsx   # Sellers coverage register (WTY-6)
│       │   ├── warranty/                    # Shared coverage register + audited edit modal
│       │   ├── ImportStock.tsx          # CSV import of stock data
│       │   ├── ExportStock.tsx          # CSV/Excel export of stock
│       │   └── ProductSearchBar.tsx     # Reusable product search component
│       │
│       ├── procurement/
│       │   ├── SuppliersManagement.tsx  # Supplier directory CRUD
│       │   ├── PurchaseOrders.tsx       # PO creation with line items
│       │   ├── PurchaseInvoices.tsx     # Supplier invoices with device serials
│       │   ├── ReceiveInboundWarehouse.tsx # Goods receipt with serial verification
│       │   └── Shipments.tsx            # Inter-branch shipments
│       │
│       ├── sales/
│       │   ├── CustomerMasterDirectory.tsx  # Customer directory CRUD
│       │   ├── CustomersManagement.tsx      # Device assignment to customers
│       │   └── ImportCustomers.tsx          # CSV import of customers
│       │
│       ├── finance/
│       │   ├── FixedAssetRegister.tsx       # Fixed assets & depreciation
│       │   ├── FinanceDashboard.tsx         # Ledger-backed finance landing dashboard
│       │   ├── VatRegister.tsx              # VAT purchase register
│       │   ├── DepreciationRegister.tsx     # Depreciation schedule reports
│       │   ├── VendorLedger.tsx             # Vendor ledger & payments report
│       │   ├── VendorOpeningBalances.tsx    # Vendor opening balance management
│       │   ├── DocumentNumbering.tsx        # Document Numbering Setup (voucher prefixes/sequences)
│       │   ├── NepaliFiscalManagement.tsx   # BS fiscal year settings
│       │   ├── FiscalYearClosingWizard.tsx  # 5-step year-end closing wizard + FY periods table
│       │   ├── OpeningStockManager.tsx      # Opening stock balances per fiscal year
│       │   ├── BsCalendarUtility.tsx        # BS calendar seeding & lookup
│       │   └── AuditTrailReports.tsx        # Audit log reports & CSV export
│       │
│       └── settings/
│           ├── BranchesManagement.tsx        # Branch CRUD
│           ├── CompanySetupManagement.tsx    # Company profile (logo, PAN, address)
│           ├── UsersManagement.tsx           # User CRUD with role assignment
│           ├── PermissionManagement.tsx      # Permissions matrix editor (persisted to PostgreSQL)
│           ├── UserPermissions.tsx           # Per-user grants/denies above the role matrix (Super Admin)
│           ├── PermissionSetsPanel.tsx       # Reusable grant bundles: create/edit/delete + members (Super Admin)
│           ├── ApprovalWorkflowCenter.tsx    # Multi-tier approval workflow
│           ├── LocationsManagement.tsx       # Physical locations CRUD
│           └── DataRecalculationMaintenance.tsx # Admin: recalculate stock, assets, calendar, FY links
│
├── scripts/
│   ├── schema.sql                     # Full PostgreSQL schema (48 tables, idempotent)
│   ├── setup_db.js                    # Node.js database setup & seed runner
│   ├── setup_postgres.sh              # Shell: auto-install & configure PostgreSQL
│   ├── seed/                          # Verification dataset (2 FYs, 4 branches, ledger targets)
│   ├── integrity_check.mjs            # Database integrity verification
│   ├── check_no_inline_sql.ts         # CI guard: fails the build if controllers contain raw SQL
│   └── seed_verification_data.ts      # Full reset & re-seed (preserves BS calendar)
│
├── package.json                       # Project manifest
├── tsconfig.json                      # TypeScript configuration
├── vite.config.ts                     # Vite build config with manual chunks
├── ecosystem.config.js                # PM2 production process manager config
├── Dockerfile                         # Multi-stage Docker build
├── UPDATEPROCESS.md                   # Update/change log & production maintenance guide
```

---

## 5. Database Schema & Relationships

### 5.1 Tables Overview (48 tables)

| # | Table | Purpose | Key Columns |
|---|---|---|---|
| 1 | `branches` | Branch/warehouse master | id (PK), code (UNIQUE), name, is_headquarters, is_demo |
| 2 | `users` | User accounts | id (PK), email (UNIQUE), password, role, branch_id (FK→branches) |
| 3 | `fiscal_years` | Fiscal year periods | id (PK), code (UNIQUE), start_date_ad, end_date_ad, is_current, is_closed |
| 4 | `suppliers` | Supplier directory | id (PK), name, pan_vat_number |
| 5 | `categories` | Product categories | id (PK), name (UNIQUE), code (UNIQUE), is_special_tracked |
| 6 | `products` | Product catalog | id (PK), sku (UNIQUE), product_group, requires_serial_tracking, depreciation_method, depreciation_rate |
| 7 | `inventory_stock` | Per-branch stock levels | id (PK), product_id (FK→products), branch_id (FK→branches), quantity_on_hand |
| 8 | `damage_records` | Damage lifecycle tracking | id (PK), product_id (FK→products), branch_id (FK→branches), status, fiscal_year_id (FK→fiscal_years) |
| 9 | `fixed_assets` | Fixed asset register | id (PK), tag_number (UNIQUE), product_id (FK→products), branch_id (FK→branches), depreciation_method |
| 10 | `purchase_orders` | Purchase orders | id (PK), po_number (UNIQUE), branch_id (FK→branches), items (JSONB), fiscal_year_id (FK→fiscal_years) |
| 11 | `purchase_invoices` | Supplier invoices | id (PK), invoice_number (UNIQUE), branch_id (FK→branches), items (JSONB), fiscal_year_id (FK→fiscal_years) |
| 12 | `vendor_payments` | Vendor payments sub-ledger | id (PK), payment_number (UNIQUE), supplier_id (FK→suppliers), invoice_id (FK→purchase_invoices), amount, status (POSTED/REVERSED/VOIDED), fiscal_year_id |
| 13 | `vendor_opening_balances` | Vendor opening balances per FY | id (PK), supplier_id (FK→suppliers), fiscal_year_id, amount |
| 14 | `shipments` | Inter-branch transfers | id (PK), tracking_code (UNIQUE), source_branch_id, destination_branch_id, items (JSONB) |
| 15 | `stock_operations` | Stock movements | id (PK), reference_number (UNIQUE), branch_id (FK→branches), product_id (FK→products), type, items (JSONB) |
| 16 | `fiscal_year_opening_stock` | Year opening balances | id (PK), fiscal_year_id, product_id, branch_id |
| 17 | `audit_logs` | Complete audit trail | id (PK), user_email, module, action, branch_id, fiscal_year_id |
| 18 | `transaction_logs` | Stock change log | id (PK), product_id, branch_id, change_type, quantity_before/changed/after |
| 19 | `customer_records` | Customer directory | id (PK), customer_id (UNIQUE), branch_id (FK→branches) |
| 20 | `customer_device_records` | CPE/device assignments | id (PK), customer_id, branch_id (FK→branches), device_serial, pon_serial, mac_address, status |
| 21 | `serial_log` | One row per physical device serial | id (PK), device_serial (UNIQUE, case-insensitive), pon_serial, mac_address, product_id, branch_id, customer_id, status, source_type, history (JSONB) |
| 22 | `approval_requests` | Multi-tier approvals | id (PK), request_number (UNIQUE), type, branch_id, status |
| 23 | `bs_calendar_years` | BS year metadata | year_bs (PK), days_in_months (INT[]), start_ad |
| 24 | `bs_day_records` | Day-by-day BS↔AD map | ad_date (PK), bs_date, fiscal_year_id (FK→fiscal_years) |
| 25 | `uom` | Units of measure | id (PK), name (UNIQUE), symbol, type |
| 26 | `locations` | Physical locations | id (PK), branch_id (FK→branches), type |
| 27 | `company_profile` | Company master data | id (PK), name, pan_vat_number, currency_code/position/decimals, default_tax_rate |
| 28 | `document_number_configs` | Auto-numbering rules | id (PK), document_type, prefix, next_number, reset_every_fiscal_year |
| 29 | `document_sequence_daily` | Per-branch daily doc sequences | (branch_id, doc_type, date_ad) PK, next_number |
| 30 | `permission_matrix` | RBAC authority (operation × role) | (operation_id, role) PK, allowed |
| 31 | `sales_invoices` | Customer sales invoices | id (PK), invoice_number (UNIQUE), customer_id, branch_id (FK→branches), payment_status, amount_paid, items (JSONB), fiscal_year_id (FK→fiscal_years) |
| 32 | `customer_payments` | Customer receipts sub-ledger | id (PK), payment_number (UNIQUE), customer_id, invoice_id (FK→sales_invoices), amount, payment_method, provider_code, provider_transaction_id, gross/fee/net_amount, settlement_account_id (FK→gl_accounts), status (POSTED/REVERSED/VOIDED/REFUNDED/CHARGEBACK), fiscal_year_id; UNIQUE (provider_code, provider_transaction_id) |
| 33 | `purchase_returns` | Purchase return register (debit notes) | id (PK), return_number (UNIQUE), original_invoice_id (FK→purchase_invoices), supplier_id, branch_id, reason, items (JSONB) |
| 34 | `sales_returns` | Sales return register | id (PK), return_number (UNIQUE), original_invoice_id (FK→sales_invoices), customer_id, branch_id, reason, restockable |
| 35 | `app_settings` | Company-wide configuration (key/value) — replaces the browser-localStorage copies | setting_key (PK), setting_value, updated_by, updated_at |
| 36 | `user_preferences` | Per-user UI preferences (key/value) — theme, date mode, last active tab | (user_id, pref_key) PK, pref_value, updated_at |
| 37 | `product_groups` | Product-group master data (customer-editable names; behaviour is fixed) | id (PK), code (UNIQUE), name (UNIQUE), behavior (STOCK_ITEM/CONSUMABLE/FIXED_ASSET), sort_order, active, is_system |
| 38 | `warranty_coverages` | Supplier and seller coverage periods (one current row per type + serial) | id (PK), coverage_type (VENDOR/SELLER), item_category, product_id, asset_id, device_record_id, branch_id, serial_number, start_date_ad, end_date_ad, term_months, start_basis, is_current, superseded_at, is_demo |
| 39 | `user_permission_overrides` | Per-user exceptions above the role matrix (grant or deny one operation) | (user_id, operation_id) PK, effect (grant/deny), reason, expires_at, created_by |
| 40 | `permission_sets` | Reusable named bundles of grants shared by several users (phase 2) | id (PK), name (unique lower), description, timestamps |
| 41 | `permission_set_grants` | Operations a reusable set grants | (set_id, operation_id) PK, set_id FK cascade |
| 42 | `permission_set_members` | Users assigned to a reusable set | (user_id, set_id) PK, both FKs cascade |
| 43 | `gl_account_groups` | Chart-of-accounts groups with statement mapping | id (PK), code (UNIQUE), account_type, statement_group, normal_balance, sort_order |
| 44 | `gl_accounts` | Ledger accounts, custody kind/owner, control/subledger type and posting default | id (PK), code (UNIQUE), group_id (FK→gl_account_groups), account_kind (CASH/BANK/WALLET/OTHER), branch_id (FK→branches; NULL = shared), provider_code (ESEWA/KHALTI/NEPAL_PAY), merchant_id, settlement_account_id (self-FK→gl_accounts), bank_name, bank_branch, account_number, account_holder, swift_code, is_control, subledger_type, posting_role (UNIQUE partial) |
| 45 | `gl_periods` | Monthly accounting periods with close/reopen | id (PK), fiscal_year_id (FK), period_key, start/end_date_ad, status (OPEN/CLOSED), closed_at/by; UNIQUE (fiscal_year_id, period_key) |
| 46 | `gl_journals` | Balanced journal headers with branch dimension | id (PK), journal_no (UNIQUE), journal_date_ad, fiscal_year_id, period_id (FK→gl_periods), branch_id (FK→branches), source_type/id, status, posted_by |
| 47 | `gl_journal_lines` | Debit/credit journal lines | id (PK), journal_id (FK cascade), line_no, account_id (FK), branch_id (FK), debit/credit (one-sided), UNIQUE (journal_id, line_no) |
| 48 | `gl_subledger_entries` | Generic party subledger for every control account | id (PK), journal_id/line_id (FK cascade), account_id (FK), subledger_id (FK→gl_subledgers), subledger_type, party_id/name, branch_id, entry_date_ad, debit/credit |
| 49 | `payment_settlements` | Provider settlement allocations against ONLINE wallet receipts | id (PK), settlement_number (UNIQUE), customer_payment_id (FK), wallet_account_id/bank_account_id (FK→gl_accounts), settlement_date_ad/bs, gross/fee/net_amount, provider_reference, journal_id (FK→gl_journals_registry), status, reversal fields, created_by |

### 5.2 Serial Log Uniqueness

The `serial_log` register enforces uniqueness with case-insensitive unique indexes on `lower(device_serial)`, `lower(pon_serial)` and `lower(mac_address)`; the PON and MAC indexes are partial (`WHERE trim(col) <> ''`), so only non-empty values are governed and `NULL`/blank stays legal. The same case-insensitive rule is applied at application level across `serial_log`, `customer_device_records` and `fixed_assets.tag_number` before any serial correction is saved (see section 11).

All three are declared in [schema.sql](scripts/schema.sql) (the single schema source of truth applied verbatim at boot); the PON/MAC pair sits in a guarded `DO $$` block so a legacy database that still holds duplicate rows logs a WARNING and keeps booting. The register is written live by posting a purchase invoice — see section 10.1 — so a unit bought this session is sellable without a restart.

### 5.3 Key Foreign Key Relationships

```
branches.id ←─ users, inventory_stock, fixed_assets, purchase_orders,
               purchase_invoices, shipments (source/destination),
               stock_operations, customer_records, customer_device_records,
               approval_requests, locations, audit_logs

products.id ←─ inventory_stock (CASCADE), fixed_assets (SET NULL),
               stock_operations (SET NULL), transaction_logs (SET NULL),
               damage_records (CASCADE), serial_log (SET NULL)

product_groups.name ←─ products.product_group (ON UPDATE CASCADE,
               ON DELETE RESTRICT): the stored value is the group NAME, so a
               rename cascades and an in-use group cannot be deleted

warranty_coverages.product_id ←─ products (SET NULL);
               .asset_id ←─ fixed_assets (CASCADE);
               .device_record_id ←─ customer_device_records (CASCADE);
               .branch_id ←─ branches (CASCADE); one CURRENT row per
               (coverage_type, serial_number) via a partial unique index

fiscal_years.id ←─ purchase_orders, purchase_invoices, shipments,
                   stock_operations, customer_device_records, approval_requests,
                   damage_records, audit_logs, transaction_logs,
                   fiscal_year_opening_stock, bs_day_records, vendor_payments

suppliers.id ←─ vendor_payments.supplier_id, vendor_opening_balances.supplier_id

customer_id (application-level link: customer_records ↔ customer_device_records ↔ serial_log)
```

### 5.4 The `is_demo` Flag System

Every operational table has an `is_demo BOOLEAN NOT NULL DEFAULT FALSE` column:
- `npm run setup:pg` seeds demo data with `is_demo = TRUE`
- The **Clear Demo Data** admin action (`POST /api/admin/clear-demo-data`) only deletes rows where `is_demo = TRUE`
- Real production data (`is_demo = FALSE`) is never touched by demo cleanup

### 5.5 JSONB Document Columns

These tables store line items as JSONB arrays rather than normalized child tables:

| Table | JSONB Column | Structure |
|---|---|---|
| `purchase_orders` | `items` | `[{id, productId, productName, sku, quantity, unitPrice, taxRate, subtotal, taxAmount, total}]` |
| `purchase_invoices` | `items` | Same as PO + `deviceSerials: [{deviceSerial, ponSerial, macAddress}]` |
| `shipments` | `items` | `[{id, productId, productName, sku, quantitySent, quantityReceived, deviceSerials}]` |
| `stock_operations` | `items` | Mixed: PulloutItem[] or ConsumableIssueItem[] or SaleItem[] |
| `serial_log` | `history_json` | `[{status, sourceType, sourceId?, dateAD, ...}]` — append-only lifecycle events |

The six searched document tables also carry a stored generated `search_text` column (the lower-cased header fields plus `items::text`, backed by a `pg_trgm` GIN). It is a search projection, not a document column: writes never supply it, and it is safe to rebuild. `sales_invoices` has no item-search query, so it has no projection. Details and the measured plans are in [architecture-backlog.md §B2](docs/architecture-backlog.md#b2--index-strategy-for-item-search).

---

## 6. API Endpoints Reference

The server registers ~130 routes. The most important ones:

### 6.1 Public Endpoints (No Auth Required)

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness check plus process-local `transactionRetries` counters (`total`, `deadlock`, `serializationFailure`, `lastRetryAt`, `lastCode`) |
| `GET` | `/api/db/status` | PostgreSQL connection status + table count |
| `GET` | `/api/auth/setup-status` | First-launch detection (has Super Admin?) |
| `POST` | `/api/auth/setup-superadmin` | Create initial Super Admin account |
| `POST` | `/api/auth/forgot-password` | Password reset request (logged; reset performed by an admin in User Management) |
| `POST` | `/api/auth/login` | Email + password → signed token |
| `GET` | `/api/auth/rate-limit` | Sign-in limiter blocks, with retry times (`admin-users`) |
| `POST` | `/api/auth/rate-limit/release` | Release an account / address / all blocks (`admin-users`) |

### 6.2 Authenticated Endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/auth/me` | Get current user |
| `POST` | `/api/auth/switch-profile` | Switch to another user profile (canSwitchUser=true) |
| `PUT` | `/api/auth/profile` | Update own profile |
| `GET` | `/api/bootstrap` | **Full atomic data sync** (1 roundtrip; the three big ledgers are trimmed and hydrate via `bootstrap/local` deferred slices). Requires a usable fiscal year: an explicit `fiscalYearId` that does not exist is **400** `fiscalYearNotFound`, and an empty fiscal-year master or none flagged current is **409** `noCurrentFiscalYear` — never a 503, which is reserved for a database that really is unreachable (see §15.11) |
| `GET` | `/api/sync/stream` | SSE real-time event stream — **requires the auth token** via `Authorization: Bearer` header or `?token=` query param (EventSource cannot send headers); capped at `SSE_MAX_CONNECTIONS_PER_IP` concurrent streams per address |
| `GET` | `/api/sync/version` | Current data version — same token rules as the stream |

### 6.3 Master Data CRUD

| Endpoint | Methods |
|---|---|
| `/api/branches` | GET, POST, PUT/DELETE `:id` |
| `/api/suppliers` | GET, POST, PUT/DELETE `:id` |
| `/api/users` | GET, POST, PUT/DELETE `:id`, POST `:id/reset-password` |
| `/api/products` | GET, POST, PUT/DELETE `:id` |
| `/api/categories` | GET, POST, PUT/DELETE `:id` |
| `/api/product-groups` | GET, POST, PUT/DELETE `:id` (rename cascades to `products.product_group`; a group in use cannot be deleted) |
| `/api/uom` | GET, POST, PUT/DELETE `:id` |
| `/api/locations` | GET, POST, PUT/DELETE `:id` |
| `/api/company-profile` | GET, PUT |
| `/api/document-number-configs` | GET, PUT |

### 6.4 Operational Endpoints

| Endpoint | Methods | Purpose |
|---|---|---|
| `/api/stock` | GET, PATCH `:id` | Branch-scoped stock levels / reorder levels |
| `/api/assets` | POST, PATCH `:id/status` | Register/update a fixed asset (writes unchanged by ASSET-1) |
| `/api/fixed-assets/page` | GET | ASSET-1 paged register (branch/status/category/assigned/text/date filters, `all=1` bounded export with `truncated`) |
| `/api/fixed-assets/overview` | GET | ASSET-1 status counts, formula totals at `asOf`, `byBranch=1`, `groupBy=master`, `categories=1`, and the FY-closing diagnostics |
| `/api/fixed-assets/available` | GET | ASSET-1 bounded ACTIVE/unassigned list for the deployment pickers (`truncated`) |
| `/api/fixed-assets/lookup` | GET | ASSET-1 one asset by `id`, `tag` or `serial`, branch-scoped |
| `/api/purchase-orders` | GET, POST, PUT/DELETE `:id`, PATCH `:id/status` | PO workflow. GET filters by `branchId`, `status` (comma-separated → `ANY(...)`), supplier/query, AD dates, `page`/`pageSize` or `all=1` |
| `/api/purchase-invoices` | GET, POST, DELETE `:id` | Invoices |
| `/api/purchase-invoices/:id/payment` | POST | Record partial payment |
| `/api/purchase-invoices/:id/payments` | GET | Payment history (vendor_payments sub-ledger) |
| `/api/purchase-invoices/:id/reverse-payments` | POST | Reverse all posted payments of a fully paid invoice |
| `/api/vendor-payments` | GET, POST | Vendor payments sub-ledger |
| `/api/vendor-payments/:id/reverse` | POST | Reverse a posted payment |
| `/api/vendors/:supplierId/ledger` | GET | Vendor ledger report (running balance) |
| `/api/shipments` | GET, POST | Inter-branch transfers. GET accepts optional `branchId` (either end), `dateFromAD`, `dateToAD` |
| `/api/shipments/:id/receive` | POST | Receive + verify incoming shipment |
| `/api/shipments/:id/cancel-receive` | POST | Cancel received shipment |
| `/api/stock-operations` | GET, POST | Stock out, pullout, damage, consumable issue |
| `/api/customer-devices` | POST | CPE device registration. The GET bare-array read was retired in CDR-1 (2026-10-27): EXCH-1 moved the last screen (the Device Exchange picker) to `/page` and READ-1 deleted the client wrapper, so the route and its 2,000-row query are gone |
| `/api/customer-devices/page` | GET | The paged device register (VOL-4b): `branchId`, `query`, `status`, `productName`, `issuedFrom`, `issuedTo`, `page`, `pageSize` (capped at 200) → `{ data, page, pageSize, totalItems }`. `all=1` returns the filtered export set, capped at 20,000 rows with `truncated`. The `query` uses the `idx_customer_devices_global_trgm` expression; branch scope is enforced by the route guard, then re-applied in SQL from the session |
| `/api/customer-devices/overview` | GET | Exact per-status device counts (`{ total, counts }`) under the branch/search/product/date filters, for the register's KPI cards |
| `/api/warranties/vendor`, `/api/warranties/seller` | GET | The two paged coverage registers (WTY-2). `status`, `query`, `category`, `startFrom/startTo`, `branchId`, `page`, `pageSize`; defaults to all statuses; returns the stored exact expiry plus the server-computed `warrantyState`/`daysRemaining` and all-status KPI counts. `all=1` returns every filtered row for the register's CSV export (same WHERE, order and envelope, no LIMIT/OFFSET). Branch scope is resolved from the session |
| `/api/warranties/:id` | PATCH | Corrects a coverage period (WTY-2): validates start/end and supersedes the current row with an audit entry; requires `warranty-edit` |
| `/api/customers` | GET, POST, PUT/DELETE `:id` | Customer directory — the app's only customer read since VOL-4a. GET is paged: `branchId`, `query`, `status`, `page`, `pageSize` → `{ data, page, pageSize, totalItems, activeItems, totalCreditLimit }`; `all=1` returns the full filtered set for CSV export. The `query` search is trigram-indexed (`idx_customer_records_search_trgm`) and branch scope is enforced by the route guard, then re-applied in SQL from the session |
| `/api/damage-records` | GET, POST, PUT `:id` | Damage lifecycle |
| `/api/approval-requests` | GET, POST, `:id/process`, `:id/cancel` | Approval workflow |
| `/api/serial-log` | GET, POST | Serial register read (role-guarded, branch-scoped) & manual entry |
| `/api/accounting/subledgers`, `/api/accounting/chart-health`, `/api/accounting/chart-defaults` | GET, POST, PATCH/DELETE `:id` | Subledger master: one named book per control account, bound by `main_account_id` (unique) and typed by that account, with its posted-row count and GL / subledger tie-out. A book can only bind to an active control account of the same type, its code and type are fixed, rebinding is refused once it has rows, and deletion is refused with rows (retire instead). `chart-health` reports control accounts with no book, posting roles no active ledger holds and retired ledgers still claiming a role; `chart-defaults` idempotently seeds missing default groups/accounts/books (`gl-view` read; `gl-chart-manage` for chart-defaults, `gl-subledger-manage` for books) |
| `/api/accounting/groups`, `/api/accounting/accounts`, `/api/accounting/settlement-accounts` | GET, POST, PATCH/DELETE `:id`; GET picker | Chart maintenance: statement-mapped groups with a group/sub-group hierarchy of any depth, control/subledger accounts and one posting default per role (`gl-view` read, `gl-chart-manage` write). A sub-group inherits its nearest parent's type and statement mapping; a group's code/type/mapping is fixed, only an empty group may move or be deleted, and an account's code/control nature is fixed, its group only changes before its first posting, retiring it clears its posting role, and an account with posted lines cannot be deleted. `account_kind` classifies extra CASH/BANK/WALLET ledgers that deliberately carry no posting role; `branch_id` makes a custody ledger branch-owned (NULL stays company-wide), `provider_code`/`merchant_id`/`settlement_account_id` are wallet-only, and a branch-owned ledger only accepts journals for its owner branch. The settlement picker exposes active CASH/BANK ledgers to `gl-view`, `sales-invoice-create` or `inv-pay`; WALLET becomes selectable with ACC-3 settlement posting |
| `/api/accounting/posting-defaults` | GET | Posting role → account mapping that invoice postings resolve; a missing role refuses the document instead of skipping its journal |
| `/api/accounting/periods`, `:id/close`, `:id/reopen` | GET, POST | Monthly periods; a closed period refuses postings until reopened (`gl-close`) |
| `/api/accounting/journals`, `:id`, `:id/reverse` | GET, POST | Branch-scoped journal list / detail, balanced manual posting, and contra reversal; a control-account line must carry its subledger party (`gl-post` post, `gl-reverse` reverse) |
| `/api/accounting/reconciliations?accountId=` | GET | Control-account GL balance vs subledger total, with per-party balances and `RECONCILED`/`DIFFERENCE` (`gl-view`) |
| `/api/accounting/statements/trial-balance` | GET | Posted-line trial balance: opening, turnover and closing with debit = credit, a `groups` tree of group → sub-group → account with rolled-up subtotals, statement-group → account-group nesting, and every control account's GL vs subledger agreement as of the same date. Opening, turnover and closing for a window that is a whole run of monthly periods come from the `gl_period_balances` read model (opening = every earlier period, turnover = the periods inside it); a window with a mid-period edge, and every per-line drill-down, reads the posted lines. A closed fiscal year still prefers the immutable snapshot (`gl-view`) |
| `/api/accounting/statements/profit-and-loss` | GET | Period revenue, cost of sales and expenses from posted lines, nested by statement group → group → sub-group with a rolled-up subtotal at each level; `asOf` or `from`/`to` (`gl-view`) |
| `/api/accounting/statements/balance-sheet` | GET | As-of assets, liabilities, equity, current earnings and due to/from head office, with each section nested by group → sub-group and rolled-up subtotals; one branch or `ALL` (`gl-view`) |
| `/api/accounting/statements/cash-flow` | GET | Direct-method operating, investing and financing cash movements from posted cash/bank lines, with one net movement per journal classified by its largest non-cash counterpart; opening cash, net movement and closing cash tie to the same cash-book rows. `from`/`to` (or `asOf`) and one branch or `ALL` (`gl-view`) |
| `/api/accounting/statements/group-lines` | GET | The POSTED journal lines behind one statement group subtotal, including every sub-group. `statement=TRIAL_BALANCE|PROFIT_AND_LOSS|BALANCE_SHEET`, `groupId`, `asOf`/`to` or `from`/`to`, `branchId`, `limit` (500 default, 2,000 max). The trial-balance variant returns opening lines (before `from`) and period lines (`from`..`to`), nets opening/closing per account like the trial-balance columns, and applies the page limit per window; totals always cover every matching line. The other statements return each line's natural-side amount and a group `amount` equal to the statement subtotal. An unknown group is 404, a group from the other statement side is 400, and branch scope plus `gl-view` are enforced (`gl-view`) |
| `/api/accounting/statements/account-lines?accountId=` | GET | The POSTED journal lines behind one trial-balance account row, split into opening lines (before `from`) and period lines (`from`..`to`). The account summary and independent line totals use the trial balance's net-per-account rule, and each line carries a debit-positive running balance: opening lines run from zero, and period lines carry the opening balance forward. `asOf`/`to` or `from`/`to`, `branchId`, `limit` (500 default, 2,000 max, applied per window); totals always cover every matching line. An unknown account is 404, and branch scope plus `gl-view` are enforced (`gl-view`) |
| `/api/accounting/cash-book` | GET | Custody book from posted lines: `kind=CASH\|BANK\|WALLET\|CASH_BANK` (default combined), optional `accountId`, `asOf` or `from`/`to`. CASH closing is the branch till and ties to daily cash close; BANK/WALLET opening/receipts/payments/closing are the external account's company balance while `branchReceipts`/`branchPayments`/`branchMovement` are the selected branch's share. `gl-view` |
| `/api/accounting/bank-position` | GET | Separate company bank position from posted `BANK` lines: one row per bank account with its real company closing balance, owner/shared marker and the selected branch's movement. A branch filter never splits the external bank balance. `asOf` or `from`/`to`, optional `accountId` (`gl-view`) |
| `/api/accounting/wallet-reconciliation` | GET | Company-wide provider clearing workspace for one `WALLET` ledger and period: ledger opening/receipts/settlements/closing, gross receipts, settled gross, fees, net banked, unsettled gross and their tie-out, pending receipts, settlement allocations, and the imported provider statement with net-deposit suggestions. `accountId`, `from`, `to` (`gl-view`) |
| `/api/accounting/inventory-reconciliation` | GET | ACC-4 inventory-to-finance report, branch-scoped: register valuation by branch/product vs the INVENTORY control balance with the exact difference and reconciliation flag, plus period COGS posted vs sale/return movement issue cost and stock expense vs adjustment/damage movement rows. `branchId`, `asOf`, `from`, `to` (`gl-view`). The period close runs the same inventory tie and refuses a non-zero difference without an explicit override reason |
| `/api/accounting/wallet-settlements` | POST | Post one settlement allocation against an ONLINE wallet receipt: Dr bank net + Dr Payment Processing Fees + Cr wallet clearing gross. The receipt is locked, the allocation cannot exceed its gross (partial settlement is allowed), and the wallet/bank ledger kinds and provider must agree (`gl-cash-close`) |
| `/api/accounting/wallet-reconciliation/import` | POST | Import the provider's CSV/OFX statement into the shared statement-line engine for one `WALLET` ledger, then auto-match net deposits to unmatched settlement nets by amount and provider reference. Duplicate lines are counted, not reinserted (`gl-cash-close`) |
| `/api/accounting/wallet-reconciliation/lines/:id/match` | POST | Manually match one provider statement line to a settlement. Refuses a line or settlement that is already matched, a different wallet ledger, or a net that differs from the settlement net (`gl-cash-close`) |
| `/api/fixed-assets/depreciation` | POST | Post one branch's exact-day depreciation for a `YYYY-MM` period (`fin-depreciation-post`). Each asset gets a journal keyed `<assetId>:<periodKey>`; a second run for the same month returns **200** with `alreadyPosted` and writes nothing, and the branch+period advisory lock plus the posting-lock row close the concurrent-run race |
| `/api/fixed-assets/capitalize-grn` | POST | Capitalize a whole goods receipt in one transaction (`assets-manage`): `{ grnId, branchId, capitalizationDateAD, lines[] }`, each line with a product, quantity or serials and an optional unit cost. Every unit gets its own FAR tag, acquisition journal and product-master depreciation profile; a retried receipt returns what it already made. No separate GRN ledger exists, so `grnId` + line/serial is the idempotency key |
| `/api/fixed-assets/:id/transfer` | POST | Move an asset to another branch (`assets-manage`): `{ branchId }`. Accumulated depreciation and posting rows are untouched and past journals stay with the branch that earned them; later depreciation is posted under the new branch. Repeating the same move is a no-op; disposed/voided assets are refused |
| `/api/assets/review-queue` | GET | Pending Capitalization / Asset Review Queue (`assets-review`), branch-scoped from the session and paged. A mobile completion stages here and changes no register |
| `/api/assets/review-queue/:id` | GET | One staged event with the asset/serial/customer names (`assets-review`) |
| `/api/assets/review-queue/:id/apply` | POST | Apply one event (`assets-review`): INSTALL/SWAP_IN install at the visit customer on the event's date; SWAP_OUT/RETURN return the unit to branch stock and keep its seller coverage; a second apply is a 200 `alreadyApplied`. A CAPITALIZATION apply also needs `assets-capitalize-approve` (403 otherwise) |
| `/api/assets/review-queue/:id/reject` | POST | Reject with a reason; every register stays untouched (`assets-review`) |
| `/api/assets/custody/:assetId` | GET | Current custody for one asset — location, custodian, installed AD/BS, vendor and seller warranty expiry — plus the event timeline (`assets-view`) |
| `/api/assets/custody-by-serial/:serial` | GET | Same custody record for a unit that is not (yet) a fixed asset (`assets-view`) |

### 6.5 Serial Correction Endpoints (permission: `edit-device-serials`)

| Method | Endpoint | Purpose |
|---|---|---|
| `PATCH` | `/api/inventory/serials` | Correct one device's serials; validates duplicates across `serial_log`, `customer_device_records`, `fixed_assets.tag_number` (case-insensitive); cascades the rename to every table holding the serial (customer devices, purchase invoice JSONB, shipment JSONB, stock-op JSONB) in one transaction; returns **409** with conflict details |
| `GET` | `/api/inventory/serials/lookup?value=...&exclude=...` | Live lookup while typing — resolves a serial/PON/MAC (case-insensitive) to the device holding it, with source table; `exclude` skips the edited device's own old values |
| `POST` | `/api/inventory/serials/dual` | Apply **two** corrections in one call (used by the dual-panel editor). Validates the combined final state (full A↔B swaps pass), then park-both-then-applies so unique indexes can never collide mid-sequence |

### 6.6 Fiscal Year Endpoints

| Endpoint | Methods | Purpose |
|---|---|---|
| `/api/fiscal-years` | GET, POST, PUT/DELETE `:id` | Fiscal year CRUD |
| `/api/fiscal-years/:id/set-current` | POST | Set as active fiscal year |
| `/api/fiscal-years/:id/close` | POST | **5-step closing wizard** |
| `/api/fiscal-years/:id/reopen` | POST | Reopen closed year |
| `/api/fiscal-years/:id/initialize-opening-stock` | POST | Generate opening balances from a closed year |
| `/api/fiscal-years/:id/opening-stock` | GET, POST | View / batch-adjust opening balances (open years only) |
| `/api/bs-calendar/years` | GET, POST, DELETE `:year` | BS calendar year data (each year carries `startAdSource` + `isProvisional`) |
| `/api/bs-calendar/integrity` | GET | Audit every stored BS date against the patro reference, the day table and the fiscal years derived from it |
| `/api/bs-calendar/integrity/apply` | POST | Apply only the corrections the audit can DERIVE (optional body: `{ ids: [...] }`); re-audits and returns what is left |

### 6.7 Admin Endpoints

| Endpoint | Methods | Purpose |
|---|---|---|
| `/api/admin/clear-demo-data` | POST | Delete is_demo=TRUE rows |
| `/api/admin/recalculate/fixed-assets` | POST | Recompute depreciation values (SUPER_ADMIN) |
| `/api/admin/recalculate/live-stock` | POST | Recompute stock from transaction history (SUPER_ADMIN) |
| `/api/admin/recalculate/bs-day-records` | POST | Rebuild BS calendar day records (SUPER_ADMIN) |
| `/api/admin/repair/fiscal-year-links` | POST | Re-link missing fiscal_year_id references (SUPER_ADMIN) |
| `/api/permissions` | GET, PUT | Read / persist the permission matrix (PostgreSQL-backed) |
| `/api/permissions/me` | GET | Effective operations for the signed-in account (role matrix + per-user exceptions) |
| `/api/users/:id/permission-overrides` | GET, PUT | Read / replace one user's grants and denies (`SUPER_ADMIN` or `HEAD_OFFICE_ADMIN`; never on a Super Admin) |

### 6.8 Request Headers

| Header | Purpose |
|---|---|
| `Authorization: Bearer <token>` | Signed auth token |
| `x-fiscal-year-id` | Fiscal year view context (filters data in bootstrap) |

---

## 7. Authentication & Authorization

### 7.1 Authentication Flow

```
┌──────────┐      POST /api/auth/login       ┌──────────┐
│  Browser  │ ──────────────────────────────→  │  Server  │
│           │  { email, password }             │          │
│           │ ←────────────────────────────── │          │
│           │  { user, token }                 │          │
│           │                                  │          │
│           │  Token: base64url(payload).      │          │
│           │         hmac-sha256(payload)     │          │
│           │  Payload: {sub, email, role,     │          │
│           │    branchId, allowedBranchIds,   │          │
│           │    canSwitchUser, exp}           │          │
└──────────┘                                  └──────────┘
```

- **Password hashing**: `scrypt` with random 16-byte salt → stored as `scrypt$<salt>$<derived_key_hex>`
- **Token**: Custom HMAC-signed JWT-like token (not a JWT library), **8-hour TTL** (`AUTH_TOKEN_TTL_SECONDS = 8 * 60 * 60`)
- **Signing secret**: `AUTH_TOKEN_SECRET` env var. **Production refuses to boot without a usable one** (`server/src/boot/authSecret.ts`, wired in `server/index.ts` before the database connects): missing/blank, the `.env.example` template value, or anything under 32 characters exits 1 with a generation command. Outside production the module still falls back to a per-process `crypto.randomBytes(32)` secret and logs a warning, so **every restart invalidates all login tokens and a second instance cannot verify the first instance's tokens** — fine for `tsx watch`, never for a real install. `.env.example` documents it; CI sets a test-only value — see §15.11.
- **Plaintext fallback**: Legacy plaintext passwords are auto-upgraded to scrypt on successful login
- **Login rate limiting**: `createAuthRateLimit` (middleware/authRateLimit.ts) guards `/api/auth/login` and `/api/auth/forgot-password` with two sliding-window buckets — per-IP (counts all attempts) and a GLOBAL per-account bucket counting only failures (a successful login revokes its own hit, so attackers cannot lock accounts out). 429 + `Retry-After` when either bucket fills; configured via `AUTH_RATE_LIMIT_MAX` (per-account failures) / `AUTH_RATE_LIMIT_IP_MAX` (per-IP attempts) / `AUTH_RATE_LIMIT_WINDOW_MS` (1 minute) / `AUTH_RATE_LIMIT_DISABLED`; fails open if the limiter itself errors. Every admission reports `X-Auth-Attempts-Remaining` (a failed body also carries `attemptsRemaining`) so the sign-in screen warns before the cutoff and counts a block down instead of showing a red credential error, and an `admin-users` account can list and release blocks immediately (`GET /api/auth/rate-limit`, `POST /api/auth/rate-limit/release`, audited as `RELEASE_LOGIN_LOCK`) — the buckets are process-local, so only the running server can lift one

### 7.2 Authorization Chain

Every `/api/*` request passes through this middleware chain in order:

1. **helmet** — security headers on every response (CSP, nosniff, frame protection, cross-origin policies). Configured LAN-safe: HSTS and `upgrade-insecure-requests` are OFF because the app serves plain HTTP on the company's own server; re-enable when TLS terminates in front of it.
2. **`express.json({ limit: JSON_BODY_LIMIT })`** — body limit (default 1mb; oversized payloads get 413 via the error handler's 4xx passthrough).
3. **`authenticateUser`** — Extracts token from `Authorization: Bearer <token>`, decodes → `req.user`
4. **Public-route bypass** — `/api/health`, `/api/db/status`, `/api/auth/*` public endpoints. `/api/sync/stream` and `/api/sync/version` are NOT public (see step 5).
5. **`requireSseAuth`** (sync routes) — Same HMAC token as everything else, but also accepted via the `?token=` query parameter because the browser's native EventSource cannot send headers; the client appends the token from localStorage automatically. 401 fires BEFORE any SSE handshake (no stream headers, no client registration). `/api/sync/stream` additionally runs **`sseConnectionLimit`** first: at most `SSE_MAX_CONNECTIONS_PER_IP` (default 6) concurrent streams per client address, slot freed on disconnect, 429 + Retry-After when full.
6. **`requireAuth`** — Rejects 401 if `req.user` is missing
7. **`requirePostgres`** — Returns 503 if PostgreSQL is unavailable (except `/api/db/status`)
8. **`enforceFiscalYearWriteAccess`** — Returns 423 if mutating a closed fiscal year (only SUPER_ADMIN and INVENTORY_MANAGER can)
9. **`enforceOperationalPermissions`** — Maps URL path prefixes to allowed roles, returns 403 if mismatch
10. **`enforceBranchAccess`** — Ensures the user is authorized for the branch they're accessing/creating
11. **`requirePermission(operationId)`** — Per-route operation gate checked against the server-side permission matrix (e.g. `edit-device-serials` on all serial-correction routes)

---

## 8. Role-Based Access Control (RBAC)

### 8.1 Roles (12 defined in database constraint)

| Role | Description | Branch Access |
|---|---|---|
| `SUPER_ADMIN` | Full system access, all branches; the only role that may change another Super Admin | ALL |
| `HEAD_OFFICE_ADMIN` | Displayed as **Sub Super Admin** (stored value unchanged): HQ admin, branch management, role assignment and per-user overrides on non-Super-Admin accounts | ALL |
| `INVENTORY_MANAGER` | Inventory, products, stock, assets | ALL |
| `BRANCH_MANAGER` | Branch-scoped operations | Single branch |
| `FRONT_DESK` | Customer-facing operations, stock out | Single branch |
| `ACCOUNTANT` | Financials, invoices, payments | Single branch |
| `HR_MANAGER` | Employee master, attendance/leave, payroll runs; assigns `HR_SELF_SERVICE` only | Single branch |
| `HR_OFFICER` | Read-only HR register with PII masked | Single branch |
| `HR_SELF_SERVICE` | Own HR record only (`hr-self-service`): profile, payslips, leave, attendance, documents | Single branch |
| `PROCUREMENT_OFFICER` | POs, invoices, receiving | Single branch |
| `FIELD_TECHNICIAN` | Field operations | Single branch |
| `AUDITOR` | Read-only audit access | Single branch |

### 8.2 Permissions Matrix (72 operations × 12 roles)

Defined in `src/utils/permissionMatrixData.ts` (`APP_ROLES`, `DEFAULT_PERMISSIONS_MATRIX`). Key groups:

- **Procurement**: `po-create`, `po-receive`, `inv-create`, `inv-pay`, `purchase-return-create`, `po-delete`, `inv-delete`, `branch-procurement-control`
- **Warehouse**: `shipment-create`, `shipment-cancel`, `wh-receive-pullouts`, `wh-restrict-transfer`, `shipment-history`, `pullout-report-view`
- **Sales & Branch Operations**: `sales-invoice-create`, `sales-return-create`, `branch-transfer-create`, `branch-transfer-receive`, `branch-transfer-cancel-receive`, `branch-transfer-request-cancel`, `branch-pullout-dispatch`, `branch-damage-mark`, `stock-disposal-writeoff`, `stock-deploy`, `stock-out`, `consumable-issue-reverse`
- **Inventory**: `prod-view`, `prod-edit`, `uom-manage`, `edit-device-serials`, `category-manage`, `product-group-manage`, `stock-import-export`, `opening-stock-view`, `opening-stock-edit`, `warranty-view`, `warranty-edit`
- **Finance & Accounting**: `gl-view`, `gl-post`, `gl-reverse`, `gl-chart-manage`, `gl-subledger-manage`, `gl-dimension-manage`, `gl-bill-terms-manage`, `gl-payroll-manage`, `gl-payroll-post`, `gl-cash-close`, `gl-opening-post`, `gl-close`, `fin-statements`, `fin-depreciation-post`, `vat-register`, `assets-view`, `assets-manage`, `stock-valuation`
- **Suppliers & Customers**: `suppliers-manage`, `customers-manage`
- **System Administration**: `admin-users`, `admin-branches`, `admin-audit`, `admin-fiscal`, `auth-switch-user`, `workflow-approval`, `workflow-approval-cancel`

`stock-deploy` is the shelf cell: it gates issuing a unit out of branch stock (dispatch, technician custody, customer install, custody write-off) — held by Super Admin, Sub Super Admin, Inventory Manager and Branch Manager, deliberately **not** Accountant. The old `branch-asset-assign` cell was retired in migration `0062_retire_branch_asset_assign.sql`: the Assign Asset form needs `stock-deploy` and the Asset Deployments register reads on `assets-view`, so auditors see what was deployed without being able to deploy and accountants no longer see a form their grant would refuse.

**Storage (two layers, in precedence order):**
1. **PostgreSQL `permission_matrix` table** — authoritative, seeded at server startup, editable via the Permission Management UI (`PUT /api/permissions`)
2. **Server matrix delivered via bootstrap** — cached client-side via `applyServerMatrix()`; the compiled defaults cover the first paint only

Browser storage is never a permission source: older builds' `inventory_permissions_matrix` key is purged on start-up. `isOperationAllowed()` resolves the server matrix (then the signed-in account's resolved effective set, plan §10–§11), so server-side changes take effect on all clients after the next bootstrap or PERMISSIONS broadcast.

**Per-user exceptions (server-enforced, 2026-11-01):** `user_permission_overrides`
stores one `grant` or `deny` per (user, operation), each with a required reason
and an optional future expiry. Resolution is Super Admin → user row → role
matrix; an expired or unknown-operation row is ignored (fail closed).
`requirePermissionAny`, the bootstrap audit-log gate, the approval-cancel check
and the shipment receiving-lane check all call the same resolver. The admin
read/write API admits `SUPER_ADMIN` and `HEAD_OFFICE_ADMIN` and refuses a Super
Admin target, and every write is audited as
`UPDATE_USER_PERMISSIONS`. The administrator-only `Settings → User Permissions`
screen (`client/src/features/settings/UserPermissions.tsx`) edits one account's
exceptions with a tri-state Inherit/Grant/Deny, the role's base answer always
visible, a required reason, optional AD/BS expiry and an effective preview. The
client reads `/api/permissions/me` on sign-in, profile switch and matrix
republish; `isOperationAllowed` uses that resolved set only for the role it was
resolved for, and clears it at every session boundary (plan §10–§11). Reusable
permission sets remain future work.

### 8.3 Role assignment and permission overrides

Two roles administer access: `SUPER_ADMIN` and `HEAD_OFFICE_ADMIN`, the latter
displayed as **Sub Super Admin** (the stored value is deliberately unchanged,
so existing rows, audits and checks keep working).

| Actor | Assignable roles | Overrides |
|---|---|---|
| `SUPER_ADMIN` | any role, including another Super Admin | any non-Super-Admin account |
| `HEAD_OFFICE_ADMIN` (Sub Super Admin) | any role on a non-Super-Admin account | any non-Super-Admin account |
| `HR_MANAGER` | `HR_SELF_SERVICE` only, from the employee record | none |
| everyone else | none | none |

- **Nobody but a Super Admin can change a Super Admin account.** The target
  check runs before any write in the users update handler and in both override
  handlers, so a Sub Super Admin cannot demote the owner.
- **Administrator roles are never handed out from the employee record.**
  `POST`/`PATCH /api/employees` accept `loginRole` for a linked account, but
  only from `EMPLOYEE_LOGIN_ROLES` (the operational roles plus
  `HR_SELF_SERVICE`); `USER_SET_ROLE_SQL` also refuses a `SUPER_ADMIN` or
  `HEAD_OFFICE_ADMIN` target in the statement itself, so a controller mistake
  cannot demote an administrator.
- **HR Manager is a one-role delegator.** It may create a login, or re-role an
  existing non-admin login, to `HR_SELF_SERVICE` and nothing else. The admin
  Users screen stays behind `admin-users`, which HR does not hold.
- **`HR_SELF_SERVICE` holds exactly one operation.** Its matrix row is `true`
  for `hr-self-service` and `false` for every other operation, so the account
  reaches `/people/profile`, `/people/payslips`, `/people/leave`,
  `/people/attendance` and `/people/documents` and no register or admin
  surface. The ESS endpoints resolve the employee from `employees.user_id`,
  never from a request id.
- **The matrix enumerates every role for every operation.** A missing cell is
  not "inherit": `isOperationAllowed` reads it as denied. Adding a role means
  adding a cell per operation, which `DEFAULT_PERMISSIONS_MATRIX` normalises and
  `scripts/schema.sql` backfills for existing tenants (the HR Self Service rows
  are derived from the Super Admin set with only `hr-self-*` open).
- **Delegation has a floor.** A Sub Super Admin writes exceptions and assigns
  permission sets for any *other* non-Super-Admin account, but never for their
  own: both write handlers refuse `actor.id === target.id` for every role
  except `SUPER_ADMIN`. Without that, delegation would be a second owner by
  another route. The other refusal is any Super Admin target.

Routes that write the matrix and the overrides use
`requireRole('SUPER_ADMIN', 'HEAD_OFFICE_ADMIN')`; the Users CRUD keeps
`admin-users`, which Sub Super Admin holds by default.

The screens behind these rules — the twelve-card Role Permission Defaults, the
User Access cards, the Add System User role picker, and the employee record's
login-role control in both its editable and administrator read-only forms — are
described in `docs/hr-module-plan.md` §9.

The verification seed ships one worked example per layer, so a fresh install
shows the model without anyone editing anything: `frontdesk@example.com` holds a
personal grant of `gl-view` (its role denies it), `auditor@example.com` holds a
personal deny of `gl-view` (its role allows it, and the deny also outranks the
auditor set's grant of the same operation), and the set "Demo Branch Finance
Read" is assigned to `ktm.manager@example.com` where every grant is one the
Branch Manager role lacks. `tests/demoPermissionFixtures.test.ts` fails if an
example stops changing effective access — the two older sets deliberately grant
only what their roles already had, so they demonstrate the set workflow without
widening anyone.

---

## 9. Frontend Architecture

### 9.1 State Management

**No Redux/Zustand** — all state lives in `App.tsx` via React `useState` hooks:

```
App.tsx (root)
├── Auth state: currentUser, rootUser, token
├── Navigation: activeTab, selectedBranchId, selectedFiscalYearId
├── UI state: isDarkMode, dateMode (BS/AD), searchQuery, modals
├── Data state (bootstrap payload; trimmed ledgers arrive as deferred slices):
│   ├── branches, products, stock, assets
│   ├── purchaseOrders, purchaseInvoices, shipments
│   ├── stockOperations, damageRecords, serialLog
│   ├── approvalRequests
│   ├── fiscalYears, auditLogs
│   ├── suppliers, users, categories, locations
│   └── companyProfile, financialSummary, postgresStatus
└── Action handlers (all call api.* then refreshAllData())
```

`transactionLogs` left the bootstrap in VOL-1 (2026-10-26). The Dashboard,
Audit Trail stock tab and Stock Movement Ledger read
`GET /api/transaction-logs` themselves, re-run by
`registerRefresh.transactionLog`; `App.tsx` holds no such array or prop.

`salesInvoices` left the bootstrap in VOL-2 (2026-10-26). The Returns create
form searches `GET /api/sales-invoices` through the shared `SearchPicker` (by
invoice number or customer, full row incl. `items`), and the Sales register
pages that endpoint with no full-array fallback. `App.tsx` holds no such array
or prop; the `registerRefresh.salesInvoices` counter remains for both screens.

`customers` left the bootstrap in VOL-4a (2026-10-26). There is no directory
array anywhere in the client: `CustomerPicker` searches `GET /api/customers`
(≤20 rows, trigram-indexed, branch-scoped) and the host screen keeps the
`CustomerRecord` it picked for the label and the submit payload. The stock-out
panel no longer pre-selects a default customer. The demo-clear card reads its
count from the paged aggregate (`page=1&pageSize=1`), and
`GET /api/bootstrap/local?key=customers` still answers an older bundle.

`customerDevices` left the bootstrap in VOL-4b (2026-10-26). The Customer Device
Serials register pages `GET /api/customer-devices/page`, its KPI cards read
`/overview`; supplier and seller warranty periods are separate stored coverage
rows read by the two self-fetching registers (`/api/warranties/vendor` and
`/api/warranties/seller`), never recomputed from a device's issue date.
The customer directory's assigned-hardware count comes from the SQL subquery on
its paged customer row and fetches only an expanded customer's bounded serials;
the export screen pages its preview and exports `all=1` with a truncation flag;
the stock/assign/exchange panels and the shipment form read the shared serial
register. `App.tsx` holds no device array or prop — only the
`registerRefresh.customerDevices` counter. The demo-clear card reads the
overview total. `GET /api/bootstrap/local?key=customerDevices` is **retired**
(CDR-2, 2026-10-27): the slice served the whole table to a cached pre-VOL-4b
bundle no current screen can call, so its mapping now feeds the operational
cache alone and the key answers 410 Gone.

EXCH-1 (2026-10-27) moved the last reader of the legacy bare-array
`GET /api/customer-devices` — the Device Exchange picker — to
`GET /api/customer-devices/page`: the header branch, the RENTAL/ACTIVE
eligibility filter and the typed term (debounced, indexed) are searched by the
server, one shared cache read per scope, 50 rows plus the matching total. The
bare endpoint now has no client reader, and CDR-1 (2026-10-27) retired the route
and its 2,000-row query. CDR-2 (2026-10-27) then retired
`GET /api/bootstrap/local?key=customerDevices` as well — its mapping is
cache-only now (410 Gone on the key), so no request can read a device array or
a whole device table.

### 9.2 Data Flow Pattern

```
1. User action (button click)
2. Handler calls api.createXxx(data) → HTTP request to server
3. Server writes to PostgreSQL; after the write commits, an automatic hook re-reads all cache tables from PostgreSQL (`refreshOperationalCache`) before the response is sent — there is no hand-maintained mirror
4. Server calls broadcastChange() → SSE to all clients
5. Client SSE listener calls refreshAllData()
6. refreshAllData() calls api.getBootstrapState(branchId, fiscalYearId)
7. Server returns filtered data → client updates all useState
8. UI re-renders with fresh data
```

**Key optimization**: `saveRecentBootstrapCache()` / `loadRecentBootstrapCache()` stores the last bootstrap in `localStorage` for instant 0ms load on revisit (then refreshes in background).

### 9.3 Tab-Based Navigation

The `Sidebar` component defines `NAV_TABS` — navigation entries organized into eight domain groups (visibility filtered per role/permissions), each split into **Registers**, **Forms** and **Reports & exports** sections where the group has both reading and writing work:
- **Overview**: Company Overview, Inventory Dashboard, Finance Dashboard, Workflow Approval Center
- **Inventory & Stock**: stock registers (all/branch, ledger, serials, damage, consumables, asset deployments), stock forms (issue/return, damage labelling, asset assignment, count audit, reorder, import), valuation/export reports
- **Procurement & Purchasing**: Create PO / Purchase Bill / Purchase Return; PO, bill, return and supplier-warranty registers
- **Sales & Customers**: Create Sales Invoice (the only counter-sale form; seller warranty is captured per serialised line), Create Sales Return, Device Exchange; invoice, return, customer-device and seller-warranty registers
- **Warehouse & Transfers**: dispatch/transfer/pullout forms; inbound receiving, shipment register, pullout report
- **Finance & Accounting**: statements and ledgers (financial overview, vendor/customer ledgers, vendor openings); VAT, fixed assets, depreciation
- **Master Data & Setup**: products (master, categories, groups, UoM); parties (customers, import, suppliers); organisation (locations, branches)
- **Administration & Governance**: company setup, users, permissions, document numbering, FY closing, BS calendar; audit trail, data repair, clear demo data

The former **Branch Operations** group is gone: its counter sale lives under Sales Forms, and consumables, damage and asset assignment are inventory registers/forms. Purchase Returns is a section inside Procurement, not its own group.

**Canonical URL routing (phase 1, 2026-11-01).** The address bar now names the screen: `client/src/routes/appPaths.ts` holds one stable, lowercase path per rendered tab (`/sales/invoices`, `/purchasing/orders/new`, `/settings/users`, …). Sidebar/header/toast navigation pushes a history entry; Browser Back/Forward resolves the entry to a tab and re-runs the normal permission guard, so a URL never becomes an access grant. `?tab=<id>` is still read as a legacy input and is replaced in place with the canonical path (the Users register keeps its `access`/`operation` filters). `workflow-approval` is a retired id aliased to `approvals`. At boot, `main.tsx` preloads the deep-linked screen (not merely the saved tab), and the root protects a shared link from the one-shot server preference hydration. The server's SPA fallback already serves `index.html` for unknown paths.

**Canonical URL routing (phase 2, 2026-11-01).** Record screens now own child paths: `/sales/invoices/:invoiceNumber`, `/purchasing/invoices/:invoiceNumber`, `/purchasing/orders/:poNumber` and `/:poNumber/edit`, `/sales/returns/:returnNumber`, `/purchasing/returns/:returnNumber`, `/purchasing/shipments/:trackingCode`, `/inventory/transfers/receive/:trackingCode`, `/sales/customers/:customerId`, `/settings/users/new` and `/:id/edit`, `/inventory/assets/new` and `/:tagNumber`. `App.tsx` carries the open `RecordRoute` beside the active tab, writes it through `canonicalLocationUrl`, and restores it on `popstate`; closing a record is its own Back entry. Static child screens (`/inventory/assets/assign`, `/deployments`, `/sales/invoices/new`, `/purchasing/orders/new`, `/purchasing/shipments/receive`, `/inventory/transfers/receive`, `/sales/customers/import`, `/sales/returns/new`, `/purchasing/returns/new`) still win over a record id. Each screen resolves its existing detail/editor against the loaded page first, then the bounded list/lookup endpoint, so a shared link opens a record that is not on page 1; customer and transfer-receipt rows are pinned above the page when the record lies outside the current window. Permissions are unchanged: the record only renders after the tab passes `isTabAccessible`, and an unresolvable or unauthorized record falls back to the register/dashboard instead of inventing access. Posted invoices and fixed assets have no edit path; Users has no read-only detail screen, so only the paths its UI owns are exposed.

### 9.4 Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Alt + B` | Toggle barcode scanner modal |
| `Alt + S` or `Ctrl + K` | Toggle global search |
| `Alt + D` | Toggle BS/AD date mode |
| `Alt + H` | Open help documentation |

---

## 10. Key Business Flows

### 10.1 Purchase Order → Invoice → Goods Receipt

```
Create PO (DRAFT)
    ↓ Approve → PO (APPROVED) → Send (SENT)
    ↓ Create Purchase Invoice
Invoice (UNPAID) ──→ Registers each received unit as IN_STOCK in serial_log (same transaction;
                    rejects blank/duplicate serials and duplicate PON/MAC — see section 11)
    ↓ Record Payment (partial/full) — vendor_payments sub-ledger
Invoice (PAID)
    ↓ Create Shipment from PO items
Shipment (IN_TRANSIT)
    ↓ Receive with verification (quantity, serial check)
Shipment (RECEIVED) → Stock levels auto-increment
```

### 10.2 Inter-Branch Transfer

```
Source Branch creates Shipment (type=INTER_BRANCH)
    ↓ Status: DISPATCHED → IN_TRANSIT
Destination Branch receives with verification
    ↓ Stock deducted from source, added to destination
Shipment (RECEIVED)
    → OR if discrepancy: Shipment (DISCREPANCY)
```

### 10.3 Fixed Asset Lifecycle

```
Product created with productGroup='Fixed Asset'
    ↓ Create Purchase Invoice with device serials
    ↓ Create Fixed Asset (tag_number, acquisition_cost, depreciation_method)
    ↓ Depreciation runs from placed_in_service_date_ad
    ↓ Net Book Value = AcquisitionCost - AccumulatedDepreciation
    ↓ Disposal: status → DISPOSED, NBV → 0
```

### 10.4 Physical Stock Audit

```
Start Audit (select branch)
    ↓ Enter physical count per product
    ↓ System calculates: Variance = Physical Count - System Count
    ↓ User provides reason for variance
    ↓ Approve reconciliation
    → SHORTAGE: Stock decremented, transaction logged
    → EXCESS: Stock incremented, transaction logged
    → CSV export of audit record
```

### 10.5 Fiscal Year Closing Wizard (5 Steps)

```
Step 1: Final Inventory Valuation
Step 2: Fixed Asset Depreciation Posting
Step 3: Trial Balance Roll-Forward
Step 4: Fiscal Year Close (is_closed = TRUE, Super Admin re-auth required)
Step 5: IRD Audit Certificate download
```

### 10.6 Customer Device (CPE) Management

```
Purchase Invoice with deviceSerials → creates IN_STOCK serial_log records
    ↓ Assign device to customer → CUSTOMER_ASSIGNED (customer_device_records row created)
    ↓ Customer disconnects / returns
Device status: ROUTER_COLLECTED / REFUND / IN_STOCK
    ↓ Approval workflow for status changes
Approved → stock re-stocked if restock_qty_on_approval

(`DISCONNECTED` / `RETURNED` are legacy read-only values: pre-cleanup rows
remain readable, but no new transition or approval may write them.)
```

---

## 11. Serial Log Register & Dual-Panel Serial Editing

The Serial Log Register (`src/features/inventory/SerialLogRegister.tsx`) is the single source of truth for physical device identity. Each row tracks **Device Serial**, **PON Serial** and **MAC Address** with status (`IN_STOCK`, `IN_TRANSIT`, `CUSTOMER_ASSIGNED`, `POP_LOCATION_ASSIGNED`, `DAMAGED`, `RETURNED`), branch/customer assignment, and an append-only history.

### 11.1 Edit Modal with Live Conflict Detection

- While typing in any of the three serial fields, a **debounced lookup** (`GET /api/inventory/serials/lookup`) checks the value against all devices in the database (case-insensitive), not just the branch-scoped register.
- If the typed value belongs to **another device**, the modal **expands to two side-by-side panels**: the edited device (left) and the conflicting device (right, prefilled, tagged with its source: REGISTER / CUSTOMER DEVICE / FIXED ASSET).
- A **⇄ Swap** button exchanges the two devices' serial triples in one click.
- Save stays disabled until every conflict is resolved; server 409 responses surface inline as the final gate.

### 11.1a Purchase Invoice Registers the Units (live writer)

`POST /api/purchase-invoices` is the **only** path that creates a register row. Inside the invoice's
stock-receive transaction it calls `registerPurchaseSerials`, which for each received unit:

- probes `serial_log` for an existing **PON owner** (`SERIAL_LOG_PON_OWNER_SQL`) and **MAC owner**
  (`SERIAL_LOG_MAC_OWNER_SQL`), excluding the unit being received;
- inserts the row (`IN_STOCK`, `source_type='PURCHASE'`, `source_id=<invoice id>`, history seeded with
  the receipt) using `SERIAL_LOG_INSERT_SQL` with `ON CONFLICT DO NOTHING`, so a concurrent bill that
took the same identity loses cleanly;
- re-activates an existing `RETURNED_TO_VENDOR` row in place via `SERIAL_LOG_UPDATE_SQL` (keeping its
  id and history), because the vendor had taken that unit back;
- refuses anything else — the invoice posts nothing at all.

Planning and validation live in [serialRegister.service.ts](server/src/services/serialRegister.service.ts)
(`planPurchaseSerialEntries`): one device serial per unit on a serial-tracked line, PON **and** MAC for
`SERIAL_MAC_PON` products, and no repeated device serial / PON / MAC within one bill. `tracking_type`
decides which fields are required; `QUANTITY_ONLY` lines are skipped entirely. The purchase form seeds
**empty** per-unit rows when quantity changes — it never invents a serial or a PON.

Deleting the bill (role-gated `DELETE /api/purchase-invoices/:id`) removes the rows that bill created
and restores the PO — in the same transaction — but refuses (`409`) when any of those units has since
moved. Provenance is keyed on the **bill's own serials**, not on `source_type`/`source_id`, because a
sale, deploy or damage flips those columns on the very row the purchase created.

### 11.1b The Shared Serial Gate (every consumer resolves here)

[serialGate.service.ts](server/src/services/serialGate.service.ts) is the single server-enforced answer to
**"is this unit real, in stock, at my branch, and the right product?"** Every endpoint that draws a unit out
of branch stock resolves through it — sales, fixed-asset deploy-from-stock, and the serial-validated stock
operations (DAMAGE, PULLOUT, STOCK_OUT, CONSUMABLE_ISSUE):

- `planSerialGateEntries` — shape/count planning: one device serial per unit on a serial-tracked line, PON for
  `SERIAL_MAC_PON`, no repeated serial across the request.
- `findGateViolation` — the rule, as data: `UNKNOWN`, `WRONG_STATUS`, `WRONG_BRANCH`, `WRONG_PRODUCT`,
  `PON_REQUIRED`, `PON_MISMATCH`, `MAC_MISMATCH`, `DUPLICATE` (in that priority order).
- `describeGateViolation` — the operator-readable refusal, in the calling screen's terms ("…only IN_STOCK
  units can be **deployed**").
- `resolveSerialGateInDb` / `resolveSerialGateInMemory` — the two enforcement twins. Both run the *same rule*;
  the DB twin locks the register rows (`SERIAL_GATE_LOCK_SQL`, `FOR UPDATE`) inside the caller's transaction, the
  in-memory twin serves PostgreSQL-down demo mode. A refusal throws `SerialGateError` (`status` + message).

Boundary: the gate owns **resolution and refusal**. The lifecycle transition stays with the module that owns
it, so each keeps a symmetric reversal — the sales claim (`SI_CLAIM_SERIAL_SQL`), the deploy flip
(`SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL`), the damage quarantine. Pullout, consumable issue and product stock-out
resolve but flip no status: the register vocabulary has no state for them and neither reversal path restores a
serial, so a flip today would strand the unit. CDR-side flows (exchange, returns) stay downstream: they flip
rows that exist and never create one (section 11.2).

### 11.2 Server-Side Guarantees (`handleUpdateSerials` + dual endpoint)

1. **Pre-transaction duplicate check** — every new value is compared case-insensitively against `serial_log` (all three columns), `customer_device_records` (all three columns) and `fixed_assets.tag_number`; rows belonging to the device being edited (matched by any of its old identifiers) are excluded. Conflicts return **409** naming the field, value and conflicting device.
2. **Cascade rename in one transaction** — the correction propagates to `customer_device_records` (matched by id or any old identifier) and to the JSONB `items` of `purchase_invoices`, `shipments` and `stock_operations`. The three tables are pre-selected through their generated, lower-cased `search_text` projection (trigram-indexed), with the old values lower-cased to match; all matchers are case-insensitive. See `docs/architecture-backlog.md` §B2.
3. **Dual save (swap-safe)** — `POST /api/inventory/serials/dual` validates the combined final state (no value shared between the two devices; full swaps pass), then **parks both devices on temporary unique serials before applying final values**, so no unique index can collide mid-sequence regardless of collision shape.
4. **In-transaction race protection** — the `serial_log` sync re-checks all three fields inside the transaction and rejects with the field name if a concurrent write introduced a clash.

---

## 12. Utility Modules

### 12.1 `utils/nepaliCalendar.ts`

- `adToBS(adDate)` / `bsToAD(bsDate)` — dual-calendar conversion
- Month lengths come from the repo's ONE copy of the BS calendar data, `shared/bsCalendarYears.json` (patro-verified month starts), which the client bundle, `server/src/config/bsCalendar.ts`, `scripts/setup_db.js` and the UI seed presets all read; `tests/bsCalendarPatroData.test.ts` refuses a second copy
- Built-in data for BS years 2078–2085, extendable via BS Calendar Utility admin screen
- Server-side: `bs_day_records` table provides the authoritative day-by-day mapping (rebuildable via admin recalculation)
- `npm run audit:bs-dates` re-checks the database against that file (calendar rows, every `*_bs` value, and fiscal-year boundaries/labels) and corrects it with `-- --apply`
- The in-app face of that audit is `GET /api/bs-calendar/integrity` + the **Calendar Health** panel ([client/src/features/finance/BsCalendarHealthPanel.tsx](client/src/features/finance/BsCalendarHealthPanel.tsx)) inside the BS Calendar Utility: `server/src/services/bsCalendarIntegrity.service.ts` is ONE engine behind the panel, the script and the boot check, and its apply path writes only values it can derive (patro day, or the row's own AD date) inside one transaction, then re-audits
- A year seeded at a Baisakh 1 the patro does not publish is stored with `start_ad_source = 'estimated'` + `is_provisional = true` (derived from the previous seeded year's end, never the old `year - 57` guess), and stays flagged until the patro confirms it — the coverage warning, the integrity audit and the seed response all say so
- An unseeded day is reported as **`BS not seeded`** — one literal shared by `server/src/utils/bsDate.ts` and `client/src/utils/nepaliCalendar.ts` (pinned by [tests/bsDateMarker.test.ts](tests/bsDateMarker.test.ts)). Nothing invents a date: the old `BS_DATE_FALLBACK = '2083-04-16 BS'` (and the client conversion's copy of it) is gone, and `isBsDateMissing()` treats the marker as missing, so a stored `*_bs` column can never look like a real date

### 12.2 `utils/depreciation.ts`

```typescript
calculateFixedAssetValues({
  acquisitionCost, acquisitionDateAD, asOfDateAD,
  depreciationMethod,  // STRAIGHT_LINE | REDUCING_BALANCE | DECLINING_BALANCE | WRITTEN_DOWN_VALUE
  depreciationRatePercent,
})
→ { acquisitionCost, annualDepreciation, accumulatedDepreciation, netBookValue }
```

- **Straight Line**: `AccDep = Cost × Rate × MonthsElapsed / (100 × 12)`
- **Reducing/Declining/WDV**: `AccDep = Cost × (1 - (1 - Rate/100)^YearsElapsed)`

### 12.3 `utils/documentNumbering.ts`

- Format: `{DOC_TYPE}-{BRANCH_CODE}-{YYYYMMDD}{NNNN}` issued atomically from `document_sequence_daily` (one row per branch/doc-type/day, resets naturally each day)
- 27 document types configured: PO, PI, GRN, DN, INV, QUO, CN, ST, SA, DMG, PLT, SALE, CON, DSP, DC, CPI, EXC, WC, FAA, FAR, JV, CP, CR, BP, BR, CT, PR

### 12.4 `utils/permissions.ts` + `permissionMatrixData.ts`

- `DEFAULT_PERMISSIONS_MATRIX` — 68 operation keys × 12 roles
- `isOperationAllowed(opId, userRole, ...)` — server matrix → localStorage → defaults
- `canUserSeeAllBranches(user)` — SUPER_ADMIN, INVENTORY_MANAGER, HEAD_OFFICE_ADMIN
- `getAllowedBranchIds(user, branches)` — resolves accessible branch list
- `setServerMatrix(matrix)` — caches the bootstrap-delivered matrix

### 12.5 `utils/warrantyCapture.ts`

- `warrantyEndFor(startAD, termMonths)` / `warrantyEndFieldError(startAD, endAD)` — the exact-expiry prefill and validation every capture surface shares
- `warrantyCoveredDefault(product, type)` and `applyWarrantyPrefill(...)` — the per-unit switch defaults from the product term; `covered: false` writes no coverage row, while a blank date on a covered unit is a form error rather than a silent fallback
- The old derived `getWarrantyInfo()` 12-month countdown was deleted in WTY-8; state now comes from the stored `end_date_ad` on the server

### 12.6 `utils/nprFormat.ts`

- Multi-currency formatting: configurable code, locale, position (before/after), decimal places
- `CURRENCY_PRESETS` for common currencies; default NPR

### 12.7 `utils/sessionCache.ts`

- `saveUserSession(user, rootUser, token)` — persists auth state to localStorage
- `saveRecentBootstrapCache(data)` — caches full bootstrap state for instant UI load
- Keys: `inventory_user_session`, `inventory_bootstrap_cache`

### 12.8 `utils/excel.ts`

- exceljs-based replacement for the removed vulnerable `xlsx@0.18.5` (Prototype
  Pollution + ReDoS, no fixed version). Only consumer: `BsCalendarUtility.tsx`.
- `readFirstSheetRows(buffer)` — first sheet → row objects keyed by the header row.
  Preserves xlsx's `sheet_to_json(defval:'')` contract: empty cells → `''`, numeric
  cells as full-precision strings (`'2086'`, never `'2086.0'`), so the component's
  `.split('.')[0]` integer extraction is unchanged.
- `buildTemplateWorkbook(sheetName, rows)` — builds download-template bytes from an
  array-of-arrays (header row first).
- Bundle note: exceljs lives in its own `vendor-excel` chunk; the component is
  `React.lazy`-loaded so the ~270 kB gz library downloads only on first visit to the
  BS calendar tabs.
- Tests: `tests/excel.helper.test.ts` proves roundtrip + numeric-precision equivalence
  with the old parser.

### 12.9 `utils/productGroupBehavior.ts`

- The client twin of `product_groups.behavior`. Product-group NAMES are
  customer-editable master data, so screens must never branch on a literal
  name; `behaviorOf(name)` returns the fixed rule the app implements
  (`STOCK_ITEM` / `CONSUMABLE` / `FIXED_ASSET`).
- `setProductGroups(groups)` — seeded from the bootstrap payload in App.tsx and
  by the two screens that own the data; an empty/invalid payload is ignored so
  a failed fetch cannot blank the lookup.
- `activeProductGroups()` — the groups a NEW product may be assigned to;
  `isSellableProduct(product)` — the sales/issue gate.
- Until the first payload lands, `BUILT_IN_PRODUCT_GROUPS` reproduces the three
  groups the app shipped with, so first paint and demo mode behave exactly as
  the old hard-coded literals did. An unknown/legacy name is a stock item.
- Tests: `tests/productGroupBehaviour.test.ts`; the schema/repo side is pinned by
  `tests/productGroups.repo.test.ts` and the modal by
  `tests/productGroupModal.test.ts`.

---

## 13. Configuration & Environment

### 13.1 Environment Variables (`.env`)

```env
# Server
PORT=3000
NODE_ENV=development
AUTH_TOKEN_SECRET=<long-random-string>   # REQUIRED in production (32+ chars): the server
                                         # exits rather than start without it, because an
                                         # ephemeral secret logs everyone out on restart

# PostgreSQL
DATABASE_URL="postgres://inventory_user:securepassword@localhost:5432/inventory_db"
POSTGRES_HOST="localhost"
POSTGRES_PORT="5432"
POSTGRES_DB="inventory_db"
POSTGRES_USER="inventory_user"
POSTGRES_PASSWORD="securepassword"

# Rate limiting (login brute-force mitigation)
AUTH_RATE_LIMIT_MAX=4             # per-account FAILURES per window (default 4)
AUTH_RATE_LIMIT_IP_MAX=10         # per-IP attempts per window (default 10)
AUTH_RATE_LIMIT_WINDOW_MS=60000   # 1 minute (default)
AUTH_RATE_LIMIT_DISABLED=false    # disable entirely (tests/dev only)

# HTTP hardening
JSON_BODY_LIMIT=25mb              # express.json limit (default 1mb)
SSE_MAX_CONNECTIONS_PER_IP=6      # concurrent SSE streams per client address
SSE_RATE_LIMIT_DISABLED=false     # disable the SSE cap (tests/dev only)

# Optional
DISABLE_HMR=true             # Disable HMR for AI agent editing
```

`.env.example` is the authoritative list of supported variables: every
variable it names is read by the code, and `tests/envDocs.guard.test.ts`
fails the suite if a knob is documented without a reader (or a removed one
comes back). Optional guarded knobs not shown above: `PG_POOL_MAX`
(default 40), `PG_CONNECT_TIMEOUT_MS` (default 2000),
`PG_STATEMENT_TIMEOUT_MS` (default 30000; 0 = disabled),
`DB_BREAKER_FAILURE_THRESHOLD` (3), `DB_BREAKER_WINDOW_MS` (30000),
`DB_BREAKER_COOLDOWN_MS` (5000), `DB_BREAKER_MAX_COOLDOWN_MS` (30000),
`DB_RETRY_AFTER_SECONDS` (2; the invalid values stop boot), `TRUST_PROXY` (set
`true` only behind a reverse proxy — it makes `req.ip` honour
`X-Forwarded-For`, which the login rate limiter and the per-IP SSE cap key
on) and `RETURNS_APPROVAL_THRESHOLD_NPR` (default 200000 — returns at or
above it wait for approval).

### 13.1a Reaching this database from Windows (pgAdmin / psql)

The development login is the pair above, and it is the one to hand out:
user `inventory_user`, password `securepassword`, database `inventory_db`,
port `5432`. It is written in three places already — `.env`, `.env.example`,
and the README setup step (`POSTGRES_PASSWORD`) — and CI uses the same value.
`inventory_user` is a **superuser** on this development cluster, so pgAdmin sees
every schema and table with it. The `postgres` role is deliberately not this
project's login and does not share that password; do not reset it to match.

PostgreSQL runs **inside WSL**, so a Windows client cannot use `localhost`:
nothing forwards `127.0.0.1:5432` from Windows to the distro. Connect to the
distro's current address instead —

```bash
wsl.exe -d Ubuntu-24.04 -u root -- hostname -I     # e.g. 172.31.210.209
```

— on port 5432, with SSL mode **prefer** (the cluster has `ssl = on` and a
self-signed certificate, so pgAdmin's default succeeds; tick "trust server
certificate" to skip the hostname warning). That address is a NAT address and
**changes when WSL restarts**, so re-read it rather than reusing an old one.
`pg_hba.conf` admits `host all all 0.0.0.0/0 scram-sha-256`, which is what lets
the Windows host's adapter address (e.g. `172.31.208.1`) log in at all;
`listen_addresses = '*'` is already set.

Proved from Windows on 2026-12-01: a client on the host adapter logged in to the
distro address over TLS with SCRAM-SHA-256 (`AuthenticationOk`), then read
`cheque_instruments` from `inventory_db` (the table existed, zero rows).

**Capacity profile (2026-11-13).** The directory is sized beyond the 100k
baseline and recorded at 1,000,000 customers across 50 branches, 1,000 product
types, 500 concurrent readers and five years of history; the harness takes any
larger `PHASE0B_CUSTOMERS` value. The directory pages by a keyset cursor on
national/branch/status name-order indexes and keeps a trigram contains-search
index; the device-count subquery is indexed on both `customer_code` and
`customer_id`. Sales-invoice number/customer search is
trigram-indexed, and the newest-first registers (sales invoices, purchase
orders/invoices, stock operations, transaction/audit logs) have branch-leading
page indexes. `PG_POOL_MAX` defaults to 40 and JSON responses above 1 KiB are
gzip-compressed. This remains a single Node instance: multi-instance
deployments must add PgBouncer (pool sum below the PostgreSQL budget) and
should route heavy statements to a read replica.

### 13.2 Vite Configuration & Code-Splitting Strategy

- Tailwind CSS 4 via `@tailwindcss/vite` plugin
- Path alias: `@` → project root
- **Manual chunks (three families):**
  - `vendor-react`, `vendor-icons` (lucide-react), `vendor-excel` (exceljs) — chunk
    order matters: `lucide-react` must be matched BEFORE the generic `react` substring
    check, or every icon lands in `vendor-react` (this bug shipped once — keep the
    boundary-anchored regexes)
  - `feature-<domain>-<Screen>` — per-FILE chunks for every feature screen, so a
    `React.lazy` screen truly leaves the startup graph (per-feature-GROUP chunks made
    lazy screens ride along with eager siblings — this also shipped once)
  - `shared-<name>` — per-file chunks for every `src/components|utils|hooks|contexts`
    module. ⚠️ Without this, Rollup merges a shared module into whichever feature chunk
    first grabbed it (observed: `DateField` ended up inside FixedAssetRegister's chunk,
    dragging a 40 kB finance screen into every inventory screen's import graph). After
    ANY `manualChunks` change, audit the emitted import graph — parse
    `from"./…"` statements in `dist/assets/index-*.js` — not just chunk sizes.
- **Lazy loading**: rarely-used screens use `React.lazy` + `<Suspense>` with the shared
  `TabLoadingFallback` spinner in `App.tsx` (24+ screens). Startup graph ≈ 262 kB gz.
  Eager by design: Dashboard, ProductManagement, StockOperations, PurchaseOrders,
  SerialLogRegister, BranchStockTracking, modals. exceljs loads only on first visit to
  the BS calendar tabs.
- HMR can be disabled via `DISABLE_HMR=true`

### 13.3 Build Pipeline

```bash
npm run dev               # Development: tsx watch server/index.ts (Vite dev server + Express)
npm run build             # Production: vite build + esbuild bundle server/index.ts → dist/server.cjs
npm run start             # Production: node dist/server.cjs
npm run lint              # TypeScript check (tsc --noEmit)
npm run setup:pg -- --force --skip-backup-check  # Database setup & migration (disposable DB; backup-verified for existing data)
npm run setup:postgres    # Database setup (shell installer)
npm run integrity:check   # Database integrity verification
npm run seed:bs-calendar          # Reference BS calendar (8 years, 2,922 days; the demo seed refuses without it)
npm run seed:verify               # Full reset & reseed (verification dataset)
npm run check:demo-coverage       # Proof that every module has demo rows (or a documented reason to be empty)
```

---

## 14. Deployment

### 14.1 Docker (Multi-Stage)

```dockerfile
# Stage 1: Build
FROM node:24-alpine AS builder
RUN npm ci && npm run build

# Stage 2: Production
FROM node:24-alpine
COPY --from=builder /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/server.cjs"]
```

### 14.2 PM2 (Process Manager)

```javascript
// ecosystem.config.js
module.exports = {
  apps: [{
    name: 'inventory-erp',
    script: 'dist/server.cjs',
    instances: 'max',  // clustered workers; REDIS_URL is required
    exec_mode: 'cluster',
    env: { NODE_ENV: 'production', PORT: 3000, REDIS_URL: 'redis://127.0.0.1:6379/0' },
    kill_timeout: 15000  // must exceed SHUTDOWN_TIMEOUT_MS so the drain can finish
  }]
};
```

On `SIGTERM`/`SIGINT` the server stops accepting, ends live SSE streams, lets in-flight requests
finish (bounded by `SHUTDOWN_TIMEOUT_MS`, default 10s), closes the pool and exits 0 — see
`server/src/boot/lifecycle.ts`. `kill_timeout` must stay above that bound, or pm2's `SIGKILL` cuts
the drain mid-response. A failed boot, an uncaught exception and an unhandled rejection all exit 1
through the same path, with the reason written synchronously to fd 2 (pm2/docker log pipes are
async, so an unflushed write can be lost). In development a runtime fatality is logged and the
process keeps serving, because `tsx watch` does not restart a crashed child.

#### Horizontal workers and shared state (SCALE-1)

`ecosystem.config.js` now runs `instances: 'max'` with `exec_mode: 'cluster'`. Any
`NODE_ENV=production` process — clustered or a single worker — **requires** `REDIS_URL` or
`REDIS_TLS_URL`; `assertSharedStateForWorkers` refuses to boot without it and
`initializeSharedState` refuses to serve when the named server cannot be reached, so a deployment
can neither silently get N independent security controls nor fall back to per-process state.
`server/src/state/sharedStore.ts` owns the Redis command/subscriber clients; the in-memory store
belongs to a dev server and the unit tests.

The login/forgot-password limits and the SSE stream cap use one Redis sorted-set bucket per
key, so a budget consumed on worker A is enforced on B; Redis outage fails closed with `503
SHARED_STATE_UNAVAILABLE`, and the admin release clears the same keys. Session fingerprints
(`session:ver:<userId>`) are written by login, profile, user-admin, HR and payroll status
changes; every worker checks Redis before accepting a token, and a miss reads the `users` row
once and repopulates. Boot schema/seed is leader-elected by `SET NX PX` with a fencing token;
document numbers and ledger writes keep their PostgreSQL row locks. `broadcastChange` still
writes this worker's SSE clients immediately, then publishes to `isp:sse:changes`; every
worker's subscriber writes to its own clients, preserving the per-client `dataVersion` and
reconnect resync contract. Shutdown ends SSE clients, closes the Redis subscriber, then the
PostgreSQL pool. The reference caches in `server/src/state/runtimeState.ts` remain per-worker
and are rebuilt from PostgreSQL; SCALE-4 owns the shared cache and write invalidation.

Every worker must read the same `AUTH_TOKEN_SECRET` — the production boot check above makes
that mandatory. Keep `proxy_read_timeout` above the 25 s SSE keep-alive. Deployer-facing text:
[README — Horizontal workers and shared state](README.md#horizontal-workers-and-shared-state).

### 14.3 Database Setup Options

```bash
# Option 1: Node setup engine (schema + master + demo data)
# Requires --force and a verified backup younger than 24 h; a fresh/disposable
# database explicitly bypasses the backup proof.
npm run setup:pg -- --force --skip-backup-check

# Option 2: Shell script (can auto-install PostgreSQL; Linux/macOS/Windows Git Bash)
npm run setup:postgres

# Option 3: Manual (existing PostgreSQL)
psql -U <user> -d inventory_db -f scripts/schema.sql
```

### 14.4 Verified backups and the destructive setup guard

`npm run backup` writes a verified dump, manifest, SHA-256 and `.verified`
marker. `npm run check:restore-drill` proves the newest verified dump restores
into a disposable database. `npm run setup:pg` is destructive and now refuses
without `--force` plus a verified backup younger than
`BACKUP_VERIFY_MAX_AGE_HOURS` (default 24 h); `--keep-data` is exempt, and
`--force --skip-backup-check` is the explicit disposable/CI override. The guard
runs before any database connection or shell installer. BAK-1 through BAK-5 are
complete. `docs/disaster-recovery-runbook.md` is the operator procedure for
backup inventory, roles/two-person restore approval, cron/systemd schedules,
pgBackRest or WAL-G configuration, logical/scratch/PITR restore, post-restore
`restore_checks.sql` + `integrity:check` + `smoke` verification, monitoring
thresholds and the rehearsal log. It records the honest dump-only 24 h RPO
versus the WAL-gated ≤15 min target, the 2 h RTO, the measured 22.5 s drill, and
the capabilities **not provisioned** here (off-host storage, schedules, keys,
WAL archive, alert delivery). `tests/disasterRecoveryRunbook.test.ts` pins it,
and `README.md` / `UPDATEPROCESS.md` point to it. Round 12 closed with
**OPS-3**: `scripts/measure_bootstrap_payload.mjs` measured the real payload at
157,569 gzip bytes, then the audit trail and the two paged return registers moved
to deferred `GET /api/bootstrap/local?key=…` hydration; the measured payload is
now 6,198 gzip bytes (−96.1%). `tests/bootstrapPayloadMeasure.test.ts` and the
bootstrap/register guards pin the arithmetic, the moved keys and the cold-load
hydration rule. SCALE-1 then moved the security/session/lock/SSE state to Redis
and switched pm2 to cluster mode. **SCALE-2 (2026-11-16)** trimmed the login
payload to the identity/permission shell plus branches, fiscal years, company
profile, settings/preferences and `dataVersion`/ETag; products, stock, suppliers,
categories, product groups, UoM, locations, approvals and damage records are
deferred after first paint. The measured payload is **2,489 B gzip** on the demo
database and **10,421 B gzip** with 500 branches (temporary fixture rows removed).
The shared signed cursor in `server/src/utils/keysetCursor.ts` powers
`{ items, nextCursor, hasMore }` pages on customers, sales invoices, stock
operations, serial log, journals, subledger entries, audit logs, purchase
returns and sales returns, with `400 SCOPE_REQUIRED` when a cursor read has no
branch, bounded date range or single customer. The keyset registers (customers,
sales invoices, consumables/stock operations, serial log, posted vouchers,
subledger book ledger, audit, both return registers, the pullout/damage/log
Stock Operations panels and the customer ledger's open-invoice picker) load the
first page with `limit` and append through `nextCursor`; filters reset the
cursor, Load more ends at `hasMore=false`, and a scope refusal is a visible
state. The serial-focused audit lookup keeps its targeted capped read; the audit
stock-movement sub-tab and operational registers outside the SCALE-2 set keep
bounded offset windows. The absent `api_key_audit_logs`/journal-line endpoints are stated
open items in the SCALE-2 note; `EXPLAIN`/5M timing and partitioning remain
SCALE-3.

### 14.5 Production deployment checklist — fixed-asset Phase 4

Run this once per environment that receives migration 0069–0073. Each item is a
release blocker, not an optional hardening step.

**1. Raise the PostgreSQL lock table before the first restore drill.**
`DROP SCHEMA public CASCADE` (used by `restore.sh --force` and the BAK-2/BAK-3
drills) takes a lock on every relation it drops. This database is already at
~2,937 relations, and the default `max_locks_per_transaction = 64` fails with
`out of shared memory` mid-restore. Set it to **256** in `postgresql.conf`:

```conf
max_locks_per_transaction = 256   # requires a restart
```

For containers, pass `-c max_locks_per_transaction=256` in the Postgres
command (or the equivalent managed-service parameter group), restart, and
verify with `SHOW max_locks_per_transaction;`. Re-run
`npm run check:restore-drill` after the change; both BAK suites must be green
before the release.

**2. Apply migrations through `0073_asset_lifecycle_event_bs_dates`.**
A normal boot applies them and logs
`Schema migrations at 0073_asset_lifecycle_event_bs_dates`. Confirm that line,
then check `v_serial_custody` exists and `asset_lifecycle_events` carries
`original_install_date_bs` / `warranty_end_date_bs`. 0072 changes the events
branch FK to `ON DELETE CASCADE`; 0073 adds the BS halves of the preserved
warranty window.

**3. Assign the two Phase 4 permissions immediately after deploy.**
- `assets-review` → operations and admin roles: `SUPER_ADMIN`,
  `INVENTORY_MANAGER`, `BRANCH_MANAGER`, `HEAD_OFFICE_ADMIN`, `ACCOUNTANT`.
  Until the review-queue screen ships, this grant is what lets a web/POP
  completion auto-apply in one step; callers without it stage a `WEB` event
  that nobody can action from the UI yet.
- `assets-capitalize-approve` → finance only: `SUPER_ADMIN`, `ACCOUNTANT`,
  `HEAD_OFFICE_ADMIN`. Never grant it to store or branch staff: the apply path
  is the GL gate for CAPITALIZATION events.

Verify both by signing in as a store user (stages, cannot capitalise) and a
finance user (may apply LIFECYCLE and CAPITALIZATION) against
`GET /api/assets/review-queue`.

**4. Smoke the custody path.** Stage an install from mobile, confirm
`GET /api/assets/custody` still shows the unit with its technician, apply the
event as an approver, and confirm the serial moves to the customer without a
journal. A return must leave its SELLER coverage current.

---

## 15. Known Patterns & Design Decisions

### 15.1 The Bootstrap Pattern

The first-paint state is loaded in **one HTTP call** (`GET /api/bootstrap`). This endpoint:
- Accepts `branchId` and `fiscalYearId` query parameters
- Runs the master-data/query fan-out via `Promise.all()` and computes the financial summary in SQL
- Returns only the identity/permission shell, branches, fiscal-year context, company profile, settings/preferences and the computed summary (SCALE-2). Every master/ledger array — including the audit trail, returns, stock, products, suppliers and locations — is served by its paged endpoint or deferred `GET /api/bootstrap/local?key=…`
- Supports branch and fiscal year scoping at the SQL level (not post-filter in JS)

### 15.2 Write-Then-Refresh Pattern

Every mutation writes to **PostgreSQL only** (the single source of truth). After the write commits, an automatic Express hook re-reads every cache table from PostgreSQL (`refreshOperationalCache` over the single `CACHE_LOADS` list) **before** the response is sent, so the caller's next read always sees committed state.

The server's in-memory arrays are pure read caches: they are declared `readonly` so the TypeScript compiler rejects any code that mutates them in place (all updates go through pure copy helpers like `withPrepended`/`withReplaced` and are immediately reconciled by the refresh fan-out). This removes the old dual-write drift problem: the cache can never permanently diverge from the database.

### 15.3 Fiscal Year Data Scoping

When viewing historical fiscal years:
- The bootstrap endpoint fetches from `fiscal_year_opening_stock` instead of current `inventory_stock`
- Stock, transactions, and audit logs are filtered by the fiscal year's AD date range
- Fixed assets are NOT filtered by fiscal year (they persist across years)

### 15.4 Sidebar Navigation Model (multi-open groups)

The sidebar is a single always-visible column (`client/src/components/layout/Sidebar.tsx`):
- Menu groups expand **inline** — sub-items render directly below their group. There is deliberately **no** flyout panel, back button, collapse button, or push-mode layout shift (all removed in Arc 17).
- **Multi-open groups**: each group header toggles only itself, so several domain groups can stay open while the user moves between them. The fixed header carries **Expand all** and **Collapse all** actions (disabled when there is nothing to do), which is the only bulk control — there is no expand/collapse-current action. The active page's group opens automatically on navigation, and navigating never closes groups the user opened. The open-group set persists in `localStorage` (`inventory_sidebar_open_groups`): a first visit opens the active page's group, a stored empty array (Collapse all) stays collapsed, and a stored set survives a reload. Stored ids are intersected with the groups the current menu renders — a removed group or one this role cannot see is ignored, the mount-time persist rewrites storage without it, and an all-stale set falls back to the active page's group rather than opening nothing. The navigation effect is guarded against StrictMode's double mount and keys only on `activeTab`, so neither the second mount nor a permission-matrix refresh re-opens the active group over the saved state.
- Eight domain groups, ordered Overview → Inventory → Procurement → Sales → Warehouse → Finance → Master Data → Administration. Rows inside a group carry sticky `Registers` / `Forms` / `Reports & exports` headings (`<h3>`), emitted only before the first visible item so permission filtering never leaves an empty heading.
- Group headers expose `aria-expanded` and `aria-controls` (only while expanded); the scrolling list is a labelled `<nav>`, and exactly one item carries `aria-current="page"`.
- Global search (press `/`) filters items across all groups and labels each hit `Group · Section`.
- Base width 288 px. A visible splitter on the right edge resizes the rail between 240–520 px (pointer drag, ArrowLeft/Right in 16 px steps, Home/End to the bounds, double-click resets); the width persists in `localStorage` (`inventory_sidebar_width_px`) and the rail is capped at `85vw`. Labels wrap (`break-words`) with their full text in `title` — they never ellipsize, so the minimum width stays readable.

### 15.5 Finance Dashboard — ledger-backed, moved to Overview

The `financial-statements` tab (menu label: **Finance Dashboard**, permission key `fin-statements`, path `/finance/overview`) lives in the **Overview** sidebar group. It replaces the old management matrix with a ledger-backed dashboard: net profit, revenue, cash and bank, working capital, income allocation, monthly cash-book movement, AR/AP aging and server-computed ledger controls. Prior-year comparisons use the prior fiscal year's same elapsed period. All figures come from `GET /api/accounting/statements/*`, `/api/accounting/cash-book` and `/api/accounting/aging` — never from the operational registers.

Governance and analysis additions:
- **Branch comparison** reads each scoped branch's own posted P&L and balance sheet (plus the consolidated row when the scope is `ALL`) through the existing statement APIs. It loads only while the comparison view is active; it is deliberately not part of the initial dashboard batch.
- **Drill-through** opens a shared posted-line drawer from every KPI card and every ledger control. Statement KPIs use `GET /api/accounting/statements/group-lines`; controls use `GET /api/accounting/statements/account-lines`, which includes opening lines before the period (the drawer labels opening vs period and links each journal to the full voucher).
- **Print** renders a print-only, non-interactive summary (global print CSS hides buttons) for the active view. **Export CSV** writes the active mode: the KPI/income/cash/aging/control schedule for Overview, or the branch rows for Branch comparison.

Deliberate decisions (do not revert):
- Keep the tab id `financial-statements`, permission key `fin-statements` and canonical path `/finance/overview`; they are saved in preferences, notification payloads and the RBAC matrix.
- The dashboard is keep-mounted and pre-mounted at workspace start (with Company Overview and the Inventory Dashboard) for accounts that can open it. Its posted-ledger batch runs one prewarm read while hidden so the first visit shows calculated figures without a second read; re-activation, Retry or a register refresh reads again, and hidden tabs must not poll the ledger.
- Prewarm lifecycle follow-up (2026-12-21): all three prewarmed dashboards use `usePrewarmLifecycle`. A fresh hidden read is reused on first open; a failed or partially failed read retries once; a read older than 60 s or taken before a register refresh token changed refreshes after first open while the prewarmed figures stay visible. Register-token bumps while hidden do not fetch hidden. Startup cost baseline measured locally: 16 hidden reads (pinned in `tests/dashboardPrewarmQuiet.test.ts`) and 983 ms cold / 985 ms warm production splash on Create Sales Invoice with 0 visible fallback/spinner frames. Keep the startup request count pinned before adding more prewarm reads.
- The server owns every tie-out: balance-sheet balance, cash-flow reconciliation and AR/AP control agreement. A failed optional panel is named in the amber partial-read warning instead of taking down the whole dashboard.

### 15.6 Date Handling

- **AD (Gregorian) dates** are the source of truth — stored as `DATE` in PostgreSQL, parsed as plain `'YYYY-MM-DD'` strings (not JS Date objects)
- **BS (Bikram Sambat) dates** are derived from `bs_day_records` table or client-side calendar engine
- Server-side `pg.types.setTypeParser(1082, value => value)` keeps DATE columns as strings
- Both dates appear on most transactional records (`_date_ad` and `_date_bs` columns)

### 15.7 Real-Time Sync

- Server uses **SSE (Server-Sent Events)** at `/api/sync/stream`
- The stream is **authenticated** (HMAC token via header or `?token=`; the client attaches the
  stored token from localStorage) and **capped** at `SSE_MAX_CONNECTIONS_PER_IP` concurrent
  connections per address (slot revoked on disconnect)
- On any mutation, `broadcastChange()` sends a `{ domain, dataVersion, … }` event to all
  connected SSE clients; the domain is resolved server-side in `server/src/syncDomains.ts`
  (audit module or explicit event type, e.g. `CREATE_PURCHASE_ORDER → PROCUREMENT`)
- The client coalesces events into 250ms bursts (`SseDomainBurst`, extracted into
  `client/src/utils/registerRefreshDomains.ts`): a burst resolving to ONE recognized domain
  re-fetches only that domain's bootstrap slices (`GET /api/bootstrap/local?key=…`);
  unknown domains, mixed bursts and slice-fetch failures fall back to `refreshAllData()`
  (full bootstrap), so the UI can never be left stale
- The six self-fetching paged registers refresh separately: `DOMAIN_REGISTER_KEYS` bumps the
  matching register counter per domain, and `refreshAllData()` bumps ALL six counters
  (`bumpAllRegisterRefresh`) — see §15.12 for the source guards that pin this wiring
- This enables **real-time multi-user collaboration** without WebSocket complexity

### 15.8 Case-Insensitive Serial Identity

Serial uniqueness is enforced case-insensitively everywhere — DB unique indexes use `lower(...)`, and all application-level duplicate checks, cascade renames and lookups compare `lower(trim(value))`. A device serial, PON or MAC differing only in case is treated as the same identifier.

### 15.9 ID Generation

- Most IDs use `Date.now()`-based patterns: `prod-1694000000000`
- Document numbers are issued from `document_sequence_daily` as `{DOC_TYPE}-{BRANCH}-{YYYYMMDD}{NNNN}` (atomic, per-branch, daily)
- Serial-log rows use stable ids derived from the device serial for idempotent seeding

### 15.10 Repository Layer (models/*.repo.ts) and the No-Inline-SQL Guard

Every SQL string, column list, and param builder lives in a per-domain repository under `server/src/models/` (bootstrap, masterdata, procurement, shipments, misc, admin, inventory, auth, reports, permissions). Controllers keep only HTTP concerns and execute repo-owned constants and builders.

- Param builders are typed against `client/src/types` interfaces where they exist (e.g. `auth.repo.ts` types returned rows as `User`)
- Shared SQL is **re-exported** between repos instead of duplicated (e.g. `inventory.repo.ts` re-exports `misc.repo`'s transaction-log insert)
- `reports.repo.ts` provides composable WHERE-scope accumulators (`appendFiscalYearScope`, `appendBranchScope`, `appendAdDateRangeScope`) used by the financial-summary builders

The convention is enforced by `scripts/check_no_inline_sql.ts` (`npm run check:no-inline-sql`), a lexical scan of `server/src/controllers` that fails the build when a controller contains SQL-looking string literals. It deliberately skips comments, template interpolations, and English prose that merely starts with a keyword (it requires structural pairs like `UPDATE … SET` / `DELETE … FROM`), and executing `pgPool.query(REPO_CONSTANT, params)` is the expected pattern. CI runs it as a dedicated step after `npm test`.

### 15.11 CI Gate Pipeline

**Local verification (2026-12-11).** This workstation is a 2-core / 4-thread
host, so the pipeline below is not the default local run: verify a change with
the fast path — the typecheck, the `static-checks` phase and the test files that
cover the changed modules, with a revert proof when behaviour is added — and let
the pull request's GitHub Actions run the six shards and
`static-checks-windows`. The rule, its commands and the hardware reason are in
[AGENTS.md](AGENTS.md) → "Local verification policy".

Every push/PR runs the gates below in order (`.github/workflows/ci.yml`); all must pass.
The job is bounded by `timeout-minutes: 30` (~6x the measured runtime) — a wedged step used to burn the
360-minute default per push, which is how an 86-minute hang in the npm test step (all tests green, the
lifecycle process tests left node's runner unable to exit; fixed) went unnoticed as "still running".

**Fresh-database fixtures (2026-10-15 — the red run is closed).** CI's database is created by applying
`scripts/schema.sql` and nothing else, while a booted server (`dbBoot`) and a dev install (`npm run setup:pg`)
seed reference data first: the demo branch master (`WH001`/`BRH01`), the fiscal-year master, and the BS
calendar in `bs_day_records`. Five suites used to assume that data (14 failures, first red run #84,
2026-10-05 — an empty `bs_day_records` makes `bsDateOr400()` reject every dated write, an absent `WH001`
violates `inventory_stock.branch_id` and aborted receiveLane403's whole `before` hook, and an empty
`fiscal_years` made the bootstrap controller answer 503).

The fix lives in the tests, not in the CI step — seeding CI instead would hide the same gap from every
future suite. [tests/fixtures/referenceData.ts](tests/fixtures/referenceData.ts) is the shared provider:
`ensureDemoBranches()` inserts the rows `dbBoot` inserts, `ensureFiscalYearMaster()` the fiscal-year master,
and `ensureBsDayRecords()` / `ensureReferenceData()` DERIVE the BS day row from the bundled
`DEFAULT_BS_YEARS_SERVER` calendar via `buildBsDayRecordsForYear()` (the same mapping `setup_db.js` writes),
so no fixture carries a hardcoded BS literal. All statements are idempotent (`ON CONFLICT DO
NOTHING/UPDATE`); a date outside the bundled calendar throws rather than skipping. Two defects surfaced on
the way: serialGateHttp's `skippable` latch was evaluated when `test()` was called (during collection, before
`before()` ran), so it never skipped and failed with `ECONNREFUSED` on port 0 — the always-resolving fixture
replaced it; and the bootstrap controller dereferenced `selectedFiscalYear.id` unguarded, so with no fiscal
year flagged current it threw a TypeError into its own catch block and answered *"PostgreSQL is unavailable"*
while the database was up.

**An unusable fiscal-year master is not a database outage (2026-10-15).** That second defect is now fixed at
the source rather than hidden by the fixture. `selectBootstrapFiscalYear()`
([server/src/utils/fiscalYear.ts](server/src/utils/fiscalYear.ts)) resolves the year the payload is scoped to
and returns *why* it could not: a nonexistent explicit `fiscalYearId` is **400** `fiscalYearNotFound` (never a
silent fall-back to another year), an empty master is **409** "No fiscal year is configured…", and a master
with no year flagged current is **409** "No fiscal year is flagged as current…" — each naming the screen that
fixes it. 503 stays reserved for the case it describes (a connection that genuinely failed). The client no
longer retells it either: `DatabaseSetupBanner` infers reachability from the very payload the refusal blocked,
so it used to announce "PostgreSQL Offline — run the setup commands" for a connected database;
`BootstrapBlockedBanner`
([client/src/components/common/BootstrapBlockedBanner.tsx](client/src/components/common/BootstrapBlockedBanner.tsx))
now shows the server's own message and clears on a successful load. `DatabaseSetupBanner` is reserved for a
known 503 (it renders nothing while the state is still unknown), and the shell overlays both notices below the
header so arriving or clearing a banner never resizes the workspace. Proven by
[tests/bootstrapFiscalYearHonesty.test.ts](tests/bootstrapFiscalYearHonesty.test.ts), which drives four
fiscal-year states over real HTTP against a throwaway database built from `schema.sql` alone — and which
fails with the old 503 body on the pre-fix code.

1. `npx tsc --noEmit` — type errors
2. `npm test` — 3709 tests against a real PostgreSQL 18 service container
   (schema.sql is applied first: it doubles as the fresh-install proof and the
   drift-guard baseline). Zero DB skips — no-DB skips are history. The two
   unconditional skips are Windows-only real-signal checks (a real OS SIGTERM
   cannot be delivered to a child there); CI runs both. The suite includes the
   live drain check (tests/lifecycleLiveDrain.test.ts): it creates its own
   throwaway database, boots the REAL entry against it, sends a real SIGTERM
   while an authenticated request is genuinely in flight, and asserts that
   response completes and the process exits 0 on its own. The overlap is
   synchronized, not slept on: the login POST sends its headers with
   `Expect: 100-continue` and holds the body back, and the test signals only
   after the server answers `100 Continue` — an answer its HTTP parser produces
   in the same step that counts the request in flight. The fixed 500 ms sleep
   it replaced could pass before the request was counted under shard-6 load,
   which is what flaked this file on PR #29. That step also sets
   `LIVE_DRAIN_REQUIRE_REAL_SIGNAL=1`, which makes the check's preconditions
   mandatory: on CI a platform that cannot deliver the signal, a missing
   service container or a user without CREATEDB FAILS the build instead of
   quietly skipping the only real-signal proof. Unset locally, so dev runs
   keep skipping it on Windows. The suite is green against a schema-only
   database: the five suites that used to assume seeded reference data now
   provision their own (tests/fixtures/referenceData.ts).

   A failing run is diagnosable WITHOUT downloading the job log (job logs need
   an authenticated API request). On a non-zero exit with `GITHUB_ACTIONS` set,
   scripts/run_tests.mjs hands the reporter output it captured to
   scripts/ciTestAnnotations.ts, which prints one `::error file=…,line=…`
   annotation per failing test (rendered on the run page and the Summary tab)
   and appends a job-summary table listing every failure. It never changes the
   exit status, and its parser is pinned to real reporter output (spec and TAP)
   in tests/ciTestAnnotations.test.ts. Node ships no `github` reporter
   (`node:test/reporters` exports only dot/junit/spec/tap/lcov), which is why
   this is hand-rolled.

   A shard runs in two phases, and that is what keeps the database suites from
   colliding (2026-12-03). Suites whose subject is the database itself — closing
   and reopening a ledger period, `readModels`' shared-table TRUNCATE plus its
   fiscal-year close, and the five that dump, restore or verify the live
   database — run first, one at a time, before any parallel process exists; the
   rest of the shard then runs as before. The classification is
   `scripts/testDbExclusive.mjs`: the list, the four operation patterns that
   define it, and `partitionDbExclusive`, which the runner uses to split its file
   list. `tests/dbExclusive.guard.test.ts` scans `tests/` and fails when an
   unlisted suite performs one of those operations, so a new suite cannot quietly
   re-introduce the collision. Adding one means adding it to the list, never
   raising a timeout or moving it to another shard: run alone such a suite is
   green, and in parallel it turns its neighbours red — counted rows shifting
   under a dump (`[restore:verify] MISMATCH`), a `409` "period is closed" from
   another suite's close, a `500` from a TRUNCATE deadlock.

   The shard plan is its own CI gate (`npm run check:shard-plan`, a step in
   `.github/workflows/ci.yml`): every `tests/*.test.ts` needs a measured duration
   in `scripts/testDurations.json` and a place in exactly one shard of
   `scripts/testShardPlan.json`, so a new suite can never quietly run nowhere.
   Adding, removing or markedly slowing a suite means `npm run test:durations`
   (a full measured run at the script's bounded `TEST_CONCURRENCY=4`, which also
   runs the docs-count gate) then `npm run shards:build`, committing both files.
   Both files were last measured on 2026-12-04, when the suite held 3279 tests
   and cleared the six suites that had landed since the previous measurement
   (`bsPeriodPresets`, `bsReportingWindow`, `bsReportingWindow.api`,
   `companyReportingCard`, `companyReportingSettings.api`, `vatReturn.api`).
   The suites added since (`toolchainAgreement.guard`, `shardDrift.guard`,
   `secrets.guard`, plus new cases in `overrides.guard` and `ciLocal`) carry an
   estimated duration until the next measured run, so read `measuredAt` in
   `testDurations.json` to know which day the table describes. The gate is green
   for today's 3709-test suite: run it before any session that adds or splits a
   test file, and do not leave a red `check:shard-plan` behind for the next one.

   The table is a measurement, not a constant, so a monthly job
   (`.github/workflows/shard-plan-drift.yml`, `npm run check:shard-drift`) fails
   when `scripts/testDurations.json` is more than 90 days old or the heaviest
   shard is more than 1.5x the lightest, and opens an issue naming the two
   commands. It is deliberately not a push gate: a red build on a week nobody
   committed anything is a gate people learn to ignore. `run_tests.mjs` writes
   the measurement date with the table, so the age is a fact in the file rather
   than something a reader has to find in `git log`.
3. `npm run check:no-inline-sql` — repository-layer convention (§15.8)
4. `npm run check:no-raw-dialogs` — no native alert/confirm/prompt in the
   client; every dialog goes through useDialog().
5. `npm run build` — production bundles (vite + esbuild). Catches
   bundling-only breakage (bad imports, chunk misconfig) that typecheck misses.
6. `npm run check:bundle-budget` — entry-chunk and eager-graph gzip budgets,
   so a screen accidentally re-added to the eager imports fails CI.
7. Boot timing — `npm run setup:pg -- --force --skip-backup-check` seeds the demo account into the app
   database (the suite above only uses throwaway databases), then
   `npm run check:boot-timing -- --budget-ms 12000` serves the production
   `dist/` bundle on a free port, reloads the saved **Create Sales Invoice** tab
   twice in headless Chrome (empty and warm bootstrap cache), and samples every
   animation frame. It fails if `#tab-loading-fallback` or `#app-sync-spinner` is
   ever genuinely visible after `#boot-splash` lifts, or if `#root` is ever blank —
   a DOM-presence test cannot catch that, because the splash covers both. It also
   asserts the settled screen and that the warm reload never mounts the shell
   spinner, and prints the splash window (measured 2026-10-29: ~0.93–1.12 s cold,
   ~0.30–0.39 s warm). It also proves the settled page can **receive input** —
   the tab is brought to the front and must report visible and focused, `<main>`
   must hold an interactive control, and the chosen control must pass the
   browser's own hit-test, not be disabled or read-only, take focus, and change
   value when typed through the real event path; the failure names the element
   and the reason. `--inject overlay|disabled|readonly|unfocusable|nontyping|shell`
   reproduces each state, `--self-test` proves all are caught, and
   `--inject-exception` throws a real app exception to prove that path still
   fails. Against a live dev server (`--base-url`) Vite's HMR client's own
   `WebSocket closed without opened.` from `/@vite/client` — thrown when the
   check's repeated navigations close its socket mid-handshake — is counted and
   printed as ignored dev tooling; that exact message from that exact script is
   the only page error ignored, and the production bundle ships no HMR client at
   all. A missing browser or a failed login fails the job — there
   is no skip path. A launch that dies before writing `DevToolsActivePort` (a
   known GitHub-runner flake) is retried up to three times with a fresh profile
   before the gate fails, so a botched browser start cannot red the build. The
   12 s CI budget is generous because the gate is frame visibility, not speed. Still not part of `npm test`, which must stay runnable
   without a browser. See README's Operational Commands Reference.
8. `npm audit --omit=dev` — non-zero exit on any production-dependency
   advisory. Deliberately scoped: dev tooling advisories surface in local
   audits but do not block CI.
9. `npm run check:imports-declared` — every bare import in a tracked source
   file must name a package that file's own `package.json` declares (the root
   manifest, or `mobile-expo/` for the Expo app). An import that resolves only
   because npm hoisted it into `node_modules` is a dependency nobody upgrades,
   audits or removes on purpose, and the next override or lockfile change takes
   it away — as with the `rimraf` a test had been importing until 387c6b1
   declared it. Not a resolver: it does not prove the declared version provides
   the API, and it does not flag a declared package nothing imports.

10. `npm run check:test-fixtures` — no two test files that reach the database
    assign the same generated business key (`ONT-9001`, `SKU-1`) to a column
    `scripts/schema.sql` declares UNIQUE. A shard runs its files as parallel
    processes against ONE database, so the duplicate does not fail where the
    mistake is: the second file hits a unique violation and the shard goes red
    for a file nobody changed. Reference data and error codes are out of scope
    by shape (see the header of `scripts/check_test_fixtures.ts`).
11. `npm run check:overrides` — every `overrides` entry is in the register in
    §15.11a, and the register is what the lockfiles prove: no undocumented pin,
    no stale row, no pin the tree has outgrown, and no inert pin claiming to fix
    something. Also confirms `node_modules` matches `package-lock.json`. Every
    row carries the date it was last reviewed, and a row more than 180 days old
    fails: a pin's reason expires, and the date is what makes that visible.
12. `npm run check:toolchain` — the Node version is one version. `.nvmrc`,
    `engines.node`, every `FROM node:` tag in the `Dockerfile` and every
    `node-version:` in `.github/workflows/*.yml` must name the same major, and
    the Docker tag must be `major.minor.patch` — a floating `24-alpine` moves
    across Node minors between two releases. Each file is valid on its own, so
    without this gate a bump that updates one and forgets the rest passes
    everything while the release runs a Node no test executed.
13. `docker build` then a boot of the image (`docker-build` job) — the
    Dockerfile is what a release runs, and until this job existed nothing built
    it. The image is started against the CI PostgreSQL and Redis with
    `NODE_ENV=production`, and the job passes only when `/api/health` answers:
    a deleted base tag, a `COPY` of a path that moved, or a production
    dependency missing from the runner stage fails here instead of at a deploy.
    It is its own job because it needs a Docker daemon, so `npm run ci:local`
    does not reproduce it (`tests/ciLocal.test.ts` records that decision).
14. `npm run check:ci-parity` — `npm run ci:local` runs the same steps as this
    workflow. The runner exists so a change can be validated without a GitHub
    token, and a runner whose steps drift from the workflow reports a green the
    workflow would not give. `tests/ciLocal.test.ts` pins the job list and the
    local→workflow direction; this guard is the other direction, which is the
    one that rots silently. Writing it found two gates the runner had never run
    (`check:contract-parity` and `check:shard-plan`), which is the failure it
    exists to catch. Two allowlists keep it honest and both are decisions:
    `CI_ONLY_JOBS` (a Docker daemon, the six-shard merge, the scheduled restore
    drill) and `CI_ONLY_STEPS` (a destructive demo seed, a CI service-container
    preflight).
15. `npm run check:secrets` — no tracked file holds a credential-shaped string:
    a PEM private-key block, or a GitHub, AWS, Slack, Google, Stripe or npm
    token. Narrow on purpose — provider prefixes and key blocks, no entropy
    heuristic — because a guard that flags base64 fixtures gets switched off.
    It reads the tree, not the history: GitHub secret scanning with push
    protection is the layer that covers history, and the two are meant to be
    enabled together.

    `static-checks-windows` runs the typecheck and those same source guards on
    `windows-latest` with no database. Every other job is Linux and this
    repository is developed on Windows and WSL, so a drive letter, a backslash
    or a CRLF assumption breaks only there, on the machine the author uses.

    It is a required status check on `main` (ruleset 29083878), together with
    `static-checks`, `mobile-expo`, `docker-build`, `build-and-boot-timing`,
    the six `test-suite` shards and `docs-count-gate`, so a red Windows job
    blocks the merge. It joined the required set on 2026-12-09, after it passed
    on two pull-request heads. The first run failed at `check:overrides`:
    `spawnSync('npm')` cannot start the `.cmd` shim that npm is on Windows, so
    the guard read no tree from a checkout that had just run `npm ci`.

Dependency policy (the full register, with the proof that each pin still changes
resolution, is in §15.11a): `package.json` `overrides` pin `uuid@^11.1.1` (exceljs
transitive), `qs@^6.17.1` (the direct dependency both `express` and `body-parser` resolve through) and `source-map-js@^1.2.2`
(@tailwindcss/vite + postcss transitive — GHSA-68fv-2mgg-jv7q, which reached
CI's `--omit=dev` gate because tailwindcss/vite is a PRODUCTION dependency);
`npm audit` reports 0 vulnerabilities in both scopes. For uuid and source-map-js an
override is the fix, not a dependency bump: the vulnerable package is nobody's
direct dependency. If you
add a dependency, run `npm audit` locally — CI will fail the push otherwise, and a
newly *published* advisory turns the gate red on a main nobody touched (exactly how
this one arrived: the test step had been failing ahead of it since run 84, so the
audit gate was never reached until the fixtures fixed the suite).

Advisory response rule. The push gate stays `--omit=dev` on purpose, so the full
`npm audit` runs weekly instead: `dependency-audit.yml` (Mondays 04:41 UTC)
audits the root tree with dev dependencies and `mobile-expo`'s lockfile, which
is a second package the root audit cannot see. It may go red on a week nobody
committed anything — that is the week it earns its run. For any advisory, in
this order:

1. **Upgrade** to a release past it. This is the preferred answer and the only
   one that stays fixed by itself. `npm audit fix` may do it; `--force` may not,
   when it downgrades a package to escape the advisory.
2. **Override** only when the vulnerable package is not a direct dependency,
   and only after exercising its real consumer in this repo. Write down the
   consumer, the advisory, and the condition that lets the override go.
3. **Record** it in `worklist/parked.md`: the advisory, why (1) and (2) cannot
   happen yet, and the trigger that reopens it. Never hide one with `|| true`,
   `continue-on-error`, or by narrowing the audit scope.

The Expo app carries one scoped override of its own: `minimatch` is pinned to
`^11.0.12` for `@expo/fingerprint` alone. Two advisories reach it through the
`^10.2.6` range expo 58 asks for, and no 10.x release is patched — 11.0.8 is the
first. The proof is the call surface fingerprint actually uses (`new
Minimatch(pattern, opts)`, `.match`, `.pattern`, `.negate`) run over fingerprint's
own `DEFAULT_IGNORE_PATHS` under 10.2.6 and 11.0.12: identical decisions on every
pattern. The override can go when `@expo/fingerprint` declares minimatch >= 11
itself — the fingerprint in expo 58.1.2 (0.22.0) still asks for `^10.2.6`, so an
SDK bump would not have removed it. `cross-spawn` needed no override: `npm audit
fix` moved it 7.0.6 -> 7.1.2 inside the `^7.0.6` range its parents already ask for.

### 15.11a Dependency overrides and toolchain pins

An override is the one dependency change with no version to review. The same
`package.json` block pins a patched release, holds a version its parents already
allow, or names a package nothing resolves any more — and all three look alike.
`npm run check:overrides` (`scripts/check_overrides.ts`, a `static-checks` step)
reads this table and both lockfiles, and fails on any of these: an override with
no row, a row that is no longer an override, a pin the lockfile no longer
honours, a row whose `resolution` disagrees with what the lockfile proves, or a
tree that drifted from the lock (`npm ls`). Add a row in the same commit that
adds an override — an override without one is now a red build.

`resolution` is the proof, not a label. `active` means at least one consumer's
own range excludes the version the lockfile resolves, so deleting the line
would change what runs. `inert` means every consumer already allowed it: the
line records a floor and nothing else, and it may not claim to be fixing
anything.

Every row also carries the date it was last checked. An override's reason
expires — the advisory gets a patch, the consumer widens its range, the package
stops being resolved — and a table with no date cannot tell a decision made last
week from one nobody has read since. `check:overrides` fails when a row has no
date, a date it cannot read, a date in the future, or a date more than 180 days
old: re-read the row, prove it against the lockfile, and move the date, or take
the upgrade and delete the row.

<!-- override-register:start -->

| override | consumer (who asks for it) | advisory | pinned | resolution | remove when | last reviewed |
| --- | --- | --- | --- | --- | --- | --- |
| `exceljs > uuid` | exceljs 4.4.0 → `uuid@^8.3.0` (spreadsheet export) | none — a version floor: uuid 8 is out of support and the rest of the tree is on 14 | `^11.1.1` | active | exceljs declares uuid >= 11 | 2026-12-09 |
| `exceljs > minimatch` | exceljs → archiver → archiver-utils / readdir-glob → `minimatch@^5.1.0` | the ReDoS advisories the weekly audit reports against the 10.x line; no 10.x release is patched | `^11.0.33` | active | readdir-glob declares minimatch >= 11 | 2027-01-01 |
| `exceljs > unzipper` | exceljs 4.4.0 → `unzipper@^0.10.11` | the zip path-traversal advisory, fixed in 0.12.4 | `^0.12.5` | active | exceljs declares unzipper ^0.12 | 2026-12-09 |
| `source-map-js` | @tailwindcss/node, postcss and css-tree all ask `^1.2.1` | GHSA-68fv-2mgg-jv7q (source-map-js < 1.2.2), and tailwindcss/vite is a production dependency | `^1.2.2` | inert | on the next lockfile refresh: every parent already allows 1.2.2, so delete the line and keep the resolved version | 2026-12-09 |
| `glob` | rimraf 3.0.2 → `glob@^7.1.3`, archiver-utils → `^7.1.4` | the command-injection advisory against glob < 10, and the 2027-01 glob advisories fixed by 15.0.14+ | `^15.0.21` | active | rimraf 4+ (it drops glob) or archiver asks >= 15 | 2027-01-01 |
| `express > qs` | express 4.22.3 → `qs@~6.16.0` | the `qs` denial-of-service advisory below 6.16.1: express pinned the vulnerable minor with a tilde | `^6.17.1` | active | express asks >= 6.16.1 | 2026-12-09 |
| `body-parser > qs` | body-parser 2.4.0 → `qs@^6.16.1`, and the body-parser 1.20.9 copy express ships → `qs@~6.16.0` | the same advisory, reached through both parsers — the tilde in the 1.20 line is the one that needed the pin | `^6.17.1` | active | express ships body-parser 2, or the 1.20 line widens past the vulnerable minor | 2026-12-09 |
| `@expo/fingerprint > minimatch` | expo 58 → @expo/fingerprint → `minimatch@^10.2.6` | the two 10.x ReDoS advisories (see the paragraph above) | `^11.0.12` | active | @expo/fingerprint declares minimatch >= 11 | 2026-12-09 |

<!-- override-register:end -->

Toolchain pins live next to the dependency pins because they fail the same way:
silently, on a machine nobody inspected. `package.json` carries
`"packageManager": "npm@11.19.1"`, the version this tree was installed and
locked with, so corepack does not hand a build a different npm. The `Dockerfile`
builds and runs on `node:24.22.3-alpine`, not the floating `node:24-alpine`,
which moved across Node minors between two releases; `24.22.3` is the version
`npm test` runs on here, and `.nvmrc` (24) plus `engines` (`>=24 <25`) still name
the same major. Move the tag and `.nvmrc` in one commit, after a green suite.

The Expo app is its own package and is proven by its own CI job (`mobile-expo` in
`ci.yml`, mirrored by `npm run ci:local -- --only mobile-expo`): `npm --prefix
mobile-expo ci` then that app's own `typecheck` script. The root typecheck
compiles none of `mobile-expo/src`, and the two packages are two majors apart in
TypeScript, so a root-only gate proved nothing about the screens a technician
uses.

### 15.11b Major upgrades that are deliberately still open

An entry here is a decision NOT to move yet, with the person who owns the call
and the event that makes it a decision again. Anything not on this list and
still a major behind is an oversight; add it or take it.

Since 2026-12-09 a single wildcard rule in `.github/dependabot.yml` ignores
`version-update:semver-major` for every root dependency (`dependency-name: '*'`),
and `typescript` keeps its own minor ignore beside it. The wildcard is what stops
Dependabot from working through the majors one pull request at a time and
reopening them as slots free up; this table is the whole record instead. A major
still moves in its own branch with a green suite, never as a triaged pull request.

| upgrade | why it is open | owner | reopen when |
| --- | --- | --- | --- |
| Express 4 → 5 | `express` is a production dependency at `^4.21.2` (resolved 4.22.3). Every controller error path, router mount and `req.query` shape is written against 4, and 5 changes all three — the suite is the proof, and it must be green on the branch, not in the pull request. | server / API layer | a 4.x advisory arrives with no 4.x patch, or a new route needs a 5.x-only feature |
| Vite 6 → 7 (and 8) | `vite` is declared in both `dependencies` and `devDependencies` at `^6.2.3` (resolved 6.4.5). `@vitejs/plugin-react@5.2.0` already supports 7, so the risk is in this repo's build: the bundle budget and the boot-timing gate both measure the production bundle. PR #30 offered 8.4.1 on 2026-12-09 and failed CI, so 7 is the first step and plugin-react 6, which wants Vite 8, comes after it. | build / tooling | plugin-react drops Vite 6, or bundle-budget plus boot-timing pass on 7 in a branch |
| `@vitejs/plugin-react` 5 → 6 | The root build is on Vite 6 (resolved 6.4.5) and plugin-react 6 declares `vite@^8.0.0` as its peer, so the bump cannot install here at all — PR #10 failed `npm ci` with `ERESOLVE`. `.github/dependabot.yml` ignores the major so the same pull request is not reopened every month. | build / tooling | the root moves to Vite 8, or plugin-react 6 accepts Vite 6 or 7 |
| TypeScript 5.8 (root) vs 7.0 (app) | Two compilers, one major apart, and that gap is now intentional. `~5.8.2` typechecks `server/`, `client/` and `tests/`; the app moved to `~7.0.2` on 2026-12-09 when PR #15 merged, on the strength of the app's own tsc inside the `mobile-expo` job, so the app no longer constrains the root. The root stays on 5.8 until a root type or a root dependency needs a major; moving it is its own commit, with its own green suite. `.github/dependabot.yml` ignores `typescript` majors and minors, because 5.9 rejects a call in `tests/payrollAccounting.api.test.ts` (PR #21, closed on 2026-12-09), while 5.8.x patches still arrive. | types / tooling | a root type or a root dependency needs TypeScript 6 or later, or a 5.8-only type blocks a root package, or that 5.9 call is fixed and the move can be tried in a branch |
| React range: root `^19.0.1` vs app `19.3.0` | Both trees resolve `react@19.3.0` today, but the root allows a minor the app's exact pin forbids, and `@types/react` differs (`^19.2.18` vs `~19.3.0`). A hook type that exists on one side only would appear there first. | client / app | react-native's peer range moves, or a type error appears on one side only — then pin the app to the root's minor |
| jsdom 27 → 31 | `jsdom` is a devDependency at `^27.4.0` and supplies the DOM for the UI suite (`@types/jsdom` sits beside it). Four majors in one step, and a DOM change shows up as render-count and event differences, not a compile error — the suite is the only proof, so it must be green on the branch. | tests / client | a jsdom 27 advisory arrives with no 27.x patch, or a UI test needs a DOM feature only jsdom 31 has |
| redis 5 → 6 | `redis` is a production dependency at `^5.12.2` behind the shared store, the shared lock, the catalog cache, cache invalidation and the SSE fan-out (`server/src/state/*`, `server/src/realtime/sse.ts`), so a client major touches live cross-process state, and the suite plus a running server is the only proof. | server / infrastructure | a 5.x advisory arrives with no 5.x patch, or the cache layer needs a 6-only feature |
| lucide-react 0.546 → 1.x | The icon set is a production dependency at `^0.546.0` and imported across the client (Sidebar, Header, TrialBalanceView and more). A 1.0 can rename or remove icons, so every importing screen is in scope and the first failure is a build, not a test. | client / UI | a screen needs an icon that only 1.x ships, or an advisory appears in 0.546 |
| rimraf 3 → 6 | `rimraf` is pinned at exact `3.0.2` on purpose: `tests/xlsxExportPipeline.test.ts` loads it and runs it as the subject, to model what fstream does when ExcelJS deletes a temporary path. A new major changes that model, so the pin moves when the test is rewritten, not before. | build / tooling | ExcelJS or fstream drops rimraf from its dependency tree, or that test is rewritten against a newer rimraf |
| dotenv 17 → 18 | `dotenv` is a production dependency at `^17.4.2` and loads before the database connects, so a major changes how the process starts rather than what a screen shows. PR #31 was green on 2026-12-09 (`npm ci`, static checks, boot, deploy); the risk is in the boot and deployment steps, not the unit suite. | server / deployment | a 17.x advisory arrives with no 17.x patch, or a deployment file needs an 18-only feature |
| pdfjs-dist 4 → 6 | `pdfjs-dist` renders the PDFs in the document viewer. Two majors in one step, and the worker wiring (`GlobalWorkerOptions`) plus the canvas render path are version-specific, so the viewer is the proof. PR #32 failed CI on 2026-12-09. | client / documents | a 4.x advisory arrives with no 4.x patch, or a PDF the viewer must open fails on 4.10 |

### 15.12 Source Guards — every screen's fetch surface is pinned

The staleness class of bug this codebase kept hitting (a register that fetches its own
paged rows but never re-runs when an SSE event arrives) is guarded by source-reading
tests in `tests/registerRefreshDomains.test.ts`. The tests read the real component files,
so any unwired new fetch fails the suite instead of shipping:

- **No-fetch tabs** — StockMovementLedger and AssetDeployments must contain zero `api.*`
  calls; DamagedStockTracking's surface is pinned to its four non-grid calls (BS-calendar
  gate + reversal/disposal flows).
- **Wired registers** — PurchaseOrders (`getPurchaseOrders` only), PurchaseInvoices
  (`getPurchaseInvoices` + the three payment-modal calls), SerialLogRegister
  (`getSerialLogs`, `lookupSerial`, both serial-edit mutations; NOTE its wiring prop is
  `refreshKey`, not `sseRefreshKey`) and StockOperations (since §G commit 2 the HOST is
  pinned to its two chrome reads only — `getBsDayRecordByAdDate` + the exchange tab's
  `getCustomerDevices` for the tab-bar counter — while the ten submit-mutation methods
  live behind the five mutating panels' own `SCREEN_SURFACE_PINS`; the
  `assignSerialLogCache` serial-log fetch is pinned as the ONE mount-once `[]`-deps fetch
  in AssignAssetPanel — deliberately not sse-wired; bootstrap excludes serialLogs, so
  remount refreshes it). Each test pins the effect deps carrying the refresh key and EVERY App.tsx render
  site passing it (2 PO, 2 PI, 1 SerialLogRegister, 11 StockOperations, 4 ReturnsRegister,
  2 SalesInvoices) — a newly added unwired mount fails.
- **Feature-screen coverage (2026-10-03 audit, all 132 screens — the §G StockOperations
  split added 12 tab panels plus the extracted tab-bar chrome, the BS-calendar
  integrity work added the Calendar Health panel, the permission-sets editor
  added its own panel, the daily cash close added its own screen, and the accounting
  workspace split into seven statement registers, the Posting Rules & Account Control screen,
  the standalone Login Locks screen promoted off the Users dialog, and the General Ledger Master
  form merged into Chart of Accounts)** — a `SCREEN_SURFACE_PINS`
  table pins the 121 screens not covered above (the other 11 are pinned by the dedicated
  tests); an unpinned new screen fails coverage, and each pinned screen must match its
  exact surface. Surfaces use `serverCallsIn` = `api.*` methods **plus named
  `services/api` imports** — a bare `api.*` scan would miss a named helper, so every pin uses
  the combined helper.
- **Tripwires** — raw `fetch(`/axios/EventSource are banned in every screen; a hardcoded
  BS date literal is refused in BOTH trees by `tests/bs_date.guard.test.ts` (the server's
  `BS_DATE_FALLBACK = '2083-04-16 BS'` and the client conversion's copy of it both dated
  real rows; `findHardcodedClientBsDates` scans `client/src` `.ts`/`.tsx` with an empty
  allowlist, and the two scanners share one pattern so they cannot drift); a `pageSize:`
  request key is allowed ONLY in the six wired registers (a seventh server-paged fetch = a
  register missing its sseRefreshKey); the 11 mount/selection self-fetch screens (ledgers,
  BS calendars, Category/Uom/Locations, doc numbering, FinanceDashboard) are pinned as
  whole-list and
  unwired **by design** — and since the keep-mounted tab container
  (components/common/KeepMounted.tsx, 2026-10-05) they no longer remount on
  a tab switch: each fetches on FIRST activation and stays mounted; all 11
  opt in to a refetch on every tab re-activation via
  `useActivationKey(tabKey)` in their fetch effect's deps (screen → tab key
  pinned by the MOUNT_REFETCH_ACTIVATION_TABS guard), and they may not grow
  partial register wiring without a full `DOMAIN_REGISTER_KEYS` decision.
  Since A1 (2026-10-23) the container also memoises each tab's element
  (`client/src/utils/screenElementMemo.ts`): a root render that leaves a
  screen's inputs untouched hands React the same element object, so that
  screen is skipped instead of re-rendered. Function props are proxied to
  their newest closure, so memoisation can never serve stale handlers.
- **Audit footnote (closed)** — SalesInvoices.tsx and ReturnsRegister.tsx now fetch their own
  server-paged rows (`getSalesInvoices` / `getPurchaseReturns` + `getSalesReturns`) and are
  pinned as SSE-wired registers: exact surface, effect deps carrying the refresh key, and
  every App.tsx render site passing its counter.

Changing a pinned file therefore always means editing the pin in the same
commit — that friction is the point: it forces the SSE-wiring decision to be
made explicitly.

A sibling gate (scripts/docsTestCounts.ts, run after the suite by
scripts/run_tests.mjs) keeps the *documented* test counts honest: every
current-state count claim in README, this file and SESSION_NOTES.md must
equal the real suite size of the same run, or `npm test` fails naming the
stale `file:line`. Historical per-arc records ("449/449 tests pass",
"522 node:test tests") are deliberately exempt — they describe a past run.
Screen tallies quoted in these docs (total / table / pinned-elsewhere) get
the same treatment: a live check in the coverage suite compares every
quoted screen count against the real features walk and the two coverage
tables.

---

## 16. Quick Reference for New Developers

### Getting Started

```bash
# 1. Install dependencies
npm install

# 2. Copy environment file
cp .env.example .env

# 3. Setup database (installs schema + master data + demo dataset)
#    Disposable local database: explicitly bypass the fresh-backup proof.
npm run setup:pg -- --force --skip-backup-check

# 4. Start development
npm run dev
# → Opens at http://localhost:3000
```

### First Launch

1. Navigate to `http://localhost:3000`
2. The **LoginModal** detects no users exist → shows Super Admin setup form
3. Create your first Super Admin account (a real account, `is_demo = FALSE`)
4. Demo data (if seeded) can be cleared anytime from Settings

### Demo Accounts

All demo users share password: `Demo@123`

| Email | Role | Branch |
|---|---|---|
| `superadmin@example.com` | SUPER_ADMIN | WH001 (Head Office) |
| `branch1@example.com` | BRANCH_MANAGER | WH001 |
| `branch2@example.com` | BRANCH_MANAGER | BRH01 |
| `inventory1@example.com` | INVENTORY_MANAGER | WH001 |
| `accountant1@example.com` | ACCOUNTANT | WH001 |
| `frontdesk1@example.com` | FRONT_DESK | BRH01 |

### Key Files to Read First

| Order | File | Why |
|---|---|---|
| 1 | `src/types/index.ts` | All data structures — the vocabulary of the system |
| 2 | `scripts/schema.sql` | Full database schema (48 tables) — the data model |
| 3 | `server/src/app.ts` (top section) | Composition root: middleware chain, helmet config, body limit |
| 3b | `server/src/state/runtimeState.ts` | Shared runtime state (ESM live bindings), CACHE_LOADS, cache refresh |
| 3c | `server/src/boot/dbBoot.ts` | Schema sync, seeding, permission-matrix load |
| 4 | `server/src/models/bootstrap.repo.ts` + `server/src/routes/bootstrap.routes.ts` | The core data-loading mechanism |
| 5 | `src/services/api.ts` | Frontend API client — every backend interaction |
| 6 | `src/utils/permissions.ts` + `permissionMatrixData.ts` | How RBAC is resolved |

### Common Development Tasks

| Task | Files to Modify |
|---|---|
| Add new API endpoint | `server/src/routes/<domain>.routes.ts` → `server/src/controllers/<domain>.controller.ts` (HTTP only) + SQL in `server/src/models/<domain>.repo.ts` + `client/src/services/api/<domain>.ts` |
| Add or change a SQL query | `server/src/models/<domain>.repo.ts` — controllers must not contain SQL text (CI guard: `npm run check:no-inline-sql`) |
| Add a new column to a table | `scripts/schema.sql` CREATE TABLE block + `server/src/boot/dbBoot.ts` runtime DDL — BOTH places; `tests/schema.drift.guard.test.ts` fails if they diverge from the live database |
| Add new UI page | `client/src/features/<module>/<Page>.tsx` + register in `App.tsx` + add to `Sidebar.tsx`. Rarely-used, heavy pages: prefer `React.lazy` (see §13.2) |
| Add new database table | `scripts/schema.sql` (CREATE TABLE) + `server/src/models/` + route/service wiring + `scripts/setup_db.js` if seeded |
| Add new permission operation | `client/src/utils/permissionMatrixData.ts` (operation + defaults) + `server/src/boot/dbBoot.ts` (matrix seed) + `server/src/boot/permissionSeed.ts` (legacy-grant inheritance when splitting an existing operation) + `requirePermission` on routes |
| Add new document type | `server/src/config/seedData.ts` (INITIAL_DOCUMENT_NUMBER_CONFIGS) + `scripts/setup_db.js` + `client/src/utils/documentNumbering.ts` |
| Change serial behavior | `server/src/services/serialEdit.handler.ts` (handleUpdateSerials, lookup/dual) + `client/src/features/inventory/SerialLogRegister.tsx` |

---

---

## 17. Serial input & transfer integrity (2026-10-19)

Implemented the approved [serial-input-improvements-plan.md](docs/serial-input-improvements-plan.md)
(slices A–F). What changed and where:

| Area | Change | Key files |
|---|---|---|
| MAC formatting | ONE shared `normalizeMacAddress` / `macKey` module; applied at purchase entry, register write, gate comparison, sales verification and lookup | `shared/macAddress.ts`, `server/src/services/serialRegister.service.ts`, `server/src/services/serialGate.service.ts`, `server/src/models/inventory.repo.ts` |
| Purchase bill | Device + MAC required, **PON optional** (stored `null` when blank); per-unit slots now seed a MAC; blur/Enter canonicalises | `client/src/features/procurement/PurchaseInvoiceForm.tsx` |
| One-field serial entry | New `DeviceSerialInput` (inline register status, read-only PON/MAC) + `findRegisterRow` / `classifyRegisterRow`; adopted on 10 screens; **all invented-identity generators removed** | `client/src/components/common/DeviceSerialInput.tsx`, sales/procurement/inventory forms |
| Server hydration | `hydrateSerialEntries` fills blank PON/MAC from the locked register row; blanket PON requirement dropped from sales and stock ops | `server/src/services/serialGate.service.ts`, `server/src/controllers/sales.controller.ts` |
| Transfer register integrity | Dispatch/receive/cancel/undo-receipt flip `serial_log` (`IN_STOCK ⇄ IN_TRANSIT`) inside their transactions, mirrored in demo mode; received serials recorded per item so short receipts leave units in transit | `server/src/controllers/shipments.controller.ts`, `server/src/models/shipments.repo.ts` |
| Availability | Per-product aggregate checks (client validator, shipment create, `post_assets`, locked stock-op re-check) returning `400` with available/requested; serialized assign lines pinned to quantity 1; CDR assignment gated on an IN_STOCK register row | `server/src/utils/operationError.ts`, `server/src/controllers/{inventory,shipments}.controller.ts`, `client/src/features/inventory/StockOperations.tsx`, `AssignAssetPanel.tsx` |

**Follow-up (2026-10-20): the exchange gap is closed.** `post_exchange` gates the
replacement against the register — `IN_STOCK` at the fulfilling branch, checked
once before any mirror write and again with `FOR UPDATE` inside the transaction
— hydrates a blank PON/MAC from that row (`SERIAL_LOG_IDENTITY_BY_SERIAL_SQL`),
and rolls the mirror writes back when PG refuses. `tests/mirrorStep3.test.ts`
seeds a real `serial_log` row and proves both directions: an IN_STOCK replacement
succeeds and takes the register's MAC, a `CUSTOMER_ASSIGNED` one is refused `400`
with no customer-device row written.

A second file, `tests/exchange.concurrency.test.ts`, proves the gate under
contention: two simultaneous HTTP exchanges for one replacement serial yield
exactly one `201` and one refusal (the register gate's `400`, or the duplicate
check's `409` when the loser arrives after the winner commits), one
customer-device row for that serial, and only the winner's old record closed. A
holder transaction that commits mid-request is refused with no customer record
written. The mirror rollback removes only this request's replacement row, so a
concurrent winner's mirror write is never wiped by a loser.

**Follow-up (2026-10-21): the other half of the race, and refusals that read.**
`tests/assignmentExchange.concurrency.test.ts` fires `POST /api/customer-devices`
and `POST /api/customer-devices/exchange` at the same IN_STOCK unit: exactly one
`201`, one refusal (`400` from the gate or `409` from the duplicate check), one
customer record naming the serial, the register left `CUSTOMER_ASSIGNED`, stock
down exactly one when the assignment won and untouched when the exchange won, and
the loser's rental left `RENTAL`. Both dialogs phrase a refused replacement
through `client/src/utils/serialRefusal.ts` (serial, real status, holding branch,
product) and show it once — `exchangeCustomerDevice` accepts
`{ silentErrorToast: true }`, which `fetchJson` honours by skipping the global
toast (pinned behaviourally by `tests/apiToastSilencing.test.ts`: the silent
error still carries `error.toast`, it just is not broadcast). A serial the
mount-once cache cannot answer is resolved on the server via
`GET /api/customer-devices/exchange/lookup`; the existing edit lookup could not
be reused because it sits behind `edit-device-serials`, which FIELD_TECHNICIAN and
BRANCH_MANAGER lack (probed: `403`). That route carries the exchange role list,
requires the exchange `branchId` for branch-bound roles, and masks the holder's
name for units outside the operator's branches. `DeviceSerialInput` resolves on a
400 ms typing pause, so status and PON/MAC appear before the field loses focus.

**Follow-up (2026-10-21): refusals now leave a trail.** A refusal that exists only
on one operator's screen hides the pattern — one serial claimed from three
branches in an afternoon. Every refused replacement is an audit event
(`DEVICE_EXCHANGE_REFUSED`, module `CPE_MANAGEMENT`) carrying the serial, the
register's own status and branch, the actor and the reason. The dialogs pre-flight
most refusals, so they report the attempt to
`POST /api/customer-devices/exchange/refusal` (exchange roles only; AUDITOR gets
`403` and writes nothing), while `post_exchange` audits its own `400`/`409`/`422`
refusals — including the early duplicate branch, which returns instead of
throwing. The server re-resolves the unit, so a report cannot invent a status; the
insert is awaited so the row exists when the refusal returns. Covered by
`tests/exchangeRefusalAudit.test.ts` (5, real PostgreSQL).

**Follow-up (2026-10-21): the trail is searchable by serial.** A refusal trail
nobody can query only hides the pattern better. `GET /api/audit-trail?serial=…`
(`getAuditTrail`, query in `misc.repo.ts`) reads one unit's whole history —
serial matched inside `details ILIKE` with LIKE-escaped input, newest first, cap
500 — because the Audit Trail screen otherwise renders only the newest 200
bootstrap rows. It is gated by `requirePermission('admin-audit')` and scopes
branch users server-side (`branch_id = ANY($1)`; a foreign `branchId` is `403`).
The screen's audit subtab gained a debounced serial box, a newest/oldest toggle,
an amber `REFUSED` row marker and a refused-attempt count; clearing the box falls
back to the live bootstrap list, and CSV export follows the filtered rows.
`tests/misc.repo.test.ts` pins the SQL, `tests/exchangeRefusalAudit.test.ts` (8)
proves the read including the branch and permission refusals, and
`tests/registerRefreshDomains.test.ts` pins `getAuditTrail` as the screen's only
server call.

**Follow-up (2026-10-21): production refuses an ephemeral auth secret (backlog D1/D2).**
The signing secret had no enforcement: unset `AUTH_TOKEN_SECRET` meant a random
per-process key and only a stdout warning, so every pm2 restart (1 GB threshold)
logged everyone out. `server/src/boot/authSecret.ts` now requires a non-blank,
non-template, 32+ character secret in production; `server/index.ts` runs it before
`startServer()` and exits 1 through `failBoot` with the generation command, before
any database connection or listen. Development/test keep the fallback. Docs
(`.env.example`, README, the auth section above) now mark the variable REQUIRED.
`tests/authSecretGuard.test.ts` proves the rules and a real production boot;
`tests/bootFailureExit.test.ts` supplies a valid secret so it still exercises the
database failure it is about, and `scripts/verify_fresh_install.mjs` does the same
for its production boot probe. The Dockerfile and README Docker block warn that
the container exits on start without a real secret.

**Follow-up (2026-10-22): per-slice bootstrap status (backlog C1).**
A deferred ledger fetch and every SSE-targeted slice refresh used to end in
`.catch(() => null)`, and GET failures are not toasted, so a failed refresh looked
identical to loading and to a genuinely empty ledger. `client/src/services/bootstrapSlices.ts`
now tracks per key `idle / loading / ready / error`, the `dataVersion` whose rows are still
on screen, the error, and a per-error dismissal. Both hydration paths share App's
`fetchBootstrapSlice`, so they cannot drift; the full bootstrap marks ready only the keys
its payload carried (the three deferred ledgers are not in it) and the cache pre-hydration
marks nothing. `BootstrapSliceNotice` renders all undismissed failures as ONE amber,
dismissible banner with one Retry (current branch/FY, spins while in flight) — never a
toast per slice. C3 (broader coverage) remains open under C in
`docs/architecture-backlog.md`.

**Follow-up (2026-10-22): stale slice responses are discarded (backlog C2).**
`SliceRequestGate` stamps every slice request with `key + branchId|fiscalYearId + seq`.
Before a payload paints, `decide` returns `apply`, `superseded` (a newer request for the
key owns its status), `stale-scope` (the user left that branch/FY mid-flight) or
`older-version` (same view, but older than the version last applied for that key). The
full bootstrap now records its version for every key it carried, so a targeted request
that started before it cannot overwrite newer rows. Discarded responses settle the
`loading` flag instead of spinning or raising the notice; a failure from a view the user
left never becomes an error in the current view. Tests: `tests/bootstrapSlices.test.ts`
(19 total, 9 for the gate + wiring). Live check: a delayed ALL-branch `stock` response
arriving after switching to BRH01 left BRH01's 15 rows (not ALL's 16) on screen, with no
notice.

**Follow-up (2026-10-22): hydration tests across the reducer and the gate (backlog C3).**
`tests/hydrationFlow.test.ts` (8 scenarios) drives the C1 status reducer and the C2
`SliceRequestGate` together in App's order, resolving stamped requests out of order: a
bootstrap followed by a slower older slice payload; branch switches where the old response
arrives both before and after the new view's request; supersession by a second burst;
failure → one notice → dismissal → same failure quiet → success clears; a failure from an
abandoned view never raising a notice; per-key version monotonicity (equal applies); a
deferred ledger error surviving a full bootstrap that does not carry it; and settlement of
discarded requests in every prior state. The harness mirrors `fetchBootstrapSlice`; App's
ordering stays pinned by the wiring assertions in `tests/bootstrapSlices.test.ts`.

Verification: `npx tsc --noEmit` clean; full suite **971 tests, 969 pass, 0 fail, 2 skipped**
(the two pre-existing Windows-only real-signal checks); `npm run build` green; docs-count
gate green.
Residual: Slice 5 — demoting the boot serial backfill to a maintenance action —
remains open.

**Follow-up (2026-10-23): memoised kept-mounted screens (backlog A1).**
Keep-mounted tabs survived a switch, but App rebuilt every tab element on every root render,
so any state change — a keystroke in the global search box — re-rendered every screen the
user had opened, hidden ones included. `client/src/utils/screenElementMemo.ts` now caches one
element per tab slot inside `KeepMounted` and returns the *identical* element object while the
screen's type and shallow-equal props are unchanged; React then bails out of that subtree. A
changed data prop is a new value, so it always produces a new element (and a re-render).
Inline handlers — new function identities every render — are the reason a naive `React.memo`
would buy nothing here; each function prop is replaced by a stable proxy that forwards to the
newest closure, so the cache works and a click still runs against current state. Suspense
(lazy) tabs are handled by memoising the child screen and rebuilding only the wrapper. No
App.tsx change was needed: all 67 tabs already render through `KeepMounted`.
Measured with a real jsdom + `react-dom` render (`tests/harness/`), same probe tree through
the pre-A1 container and the new one: 10 keystrokes after visiting four tabs = **40 screen
renders before, 10 after**; tab-switch counts are identical in both modes and
`useActivationKey` still ticks on re-activation.

Verification: `npx tsc --noEmit` clean; full suite **1000 tests, 998 pass, 0 fail, 2 skipped**;
`npm run build` green; docs-count gate green. Tests: `tests/screenElementMemo.test.ts` (14),
`tests/keepMountedRenderCount.test.ts` (9). New devDependencies: `jsdom`, `@types/jsdom`
(first piece of the A6 harness).

**Follow-up (2026-10-23): the shell owns its own UI state (backlog A2).**
The sidebar, barcode scanner, global search, notification panel, profile modal and
dismissed-notification ids were root state, so toggling any of them re-rendered App and rebuilt
every tab element. They now live in `client/src/components/layout/AppShell.tsx`, which App
renders with its data props, the bootstrap banners and the workspace `<main>` as *elements*:
a shell state change re-renders the shell only, and React hands the unchanged workspace element
to the tab tree (where A1 skips the screens). The badge counts moved with the dismissed ids they
read; Help Documentation now asks the shell to open the scanner through
`contexts/ShellOverlayContext.tsx` (memoised value, no-op default) instead of receiving a setter,
and the keyboard shortcuts moved with the overlays they open, guards included.
Measured with the same jsdom harness around the REAL shell: sidebar toggle, search overlay,
notification panel, Alt+B, Alt+H and Ctrl+K leave the workspace at **1 render** (the mount)
while the DOM reacts; a data change still produces a render and the new rows.
Escape now closes the overlay that was opened LAST — search, notification drawer, profile
modal or barcode scanner — while leaving an older overlay underneath for the next press. The
help cheat sheet already promised "Esc — Close Active Modal or Dropdown" and none of the four
implemented it; the handler sits before the typing guard so it works from inside the search
input. The header's account menu is a dropdown rather than a shell overlay, so it closes itself:
`Header` binds an Escape listener only while the menu is open, and skips when a shell overlay is
open above it (`isShellOverlayOpen`), so one press still closes only the topmost surface.
Closing an overlay now also hands focus back to the control that opened it: the origin is
recorded when the overlay opens (before its own autofocus) and restored on every open→closed
transition, falling back to the header's `data-shell-trigger` button when the origin unmounted
(the profile modal is opened from a menu item that disappears). The desktop header search field
no longer opens search on focus — restoring focus there would have reopened what Escape just
closed, and tabbing through the header no longer hijacks the screen.

**Follow-up (2026-10-24): CI's schema-only database is provisioned by the suites, not the workflow.**
`npm test` had been red since `e42ccfc` (2026-10-15) because three live-DB suites read rows a
developer's `npm run setup:pg` leaves behind — `bs_calendar_years`, and a serial-tracked
product — while CI's database is built from `scripts/schema.sql`, which seeds nothing.
`tests/exchangeRefusalAudit.test.ts` and `tests/assignmentExchange.concurrency.test.ts` now
insert their own product row and register it in the in-memory catalogue (`setProducts`),
removing both in `after()`; `tests/bsCalendarMirrorInvariant.test.ts` builds a throwaway
`inventory_bs_mirror_test` database from `schema.sql` and seeds the bundled calendar through the
server's own `buildBsDayRecordsForYear()`, so it never reads or writes an install's database.
Run against a locally created schema-only database (CI's state), those three files pass 14/14.
Suite size is unchanged at 1000.
The *other* CI failure — `bootstrapFiscalYearHonesty` (or `fiscalYearFirstCreation`) failing at
file level with no test name — turned out to be a teardown race, not a data dependency: after
closing their pools, those suites ran `pg_terminate_backend` on the throwaway database before
dropping it, and an idle client killed by that command emitted an unhandled `error` that node
reported as an uncaughtException. Both suites (and `bsCalendarMirrorInvariant`) now attach
`error` listeners to their pools and to the app's `realPoolInstance`, and terminate backends only
when a plain `DROP DATABASE` fails. Stress run: 10 consecutive rounds of the three DB-creating
suites, 0 failures.
Once `npm test` reached the end of the gate list, `npm audit --omit=dev` failed on advisories
published since the gate last ran: `body-parser` <1.20.9 / <2.4.0 and `vite` <=6.4.3. `npm audit
fix` cleared them within the existing ranges (`body-parser` 2.4.0, express's nested 1.20.9,
`vite` 6.4.5); only `package-lock.json` changed.

---

*End of Handoff Document*

**Follow-up (2026-10-25): the serial register reconciles on demand, not on boot (SER-2).**
`dbBoot` called `backfillSerialLog()` on every start, so a restart silently created missing
register rows and rewrote transient statuses — unregistered legacy units stayed invisible until
someone happened to restart. The pass now lives in
`server/src/services/serialBackfill.service.ts` and runs only from
`POST /api/admin/recalculate/serial-register` (SUPER_ADMIN-only, next to the other
recalculation actions in Settings → Data Recalculation & Maintenance). It returns
`{ converged, inserted, upgraded, skipped }`, writes a `BACKFILL_SERIAL_REGISTER` audit event, and
is idempotent: a converged register reports 0 inserted and never downgrades `DAMAGED`,
`CUSTOMER_ASSIGNED` or `RETURNED`. Boot logs only a pointer to the action. A legacy database
needs one run after upgrading.
Hardened 2026-10-25: the pass now mirrors the live lifecycle instead of mapping every operation to
`IN_STOCK` (`STOCK_OUT` → `SOLD`, `CONSUMABLE_ISSUE` → `IN_CUSTODY` when the issue names a person, else `CONSUMED` for a legacy quantity-only issue, received `PULLOUT` → `IN_STOCK`
at its destination, `CANCELLED` skipped, `MANUAL_ADJUSTMENT` moves no serial). A product/branch
that was deleted after a document was written no longer aborts the run — the link is resolved at
write time and a reference that still loses the race is counted as `skipped`; updates are a
compare-and-set on the status read, so a receive/sale/deploy that happened mid-pass is never
overwritten.
Verification: `npx tsc --noEmit` clean; `tests/serialRegisterBackfill.test.ts` pins the boot
retirement (source guard), convergence over real PostgreSQL (including the lifecycle mapping and an
orphan product id), idempotency, terminal preservation, and 401/403/200 gating; full suite green in
CI.

## Serial-level custody — shelf → technician → customer (2026-11-26)

The custody ledger made quantities follow the person; a device's identity now
follows too. Issuing a serial-tracked CPE (the Issue Consumables document, or
`POST /api/employee-stock/issue` with `deviceSerials`) moves its `serial_log` row
`IN_STOCK → IN_CUSTODY` and sets `holder_employee_id`, so the Serial Log Register
shows the unit as **With Technician** instead of pretending it is still on the
shelf or already consumed. A work-order completion whose `serialUsed` (or
`consumedSerials`) the technician really holds moves it `IN_CUSTODY →
CUSTOMER_ASSIGNED`, stamped with that work order's customer and
`source_type='WORK_ORDER'` — installation is the one moment a customer is known,
and that is when the customer's serial log shows the device. A return puts it back
`IN_STOCK` (sellable and deployable again), a consume without a customer leaves it
`CONSUMED`, a loss marks it `LOST`, and a custody transfer changes only the
holder. The holder is the guard (two technicians can hold the same product), and
every write is guarded on the state it expects, so a stale caller gets a `409`
naming the serial's real state. The phone stays lenient: a serial it only recorded
as the order's ONT tag is left untouched rather than failing a job the cable
quantity covers. `employee_stock_movement_serials` links each movement to the
units it moved. Migration `0060_serial_custody.sql` (mirrored in
`scripts/schema.sql`) adds the holder FK, the two statuses and the link table;
see `docs/serial-register-audit.md` §6f. Tests: two new cases in
`tests/stockOperationCustody.api.test.ts` (issue → install → customer, and the
panel issue/refused-consume/return round trip), plus the updated custody
assertions in `tests/serialGateHttp.test.ts` and
`tests/serialOperationLifecycle.test.ts`.
## Held serials on the custody screens — live verification (2026-12-11)

A custody row now names the device, not only the count: `GET /api/employee-stock`
joins `serial_log` (`IN_CUSTODY`, this holder, this branch) and returns
`device_serials` per holding, and both custody screens print them under the
product. A quantity-only product sends an empty list and gains no line.
`tests/serialGateHttp.test.ts` pins the issued serial on the holding row, and
`tests/custodyHeldSerial.render.test.ts` mounts both panels with a serialised and
a quantity-only holding and asserts the serial text in the first and its absence
in the second.

**Live run.** The server started the documented way — the same `tsx watch
server/index.ts` entry point as `npm run dev` in §13, with only the database and
port overridden:

```bash
DATABASE_URL='postgres://inventory_user:securepassword@127.0.0.1:5432/inventory_db_live_check' \
PORT=3011 NODE_ENV=development AUTH_TOKEN_SECRET=… npm run dev
```

It logged `Inventory Management System server running on http://localhost:3011`;
`GET /api/health` and `GET /` answered `200`. The database held one serialised
holding (`GPON ONU`, serial `LIVE-ONU-0001`, holder `live-emp`) and one
quantity-only holding (`Patch cord`, 5 units).

**Routes exercised over real HTTP, all `200`:** `POST /api/auth/login`,
`GET /api/employee-stock?employeeId=live-emp`, `GET /api/employee-stock`,
`GET /api/employee-stock/employees`, `GET /api/employee-stock/tieout`,
`GET /api/employee-stock/departments`, `GET /api/hr/self-service/profile`,
`GET /people/stock` and `GET /inventory/custody`. The holdings responses carried
`device_serials: ["LIVE-ONU-0001"]` on the serialised row and `[]` on the
quantity-only row, in both the per-employee read and the branch register read,
each row naming its holder. The two screen documents are the SPA shell; the rows
below came from the browser, not from that HTML.

**Screens read from headless Chrome over the DevTools Protocol**, with the real
session and the real responses: "My stock" showed `GPON ONU / LIVEONU /
LIVE-ONU-0001` followed by `Patch cord / LIVEPC` with no third line, 4 cells per
row; "Who holds what" showed `Live Custody Technician LIVE-1 / GPON ONU LIVEONU /
LIVE-ONU-0001` and the quantity-only row with no serial line, 6 cells per row,
the holder in column 0 and Transfer in the last. The serialised product cell
holds exactly one element more than the quantity-only cell, which is the serial
line. Screenshots were captured for the review and are not committed. Raw
HTTP/HTML inspection covered the routes and statuses above; every claim about the
rendered rows comes from the headless-Chrome pass.

**Environment caveat.** `inventory_db_test` cannot boot the app: its
`schema_migrations` stops at `0027_loan_tds_exemptions` while the code is at
`0086_sales_return_tsc`, so boot re-applies the old migrations and fails with
`gl_accounts_posting_role_check … violated by some row` (a legacy `TSC_PAYABLE`
gl_accounts row that the replayed list does not admit). The run therefore used
`inventory_db_live_check`, a `pg_dump` copy of the fully migrated `inventory_db`,
seeded with the two holdings above. The copy and the `live-` fixture rows were
removed afterwards; the test database was left as it was found.
## A cancelled test fails the runner (2026-12-12)

`node:test` reports a test it never ran under `ℹ cancelled N`, keeps its `ℹ fail`
count at 0 and still exits 0. `scripts/run_tests.mjs` read only the child's exit
status and its fail count, so a suite whose `before` hook could not set up was
logged as a green run. That is not hypothetical: a half-migrated
`inventory_db_test`, left behind by an aborted boot, cancelled 454 tests (86 in
the exclusive phase, 368 in the parallel one) and `npm test` exited 0, with the
docs-count gate certifying the short run.

The runner now counts `ℹ cancelled` per phase, keeps it in the totals beside
`pass`, `fail` and `skipped`, and fails the run when any phase cancelled a test,
printing `N test(s) were cancelled — a test that never ran is not a pass;
failing the run.` A shard writes `cancelled` into the summary named by
`TEST_SUMMARY_PATH`, prints it in its log line and exits 1 when it is non-zero;
the `docs-count-gate` job refuses a shard whose summary reports cancellations
instead of certifying a short total. The invariant is one line: a green run has
`cancelled 0`.

Shard mode was proved the same day, and it exposed one gap. A clean six-shard run
(`TEST_SHARD=n/6`, one summary file per shard) exited 0 in every shard with
`cancelled 0` — 534 + 560 + 623 + 544 + 595 + 497 = 3353 tests — and the
aggregation taken verbatim from the `docs-count-gate` job summed them to 3353 for
the docs gate. With a throwing `before` hook added to shard 1, that shard reported
`2 cancelled` and exited 1, but wrote no summary file: the runner exited from its
failure branch before it reached the shard summary, so the gate job would have
reported a missing artifact instead of the cancelling shard. The summary is now
written before the failure decision; the same induced run left
`{"shard":"1/6",...,"cancelled":2}` for the gate, which refused it with
`shard 1/6 cancelled 2 test(s)`.

Both directions, through the same command (`node scripts/run_tests.mjs`):

- **Induced cancellation.** A temporary test file whose `before` hook throws, so
  its two children never run: node:test reported `fail 0`, `cancelled 2`, and the
  runner exited 1 with the message above. The file was deleted after the proof
  and is not in the tree.
- **Clean run.** 158 + 3195 = 3353 tests, all pass, 0 fail, 0 cancelled, exit 0,
  and the docs-count gate green against the same total the run executed.

In the real workflow (run 535, `workflow_dispatch` on this branch) all six
parallel shard jobs exited 0 and uploaded their summaries, and then
`docs-count-gate` failed before it summed anything: the step's `node -e '...'`
string was closed early by the apostrophe in `'- a test that never ran is not a
pass'`, so node received a truncated script and reported `Expected ',', got
'<eof>'`. The local proof had run that snippet from a file, which never exercises
shell quoting. The message is a backtick literal now, so the step has no single
quotes inside its single-quoted argument, and the refusal path prints
`shard 1/6 cancelled 2 test(s)` and exits 1.
## The docs-count gate lives in a script, not a shell string (2026-12-12)

The `docs-count-gate` job summed the six shard summaries inside an inline
`node -e '...'` string in `.github/workflows/ci.yml`. Run 535 failed because the
apostrophe in one of its messages closed that string early; the backtick fix in
`2479f11` removed that apostrophe but left the shape that caused it — a
multi-line program inside a single shell argument, where the next apostrophe
breaks the gate again, and the total travelled through `$(...)` into a second
command.

`scripts/docsCountGate.ts` now owns that work: it reads the summaries directory,
refuses a count other than six, refuses a failed or cancelled shard, prints the
aggregate line, and applies `checkDocsCounts` in the same process. No part of the
gate passes through shell quoting any more, and the step is one line:

    node scripts/docsCountGate.ts test-summaries

Proved locally with four summary sets: the six shard counts summed to 3353 and
the docs gate passed; a shard reporting `fail: 1`, a shard reporting
`cancelled: 2`, and a directory holding five summaries each exited 1 with the
same messages the inline version printed.
## Guard tests for the gate script (2026-12-12)

Moving the aggregation out of `ci.yml` gave that logic a home but no test:
four probe directories had proved it by hand, and nothing held it. The outcomes
that matter are now pinned in `tests/docsCounts.guard.test.ts`, beside the
claim-detection cases it already had:

- six clean summaries pass and sum to 3353 with `cancelled 0` — the real shard
  counts from the green run;
- five summaries are refused with `expected 6 shard summaries, found 5`, so a
  missing artifact cannot pass as a smaller suite;
- a shard reporting `fail: 1` is refused with `shard 4 reported 1 failure(s)`;
- a shard reporting `cancelled: 2` is refused with
  `shard 2 cancelled 2 test(s) - a test that never ran is not a pass`.

The suite went from 3364 to 3368 tests, and the docs counts moved with it
(`npm run docs:sync-tests -- 3368`).
