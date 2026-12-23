# Enterprise ERP & Multi-Branch Inventory Management System

[![CI](https://github.com/yogneoz/ISP-Inventory-Management-System/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yogneoz/ISP-Inventory-Management-System/actions/workflows/ci.yml)

A full-featured enterprise inventory tracking, physical stock audit, and multi-branch resource planning solution built for **React 19, TypeScript, Tailwind CSS** with **Node.js/Express** and **PostgreSQL**. Purpose-built for **ISP / fiber-network operations in Nepal**.

---

## 🌟 Key Features

- **Clean Production Readiness**: Zero hardcoded mock operational data at runtime. Demo data is seeded only by the setup scripts (`is_demo = TRUE`), keeping real rows untouched.
- **Multi-Branch & Multi-Warehouse Operations**: Manage central headquarters alongside satellite branches with independent stock tracking, reorder levels, and inter-branch shipments.
- **Serial Log Register**: One row per physical device serial (Device Serial / PON Serial / MAC Address) with full lifecycle history, converged from purchases, shipments, stock operations and customer assignments. Includes:
  - **Live registration at purchase** — posting a purchase invoice writes the register row for every received unit inside the same transaction, so a unit bought this session is `IN_STOCK` and sellable immediately (no restart). Blank serials, duplicates, and a missing PON/MAC for `SERIAL_MAC_PON` products are refused before anything posts, and the purchase form no longer invents serials or PON values.
  - **Register-wide uniqueness** — case-insensitive unique indexes on device serial, PON serial and MAC address (non-empty values only), matching `customer_device_records`, so a duplicate identity can never enter the register even from two concurrent bills.
  - **One server-enforced gate** — every endpoint that draws a unit out of branch stock (sales, fixed-asset deploy-from-stock, damage, pullout, consumable issue, product stock-out) resolves its serials through the same rule against `serial_log`, under the operation's own row lock. An unknown serial, a unit already sold/assigned/damaged, or one held at another branch is refused with the register's own reason — never silently skipped, and never decided by a stale in-memory mirror.
  - **Authoritative duplicate prevention** — a serial that exists on another device (checked case-insensitively across `serial_log`, `customer_device_records` and `fixed_assets`) can never be saved.
  - **Dual-panel conflict resolution** — typing a conflicting serial expands the edit modal side-by-side so both devices can be corrected in one pass (full A↔B swaps supported, applied atomically park-then-apply on the server).
  - **Cross-table cascade** — a correction propagates to every table holding the serial (customer devices, purchase invoices, shipments, stock operations).
- **Physical Stock Count & Reconciliation Audit**:
  - Perform stock counting across branches with variance calculation (shortage/excess).
  - Financial impact calculation, discrepancy reasoning, and automated stock adjustment posting.
  - CSV export for physical audit records.
- **Fiscal Year Closing & Lock Wizard**:
  - 5-step guided wizard for year-end inventory valuation, fixed asset depreciation posting, trial balance roll-forward, and IRD period locking.
  - Super Admin re-authentication and downloadable official IRD Audit Closing Certificate.
- **Role-Based Access Control (RBAC)**: 12 roles × 72 operations permission matrix, editable in-app and persisted server-side in the `permission_matrix` table (with client-side caching). Finance & Accounting is split into micro-controls — chart, subledgers, dimensions, bill terms, payroll posting, cash close, opening balances, depreciation and asset reads each have their own grant. `admin-api-keys` — the API creator control — is held by Super Admin and Sub Super Admin only, and governs the partner API keys described in Round 14 (Part C of the current plan).
- **Vendor Ledger & Payments**: Vendor payments sub-ledger with bank/cheque details, partial payments, payment reversal, and a full vendor ledger report with running balances.
- **Stock Movement Ledger & Transaction Logs**: Complete audit trail for stock receipts, dispatches, issues, transfers, damage pullouts, and manual adjustments.
- **Consumable & Fixed Asset Management**:
  - Consumable Stock Out & Issue logging with work order and technician tagging.
  - Consumables Issue Register: searchable ledger of consumable issues with branch/status filters, expandable line items, CSV export, and safeguarded reversal (mandatory reason, stock returned, audit-logged).
  - Fixed Asset Register with depreciation schedules (Straight Line, Declining Balance, Written Down Value) and automated Income Tax Act rates.
  - ERP-style asset dates: supplier invoice date, capitalization date, and placed-in-service date. Depreciation starts from the placed-in-service date and is persisted in PostgreSQL.
- **Two-Sided Warranty Coverage**: every purchased serial and fixed asset can carry the supplier's promise, and every issued/sold unit the promise we give the customer. Each coverage stores its exact expiry date (the authoritative value), the term snapshot that produced it and the start basis; a correction supersedes the old period with an audit entry instead of overwriting history. Product terms (0 = no warranty) prefill every capture, a per-unit switch can explicitly record "no warranty", and the **Suppliers Warranty** / **Sellers Warranty** registers page, filter and show state from the stored expiry. Each register exports its whole filtered population as CSV with **both calendars** — coverage start and expiry in AD and BS — plus the state, the signed days remaining and, for a returned unit, the retirement reason and CN/DN that retired it.
- **Serial, MAC, PON & Customer Device Tracking**:
  - Assign ONUs/routers to customers with PON serial number and MAC address.
  - Multi-tier approval workflows for device returns, disconnection refunds, and restock.
- **Purchase Orders, Invoices & Shipments**: Draft, approve, and receive purchase orders with suppliers, manage VAT purchase invoices, and track inter-branch shipments.
- **Nepali Fiscal Calendar Support**: Native support for BS calendar conversion (AD/BS), Bikram Sambat months, and Nepali fiscal year reporting (2078–2085 BS seeded). The month lengths live in **one** file — `shared/bsCalendarYears.json`, patro-verified month by month — which the client bundle, the server config, the database seeder and the UI seed presets all read, so a year cannot be corrected in one place and stay stale in another (`npm run audit:bs-dates` re-checks the database against it, and the BS Calendar Utility's **Calendar Health** panel runs the same engine in-app — it lists every stored BS date that disagrees with the patro, repairs only the rows whose correct value is derivable, and reports the rest instead of guessing). A year the patro does not publish yet is seeded as *provisional* (its Baisakh 1 derived from the previous year's end, flagged until confirmed), and a day the calendar does not contain is shown as `BS not seeded` rather than dated.
- **Finance Dashboard (Ledger-Backed) & Tax Registers**: profitability, cash and bank, working capital, cash movement, AR/AP aging and ledger-control health per branch or consolidated, with prior-year comparison, a branch-comparison table, KPI/control drill-through to the posted ledger lines behind each figure, and print/CSV export. Every figure is computed from posted journal lines; VAT purchase register and depreciation schedules remain separate.
- **General Ledger & Statutory Statements**: a chart of accounts with statement mapping, a group → sub-group → ledger hierarchy of any depth and posting defaults (maintained on Chart & Defaults under `gl-chart-manage`: add groups, sub-groups and accounts, correct labels, move an empty group or an unposted account, retire an account to clear its posting role, and delete only an account with no history and a group with no accounts or sub-groups), monthly periods with close/reopen, and a journal ledger that every sales and purchase invoice, customer receipt, supplier payment and stock-value document (adjustment, damage, pullout, consumable issue, exchange and audit count) posts to inside its own transaction. The trial balance nests accounts under their group and sub-group with a subtotal at each level, rolled up from those same posted lines; a group heading opens the POSTED lines behind that subtotal, split into the opening lines before the period and the period's own lines, with a six-column tie-out to the displayed group. Profit and loss, balance sheet and the direct cash-flow statement are computed from the **posted journal lines** (never from the operational registers) with an as-of date or period range, branch scope that rolls up to company level, the same statement-group → group → sub-group tree with a rolled-up subtotal at each level, and a group heading that opens the POSTED journal lines behind that subtotal (its direct accounts plus every sub-group, same branch and window) with a debit/credit total and an on-screen tie-out to the displayed figure; control-account-to-subledger agreement as of the same date,  and due to/from head office inside each branch's balance sheet. Fixed assets are part of the same ledger: capitalisation (direct, or the inventory cost a purchase bill already booked), monthly depreciation, and disposal (cost and accumulated depreciation cleared, proceeds and gain/loss recognised) all post through the chart's posting roles, and the balance sheet's non-current assets equal cost less accumulated depreciation. A per-branch cash/bank book reads the same lines for its opening, receipts, payments and closing, so its closing total ties to the balance sheet's cash and bank figure. Payroll posts through the same ledger: an employee master, a posted run that debits gross salary expense against salary payable, TDS, SSF, advances and loans (each control account carrying employee subledger rows), a payment that clears salary payable, and an employee ledger read that returns those same entries. The same helper brings balances forward: a branch's opening trial balance posts once into the earliest open period, and closing a fiscal year posts each branch's income and expense residue to retained earnings in the same transaction that marks the year closed, so the trial balance stays balanced and current earnings return to zero. The management view above is unchanged and remains the operational cross-check.
- **People & HR (employee master, attendance/leave, payroll and ESS)**: the Employee Directory, org masters and document vault under `hr-employee-view`/`hr-employee-manage`; attendance, shifts, holidays and leave under `hr-attendance-manage`; effective-dated salary structures, fiscal-year TDS/SSF rules and the generated payroll run with payslips, register, bank file and the read-only Finance payroll-postings register. **My Profile** at `/people/profile`, **My Payslips** at `/people/payslips`, **My Leave** at `/people/leave`, **My Attendance** at `/people/attendance` and **My Documents** at `/people/documents` are the read-only employee self-service surfaces, gated on `hr-self-service` (not `gl-view`). The HR management register moved to `/people/attendance-register` so the ESS screen owns `/people/attendance`. **HR Reports** at `/people/reports` is the read-only analytics screen: current active headcount by branch/department, current-year leave balances in days, payroll cost by branch/pay period (gross, allowances, deductions and net), overtime by employee/branch/department, and SSF/TDS filing per pay period, all from stored POSTED/PAID payroll run-line snapshots; drafts and approved runs are excluded. Attrition now counts employees whose stored `separation_date_ad` falls in the selected period, divided by period-start headcount, with a null rate and reason when joining dates leave that baseline incomplete; separation dates are grouped by the employee's current branch, and entry does not auto-deactivate the employee. Both report endpoints derive branch scope from the session and refuse selectors and branch widening. `GET /api/hr/self-service/profile` derives the employee from the signed-in account's `employees.user_id`, refuses employee/user selectors and `branchId=ALL` or another branch, re-applies branch scope, returns only the own-profile projection and has no write path. `GET /api/hr/self-service/payslips` returns only that employee's POSTED/PAID payslip snapshots (DRAFT and APPROVED runs are excluded), with the same selector and branch-scope refusals and no write path. `GET /api/hr/self-service/leave` returns only that employee's leave balances (used days derived from approved requests) and own request history, with the same refusals. The two leave writes are `POST /api/hr/self-service/leave`, which files a PENDING request for that same session employee — a body naming another employee is refused, and the register's own window/overlap validation and per-employee advisory lock apply — and `POST /api/hr/self-service/leave/:id/cancel`, which withdraws one of the caller's own PENDING/APPROVED requests while another employee's id reads as an absent 404. Both audit their write in the same transaction, and there is no self-service approval path: approval stays on the HR register. `GET /api/hr/self-service/attendance` returns only that employee's attendance for the rolling 90 days ending today (today plus the previous 89 days), with a derived summary and the same selector/branch refusals; it is read-only, with no clock-in/out, edit, delete or approval path. `GET /api/hr/self-service/documents` returns only that employee's vault metadata — title/type, uploaded date, expiry date and a 30-day expiry state — plus a summary derived from those rows; the vault has no issue-date column, so `issuedOnAD` is an explicit null rather than the upload time. Downloads reuse the existing authenticated content route, which repeats the own-employee check; self-service cannot upload, replace or delete a document. The Phase 3 HR reports are complete, including stored-date attrition. **Onboarding & Offboarding** at `/people/lifecycle` is the Phase 4 lifecycle workspace: checklists derive branch custody from the employee, offboarding generates real fixed-asset return and linked-account deactivation items, and completion is irreversible. Phase 4 is complete.
- **PDF Reporting**: one server-side pdfmake service renders sales invoices, purchase bills, the trial balance, profit and loss, the balance sheet and payroll payslips through permission-gated, branch-scoped print routes; the printed statements recurse through the same group → sub-group tree and print each level's subtotal. Fonts are vendored through `@fontsource/noto-sans` and `@fontsource/noto-sans-devanagari` (no ad-hoc downloads), registered at boot, and required: a missing file fails with its name instead of silently substituting a Latin-only font. Mixed-script text is split into Noto Sans and Noto Sans Devanagari runs, so a Devanagari customer or employee name is embedded as a real font subset with a Unicode map rather than dropped glyphs.
- **Canonical URL Routing**: every workspace screen has a stable path (`/sales/invoices`, `/settings/users`, `/inventory/assets/assign`, …). Refresh, bookmark and share a screen directly, and use Browser Back/Forward; the path is only a request and the same RBAC guard still decides whether the screen may render. Older `?tab=<id>` links redirect in place, preserving the Users access filters.
- **Real-Time Multi-User Sync with Targeted Refresh**: Server-Sent Events (SSE) broadcast every mutation tagged with the client-state domain it invalidates. Clients re-fetch **only that domain's slice** (`GET /api/bootstrap/local?key=...`) instead of re-downloading the whole bootstrap; unknown events fall back to a full atomic bootstrap resync.
- **Automated PostgreSQL Setup**: Built-in automated shell and Node.js setup scripts (`npm run setup:pg`) that can install, configure PostgreSQL, migrate all **174 relational database tables**, and optionally seed a linked demo dataset.
- **Pooled, warm write path with a Redis read-through (SCALE-3)**: boot opens all `PG_POOL_MAX` connections and pins the pool's `min`, so a first concurrent burst no longer pays TCP + SCRAM + session setup inside its measured window; behind PgBouncer in `pool_mode=transaction` the same writes measure **C=50: 373.0 ms cold vs 215.2 ms warm median, C=100: 708.2 ms vs 467.6 ms**, every burst fully committed and no response carrying a cache-refresh phase. Small catalog reads (`GET /api/locations`) are served from Redis through a version-keyed read-through with a code-enforced TTL (`CATALOG_CACHE_TTL_MS`, default 5 s) and a version bump after each committed write, so a repeat read costs **zero** PostgreSQL round trips while the row a write just committed is visible to the very next read on that worker. A production boot always has `REDIS_URL` (and refuses to start without it); a dev/test process without it reads straight from PostgreSQL. `npm run verify:catalog-roundtrips` counts the round trips at the pooler instead of asserting them, `npm run verify:redis-invalidation` proves the cross-worker path across two OS processes, and `npm run bench:write -- --arm before|after|both` prints both benchmark columns from the checked-in harness.
- **Hardened HTTP Surface**:
  - **helmet security headers** on every response (CSP, nosniff, frame protection, cross-origin policies) — configured LAN-safe (no HSTS/`upgrade-insecure-requests` on plain HTTP; re-enable behind a TLS proxy).
  - **Authenticated SSE**: `/api/sync/stream` and `/api/sync/version` require the app's HMAC token via `Authorization: Bearer` header or `?token=` query parameter (EventSource cannot send headers; the client attaches the stored token automatically). Rejections happen before any stream handshake.
  - **Login rate limiting**: sliding-window limiter with per-IP and global per-account (failure-only) buckets — 429 + `Retry-After` after `AUTH_RATE_LIMIT_MAX` failures per account (default 4 / 1 min) or `AUTH_RATE_LIMIT_IP_MAX` attempts per address (default 10 / 1 min). Every admission reports `X-Auth-Attempts-Remaining`, so the sign-in screen warns before the cutoff and counts a block down; an `admin-users` account can list and release blocks immediately (`GET /api/auth/rate-limit`, `POST /api/auth/rate-limit/release`) — the buckets live in Redis, so any worker can lift one.
  - **SSE connection cap**: at most `SSE_MAX_CONNECTIONS_PER_IP` (default 6) concurrent streams per address, with slots freed on disconnect — even valid credentials cannot exhaust sockets.
  - **JSON body limit**: `JSON_BODY_LIMIT` (default 1mb) enforced with a proper 413 response.

---

## 📂 Project Architecture & Directory Structure

```
.
├── client/src/                       # React 19 + TypeScript Frontend (Vite root: client/)
│   ├── components/
│   │   ├── layout/
│   │   │   ├── Header.tsx            # Header with profile switching, notifications, date mode
│   │   │   └── Sidebar.tsx           # Multi-open groups (Expand all / Collapse all, persisted), resizable rail, menu search
│   │   └── common/                   # LoginModal, GlobalSearchModal, ProfileSwitchModal,
│   │                                 # BarcodeScannerModal, NotificationCenter, TablePagination, ...
│   ├── features/
│   │   ├── dashboard/                # Dashboard KPIs & charts
│   │   ├── inventory/                # Products, stock, SerialLogRegister, audits, imports
│   │   ├── procurement/              # Suppliers, POs, invoices, receiving, shipments
│   │   ├── sales/                    # Customer directory & device assignment
│   │   ├── finance/                  # Assets, financial statements, VAT, fiscal years, vendor ledger
│   │   └── settings/                 # Branches, users, permissions, approvals, maintenance
│   ├── services/
│   │   └── api/                      # Typed API client split by domain:
│   │       ├── http.ts               #   request pipeline (auth headers, GET dedup, 401 handling)
│   │       ├── auth.ts               #   login, setup, profiles
│   │       ├── bootstrap.ts          #   unified bootstrap + targeted local-slice fetch
│   │       ├── inventory.ts          #   stock, serials, customers, approvals
│   │       ├── procurement.ts        #   POs, invoices, vendor payments, shipments
│   │       ├── finance.ts            #   fiscal years, BS calendar, summaries
│   │       ├── admin.ts              #   company profile, permissions, master data
│   │       ├── sync.ts               #   SSE subscription
│   │       └── index.ts              #   barrel assembling the single `api` object
│   ├── types/
│   │   └── index.ts                  # Shared TypeScript interfaces
│   ├── utils/                        # BS/AD calendar, depreciation, document numbering,
│   │                                 # permissions matrix data, session cache, currency formatting
│   └── App.tsx                       # Root application component (data state, routing, SSE;
│                                     #   chrome + its UI state live in components/layout/AppShell)
│
├── server/
│   ├── db.ts                         # PostgreSQL pool (DATE columns parsed as 'YYYY-MM-DD')
│   ├── index.ts                      # Network bootstrap (app creation, routes, listen)
│   └── src/
│       ├── app.ts                    # Slim composition root + facade (createApp, middleware
│       │                             #   pipeline incl. helmet, registerAllRoutes); re-exports
│       │                             #   every historical symbol so imports stay stable
│       ├── state/runtimeState.ts     # Shared runtime state as ESM live bindings + CACHE_LOADS
│       ├── boot/dbBoot.ts            # Schema DDL sync (174 tables), seeding, permission matrix
│       ├── realtime/sse.ts           # sseClients + broadcastChange (SSE fan-out)
│       ├── db/transactions.ts        # withTransaction / withConnection helpers
│       ├── syncDomains.ts            # SSE event → client-domain mapping (targeted refresh)
│       ├── routes/                   # Thin route forwarders (no business logic)
│       ├── controllers/              # HTTP orchestration only — no SQL text (CI-enforced)
│       ├── services/                 # Core business logic (serial editing, damage lifecycle,
│       │                             #   audit, doc-number claim, super-admin re-auth)
│       ├── models/                   # Repository layer — every SQL string + param builder
│       │   └── *.repo.ts             #   per domain: bootstrap, masterdata, procurement,
│       │                             #   shipments, misc, admin, inventory, auth,
│       │                             #   reports, permissions
│       ├── middleware/               # Auth, PG gate, fiscal lock, RBAC, branch scope,
│       │                             #   SSE auth (sseAuth.ts), SSE connection cap
│       │                             #   (sseRateLimit.ts), login rate limiting
│       │                             #   (authRateLimit.ts), fiscal-year write gate
│       ├── errors/                   # ApiError + central error handler
│       ├── config/                   # BS calendar + seed data
│       └── utils/                    # Shared server helpers (incl. sliding-window
│                                     #   rateLimiter.ts, docNumber.ts, fiscalYear.ts)
│
├── scripts/                          # Database Automation Scripts
│   ├── schema.sql                    # Full PostgreSQL schema — 174 tables, idempotent, safe to re-run
│   ├── setup_db.js                   # Node setup: wipe (BS calendar kept) + schema, then the dataset seeder
│   ├── setup_postgres.sh             # Shell: auto-install & configure PostgreSQL (Linux/macOS/Windows)
│   ├── seed/verificationDataset.ts   # The one dataset: 2 FYs, 4 branches, 80 customers, ledger targets
│   ├── integrity_check.mjs           # Database integrity verification
│   ├── check_no_inline_sql.ts        # CI guard: fails if controllers contain raw SQL
│   └── seed_verification_data.ts     # Full reset & verification seed (preserves the BS calendar)
│
├── client/                           # Frontend (Vite root) — index.html + src/
├── server.ts                         # Root shim re-exporting server/src/app (legacy entry)
├── ecosystem.config.js               # PM2 Process Manager Configuration for Production
├── Dockerfile                        # Production Docker Multi-Stage Build
├── .env.example                      # Environment configuration template
└── package.json                      # Frontend Vite / React & Server Dependencies
```

---

## 🚀 Complete Installation & Setup Guide

### 📋 System Requirements

| Component | Required | Notes |
| :--- | :--- | :--- |
| **Operating system** | Windows 10/11, macOS 13+, or Linux (Ubuntu 22.04+/Debian 12+) | Development runs on Windows and Linux; the production guide targets Ubuntu/Debian |
| **Node.js** | `v24.x` LTS (minimum `v22.x`) | [nodejs.org](https://nodejs.org/); the server, build and tests all run on the same version |
| **npm** | `v10+` | Bundled with Node.js; the lockfile is committed, use `npm ci` on CI/production |
| **PostgreSQL** | `v14+` (tested on 18) | Required — there is no in-memory or file fallback. `npm run setup:pg` can install and bootstrap it |
| **Redis** | **`v5+` required** | A production boot refuses to start without it, at any worker count: shared sessions, rate limits, locks, SSE fan-out, cross-worker invalidation and the catalog read-through all live here. Step 3 installs it and `npm run check:redis` proves it answers. Older builds that lack `ZPOPMAX` still work — `rateRevoke` falls back to `ZREVRANGE` + `ZREM` |
| **PgBouncer** | `1.24+` | Optional, `pool_mode=transaction` in front of PostgreSQL; the schema/seed job, warm pool, cache hydration and Redis subscriber all run through it unchanged |
| **RAM / disk** | 2 GB+ free RAM, 2 GB+ free disk | The dev server, PostgreSQL and Redis fit comfortably in 2 GB; the build needs ~1 GB transient |
| **Network ports** | `3000` (app), `5432` (PostgreSQL), `6379` (Redis), `6432`/`56440` (PgBouncer, optional) | Nothing else is required inbound; the app serves HTTP on `PORT` |

**Git**: installed and configured (the setup scripts, backups and the verification suites are driven from the repo).

---

### Step 1: Clone the Repository & Install Dependencies

```bash
git clone https://github.com/your-organization/inventory-management-system.git
cd inventory-management-system

npm install
```

---

### Step 2: Configure Environment Variables

Copy `.env.example` to create your local `.env` file:

```bash
cp .env.example .env
```

Review or adjust `.env` parameters as needed:

```env
# Server Port
PORT=3000
NODE_ENV=development

# PostgreSQL Connection Settings (replace with your own credentials)
DATABASE_URL="postgres://inventory_user:<YOUR_DB_PASSWORD>@localhost:5432/inventory_db"
POSTGRES_HOST="localhost"
POSTGRES_PORT="5432"
POSTGRES_DB="inventory_db"
POSTGRES_USER="inventory_user"
POSTGRES_PASSWORD="<YOUR_DB_PASSWORD>"

# Connection pool (40 keeps ordinary reads moving behind long reports)
PG_POOL_MAX=40
PG_STATEMENT_TIMEOUT_MS=30000            # 0 disables; a runaway statement becomes a typed 503
PG_WARM_POOL=1                          # 0 boots a deliberately cold pool (benchmark `before` arm)

# Redis - required. A production boot refuses to start without it; only the dev
# server and the unit tests use the in-process store. Step 3 installs it and
# `npm run check:redis` proves it answers.
REDIS_URL=redis://127.0.0.1:6379
CATALOG_CACHE_TTL_MS=5000                # staleness bound for catalog read-through entries

# Security (AUTH_TOKEN_SECRET is REQUIRED in production — the server refuses to
# start with a missing, template or <32-character value; dev/test fall back to an
# ephemeral secret and log a warning)
AUTH_TOKEN_SECRET=<long-random-string>   # persistent HMAC secret for login tokens (32+ chars)
AUTH_RATE_LIMIT_MAX=4                    # login/forgot-password FAILURES per account per window
AUTH_RATE_LIMIT_IP_MAX=10                # login/forgot-password attempts per address per window
AUTH_RATE_LIMIT_WINDOW_MS=60000          # 1 minute
JSON_BODY_LIMIT=25mb                     # express.json limit (default 1mb)
SSE_MAX_CONNECTIONS_PER_IP=6             # concurrent SSE streams per address
```

---

### Step 3: Redis (required)

Every production start - one worker or many - refuses to boot without a reachable Redis, and there
is no in-memory fallback to switch off. The dev server and the unit tests are the only processes that
run on the in-process store; a deployment must not, because login and API-key limits, session
revocation, boot leader election, SSE fan-out, cross-worker cache invalidation and the catalog
read-through all live in Redis (`assertSharedStateForWorkers` and `initializeSharedState` in
`server/src/state/sharedStore.ts`).

```bash
# Linux (Ubuntu/Debian)
apt install redis-server
systemctl enable --now redis-server

# Windows: run the installed Redis service (Memurai or the Microsoft Redis port),
# or a container: docker run -d --name erp-redis -p 127.0.0.1:6379:6379 redis:7-alpine
```

`REDIS_URL` is already in the `.env` from Step 2 (`redis://127.0.0.1:6379`; use `REDIS_TLS_URL` for
a managed TLS endpoint). Prove it before starting anything:

```bash
npm run check:redis
# OK Redis 7.0.15 at redis://127.0.0.1:6379 - PING PONG in 1.2 ms, read/write round trip ok, db 0.
npm run verify:redis-invalidation     # two OS processes: a write on A refreshes B
npm run verify:permissions-fanout     # C2: two OS processes, a committed grant crosses Redis
```

A missing or unreachable Redis is a **boot failure with the reason on stderr**, not a degraded start:
`NODE_ENV=production requires Redis: set REDIS_URL (or REDIS_TLS_URL) ...`, or `Redis is required but
redis://... could not be reached`. Bind Redis to loopback (or a private interface) and leave
`protected-mode` on: it holds session fingerprints and rate-limit buckets.

**What lives in Redis:** the login/forgot-password limits and the SSE stream cap (fail closed with
`503 SHARED_STATE_UNAVAILABLE` if the store errors), session fingerprints at `session:ver:<userId>`,
the boot schema/seed leader lock, SSE fan-out on `isp:sse:changes`, cross-worker reference-cache
invalidation and the catalog read-through.

---

### Step 4: Database Setup & Migration (PostgreSQL)

Run the built-in automatic database setup engine. `setup:pg` is destructive:
it refuses unless `--force` is supplied and a verified backup exists that is
younger than `BACKUP_VERIFY_MAX_AGE_HOURS` (default 24). For a first install or
another disposable database, explicitly bypass the backup proof:

```bash
npm run setup:pg -- --force --skip-backup-check
```

For an existing database, take and verify a backup first:

```bash
bash scripts/backup.sh
npm run check:restore-drill
npm run setup:pg -- --force
```

**What this script does:**
1. Connects to PostgreSQL (falls back to the shell installer `setup_postgres.sh` on Linux/macOS if unreachable).
2. Applies `scripts/schema.sql` — all **174 tables**, constraints, foreign keys, and indexes (fully idempotent, atomic).
3. Seeds fiscal years, the Bikram Sambat calendar (2078–2085 BS), UOMs, document-numbering configs, company profile, branches, and example user accounts.
4. Seeds the linked demo dataset (products, stock, serial log, fixed assets, purchase orders/invoices, vendor payments) with `is_demo = TRUE`.
5. Backfills `fiscal_year_id` on transactional rows from their AD dates.

> **Table count, precisely:** the README's "174 tables" is the **top-level**
> table count declared by `scripts/schema.sql` — the number
> `tests/docsTruth.guard.test.ts` pins. The same file also declares eight
> `_default` partition children (182 `CREATE TABLE` blocks in all, which
> `tests/schema.drift.guard.test.ts` pins), and a running installation creates
> monthly partitions on demand, so `information_schema` reports still more base
> tables. The three numbers are different definitions, not a contradiction;
> `PROJECT_MAP.md` §11 records the reconciliation.

> **Config source:** the script reads `POSTGRES_HOST/PORT/DB/USER/PASSWORD`
> from your `.env` (the same file the server uses at runtime), so the
> credentials you set in Step 2 are exactly the ones it applies. Explicit
> environment variables still take precedence over `.env`.

The application requires PostgreSQL to be available. It does not use local file storage or an in-memory database fallback.

---

### Step 4b: Optional — PgBouncer (high-concurrency writes)

Add this only for the pooled write path; nothing in the schema, the boot job or the request path has
to change. (Redis is not optional - it is Step 3.)

**PgBouncer** in `pool_mode=transaction` in front of PostgreSQL (as `DATABASE_URL`):

```ini
[databases]
inventory_db = host=127.0.0.1 port=5432 dbname=inventory_db

[pgbouncer]
listen_addr = 127.0.0.1   ; pin the loopback address — `localhost` is not resolvable on Windows
listen_port = 56440
auth_type = scram-sha-256
auth_file = C:/path/to/userlist.txt
pool_mode = transaction
default_pool_size = 25
server_reset_query_always = 1   ; required: a client session SET must not leak to the next client
```

Point `DATABASE_URL` at the pooler, then prove it before trusting it:

```bash
npm run verify:pgbouncer              # 5/5 transaction-mode scenarios
npm run verify:catalog-roundtrips     # counts PostgreSQL round trips at the pooler
```

Boot warms the pool (`Database pool warmed: 40 connection(s) ready.`) and raises its `min` to `PG_POOL_MAX`;
`PG_WARM_POOL=0` disables that warm-up so the benchmark's cold `before` arm can be measured.

---

### Step 5: Run Development Server

```bash
npm run dev
```

Open your browser and navigate to:
```
http://localhost:3000
```

---

## 🔑 Initial Login Credentials

### Demo Password

All pre-seeded example accounts share the demo password:

| Field | Value |
| :--- | :--- |
| **Password** | `Demo@123` |

> **Security Note**: Demo accounts exist so the app is testable out of the box. Change these passwords or delete the demo users before going live. Your own Super Admin account (created during first-launch setup when no users exist) is a real account, not a demo one.

### 🧪 Fresh Demo Seed Accounts

Run `npm run seed:fresh-demo -- --yes` to wipe all operational data and logs and seed a clean HR / User & Staff workflow dataset. The seed refuses to run without `--yes` or with `NODE_ENV=production`. Add `--backup` to take a custom-format `pg_dump` copy first (default under `./backups/`, or pass `--backup=<file>`). The seed keeps `superadmin@example.com` as the only unlinked system account and creates one active employee with a linked login for each staff role. All logins use password `Demo@123`. Each linked role employee has demo attendance, leave, documents, custody and posted payslip rows, so My Workplace shows data for every role login. Super Admin stays unlinked and does not see the My Workplace menu.

| Email | Role | Employee |
| :--- | :--- | :--- |
| `superadmin@example.com` | SUPER_ADMIN | System account |
| `onboard.manager@example.com` | INVENTORY_MANAGER (Manager) | EMP-R01 |
| `onboard.branch.manager@example.com` | BRANCH_MANAGER | EMP-R02 |
| `onboard.frontdesk@example.com` | FRONT_DESK | EMP-R03 |
| `onboard.accountant@example.com` | ACCOUNTANT | EMP-R04 |
| `onboard.subadmin@example.com` | HEAD_OFFICE_ADMIN (Sub Super Admin) | EMP-R05 |
| `onboard.hr.manager@example.com` | HR_MANAGER | EMP-R06 |
| `onboard.hr.officer@example.com` | HR_OFFICER | EMP-R07 |
| `onboard.procurement@example.com` | PROCUREMENT_OFFICER | EMP-R08 |
| `onboard.technician@example.com` | FIELD_TECHNICIAN | EMP-R09 |
| `onboard.auditor@example.com` | AUDITOR | EMP-R10 |
| `onboard.selfservice@example.com` | HR_SELF_SERVICE | EMP-R11 |

All seeded accounts, branches, locations, suppliers, and operational records are **dummy data** (`is_demo = TRUE`) for testing.

---

## 🧹 Managing Demo vs. Clean Operational Data

### Fixed Asset Accounting Dates

Fixed assets are separate from inventory opening stock. The system records:

- **Purchase invoice date**: supplier document date used for invoice/datewise reporting.
- **Capitalization date**: date the purchase is recognized as a fixed asset.
- **Placed-in-service date**: date depreciation begins.
- **Fiscal year**: derived from the asset's accounting period.

The Fixed Asset Register and Depreciation Register calculate from the placed-in-service date and selected fiscal-year reporting date. They do not use Stock Movement Ledger opening quantities.

### Administrative Recalculation & Repair

Super Admins can run separate, audited maintenance operations (**Settings → Data Recalculation & Maintenance**):

1. **Recalculate Fixed Assets** — persists accumulated depreciation and NBV from asset dates, cost, rate, and method.
2. **Recalculate Live Stock** — restores live quantities from the latest reliable stock transaction without rewriting transaction history.
3. **Reconcile Serial Register** — converges `serial_log` from purchase invoices, shipments, stock operations, fixed assets and customer devices (one row per serial). Boot no longer runs this; it is idempotent and never downgrades terminal statuses, so a legacy database runs it once after upgrading.
4. **Recalculate BS Day Records** — rebuilds the day-by-day BS calendar mapping.
5. **Repair Fiscal-Year Links** — re-links transactional rows whose `fiscal_year_id` is missing.

Run these after an import correction or database migration, preferably during a controlled maintenance window.

### Resetting a Database for Demo Testing

To recreate the demo database from scratch, drop/recreate `inventory_db`, then run `npm run setup:pg -- --force --skip-backup-check` (the database is deliberately disposable).

The Nepali BS calendar is **reference data, not demo data**. It is written by one
command — `npm run seed:bs-calendar`, which batch-upserts the whole bundled patro
(8 years, 2,922 day rows) and rebuilds `bs_months` — and `npm run seed:verify`
refuses to run without it instead of writing calendar rows itself. `npm run
setup:pg` runs the reference step for you; on a database that already has data,
seed the calendar once and the demo reset then leaves those three tables exactly
as they are (`npm run seed:bs-calendar`, or Administration → BS Calendar Utility).

### What the Verification Dataset Covers

`npm run seed:verify` (and the setup script that calls it) writes **one** dataset
that every module reads: two fiscal years, four branches, nine demo accounts,
80 customers, 25 products, purchases/sales/receipts with a full double-entry
ledger, an 18-unit CPE estate whose device and PON serials are the units the
register actually sold, 25 warranty coverages with a 10-claim RMA timeline,
price history, a cheque register, party reconciliation sessions copied from the
posted subledger, asset lifecycle events waiting for review, damage, stock
operations, purchase orders,
returns, shipments, budgets and budget history, cost-centre allocations, the
month-end close checklist, HR (org masters, payroll, attendance, leave,
recruitment, performance, lifecycle), permissions, and — as of the demo-dataset
pass — the **dispatch board** with photo and signature proof of work, **van
custody** (issues, consumption, a mirrored transfer, and holdings that equal the
movement sum), the **warranty claim/RMA timeline**, an **imported bank statement**
with an open reconciliation session, **recurring journal templates**, **cash-flow
forecast inputs**, the **lending register** (lenders, loans, schedules),
**shift roster and field-tracking breadcrumbs**, **attendance integrity proofs**,
**company announcements**, **branch geofences**, **expense claims, delegations and
employee-file sections**, and a **partner + API key + queued integration events**.

Prove it with `npm run check:demo-coverage`: it counts every table the app exposes
and fails when a module is empty. Modules that are deliberately left empty are
printed with the reason (a POSTED service invoice, a loan receipt, a recurring run
or a payment allocation would each post a journal and move a verified figure).
The dataset keeps its own promises — AR 10,000 / AP 15,000 / Inventory 20,000 /
Cash + Bank 10,000 / Equity 50,000 / Fixed assets 24,000 / Prepaid 5,000, every
branch trial balance at zero, and five pieces of every product in every branch —
and the seeder refuses to exit if one of them drifts.

### Default Clean Mode
The application seeds **example master branches only** (Branch 1 `WH001`, Branch 2 `BRH01`) plus fiscal years at minimum, so you can immediately begin importing your real products or entering stock.

### Clearing Demo Data
If demo data was previously loaded or tested, you can clear all demo records at any time (including demo branches, demo users, and all demo operational records):
1. Navigate to **Administration & Governance** → **Data Recalculation & Repair** (Super Admin).
2. Click **"Clear Demo Data"**.
3. All mock products, stock balances, test customer devices, invoices, audit records, demo branches, and demo users will be purged.
4. The cleanup persists directly in PostgreSQL, guaranteeing that demo data will not reload on server restarts.

> **Note**: The "Clear Demo Data" action removes all rows where `is_demo = TRUE`. Real business data (rows where `is_demo = FALSE`) is never touched. If you created your own Super Admin account during first-launch setup, it remains because it has `is_demo = FALSE`.

### 🔄 Full Reset to a Fresh Demo State
To wipe **all** records (including users, branches, and locations) while **preserving the Nepali (BS) calendar reference tables**, then reseed the example dataset:

```bash
npm run seed:verify
```

After running it, restart the server (`npm run dev`) and log in with the demo credentials above (or your own account, if it was preserved).

### 🔍 Database Integrity Check

```bash
npm run integrity:check
```

---

### Accounting upgrade & rollout

Existing installs apply numbered migrations automatically at boot; posted
history is never rewritten and party books plus the close checklist are
backfilled by `0016_existing_install_backfill`. The operator runbook — chart and
custody end state, the historical online-receipt limitation, the deterministic
demo seed and the pre-production checks — is
[`docs/accounting-upgrade-rollout.md`](docs/accounting-upgrade-rollout.md).

Migration 0106 adds a separate production rollout runbook — backup, restore
drill, pre-checks, verification and rollback — in
[`docs/migration-0106-rollout.md`](docs/migration-0106-rollout.md).

## 🏭 Production Deployment Guide (Ubuntu / Debian VPS)

### 📋 Recommended Server Specifications
- **OS**: Ubuntu 22.04 LTS / 24.04 LTS or Debian 12
- **CPU**: 2 vCPUs minimum (4 vCPUs recommended)
- **RAM**: 4 GB minimum (8 GB recommended)
- **Disk**: 20 GB SSD / NVMe minimum

---

### Step 1: Install Server Packages

```bash
# Update System Packages
sudo apt update && sudo apt upgrade -y

# Install Node.js 24 LTS & Build Tools
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs build-essential git nginx postgresql postgresql-contrib redis-server

# Install PM2 Process Manager globally
sudo npm install -g pm2

# Install Certbot for SSL Certificates
sudo apt install -y certbot python3-certbot-nginx
```

---

### Step 2: Configure PostgreSQL Database

```bash
# Switch to postgres user and open PostgreSQL prompt
sudo -u postgres psql
```

Execute SQL commands (replace the password with a strong value of your choice):
```sql
CREATE DATABASE inventory_db;
CREATE USER inventory_user WITH PASSWORD '<YOUR_STRONG_PASSWORD>';
GRANT ALL PRIVILEGES ON DATABASE inventory_db TO inventory_user;
\c inventory_db
GRANT ALL ON SCHEMA public TO inventory_user;
\q
```

Import the database schema:
```bash
cd /var/www/inventory-management-system
PGPASSWORD='<YOUR_STRONG_PASSWORD>' psql -h localhost -U inventory_user -d inventory_db -f scripts/schema.sql
```

---

### Step 3: Production Build

```bash
cd /var/www/inventory-management-system

# Install dependencies (including dev tools for building)
npm install

# Build static Vite bundle and standalone server binary
npm run build
```

This generates:
- `dist/`: Optimized frontend static assets.
- `dist/server.cjs`: Standalone bundled Node.js backend server with embedded source maps.

---

### Step 4: Start & Manage with PM2

```bash
# Start the application using PM2 ecosystem file
pm2 start ecosystem.config.js

# Save PM2 state and configure systemd auto-start on reboot
pm2 save
sudo env PATH=$PATH:/usr/bin /usr/lib/node_modules/pm2/bin/pm2 startup systemd -u $USER --hp /home/$USER
```

---

### Horizontal workers and shared state

`ecosystem.config.js` runs **`instances: 'max'` with `exec_mode: 'cluster'`**. Any
`NODE_ENV=production` start - clustered or a single worker - requires `REDIS_URL` (or
`REDIS_TLS_URL`): `assertSharedStateForWorkers` refuses to boot without it, and
`initializeSharedState` refuses to serve when the named server cannot be reached. There is no
in-memory fallback to disable; only the dev server and the unit tests use the in-process store.

Install/configure Redis before starting the cluster (Step 3; `systemctl enable --now redis-server`), bind it to a private interface, and set `REDIS_URL` (or `REDIS_TLS_URL`) in the service environment. Run `npm run check:redis` on that host first: it PINGs the configured server, prints its version and proves a read/write round trip.

What moved to Redis in SCALE-1:

| State | Where | Worker-safe behaviour |
|---|---|---|
| Login/forgot-password limits and the SSE stream cap | `server/src/middleware/authRateLimit.ts`, `server/src/middleware/sseRateLimit.ts` | One sliding-window bucket per key across all workers. Rate limits fail **closed** (`503 SHARED_STATE_UNAVAILABLE`) if Redis is unavailable; the admin release clears the same Redis keys. |
| Session revocation (`session:ver:<userId>`) | `server/src/state/sessionVersion.ts` | Login/role/password/status/deactivation writes publish the fingerprint; every worker checks it. A miss reads the `users` row once and repopulates. A revoked account is invalid on every worker immediately. |
| Process-wide jobs | `server/src/state/sharedLock.ts` | Boot schema/seed is leader-elected with `SET NX PX`; other workers wait and skip the duplicate. Locks carry a fencing token; document numbers and ledger writes keep their PostgreSQL row locks. |
| SSE fan-out | `server/src/realtime/sse.ts` | `broadcastChange` writes local clients and publishes to `isp:sse:changes`; each worker's subscriber writes to its own clients. The per-client `dataVersion` and reconnect resync contract are unchanged. |

Still per-worker and safe to rebuild from PostgreSQL: the reference/read caches in
`server/src/state/runtimeState.ts` (products, stock, permission matrix) hydrate at boot;
**SCALE-4** moves them to a shared cache with write invalidation. They are not security state.

Every worker must read the same **`AUTH_TOKEN_SECRET`** — Step 2 above makes that mandatory in
production. Keep long-lived streams alive in the proxy: `proxy_read_timeout` above the 25 s SSE
keep-alive and no response buffering, otherwise clients reconnect in a loop.

Background and the recorded decision: [`docs/architecture-backlog.md`](docs/architecture-backlog.md#d3-document-the-single-instance-constraint).

---

### Step 5: Configure Nginx Reverse Proxy & SSL

1. Create Nginx site configuration:
```bash
sudo nano /etc/nginx/sites-available/enterprise-erp
```

2. Add the reverse proxy configuration (replace `erp.yourdomain.com` with your actual domain):
```nginx
server {
    listen 80;
    server_name erp.yourdomain.com;

    client_max_body_size 25M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

3. Enable site and test configuration:
```bash
sudo ln -s /etc/nginx/sites-available/enterprise-erp /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl restart nginx
```

4. Enable free Let's Encrypt SSL:
```bash
sudo certbot --nginx -d erp.yourdomain.com
```

---

### 🐳 Alternative: Docker Deployment

```bash
# Build multi-stage Docker image
docker build -t inventory-erp:latest .

# Run container
docker run -d \
  --name inventory-erp-app \
  --restart always \
  -p 3000:3000 \
  --env-file .env \
  inventory-erp:latest
```

> The image runs with `NODE_ENV=production`, so the container **exits on start**
> unless the env file has a real `AUTH_TOKEN_SECRET` (32+ characters, not the
> `.env.example` placeholder). Check `docker logs inventory-erp-app` if it will
> not stay up.

---

## 🧪 Test database isolation

`npm test` never uses the application's `DATABASE_URL`. The runner resolves a
separate database in one place (`scripts/testDatabaseUrl.mjs`):

1. `TEST_DATABASE_URL`, when set, is used as-is.
2. Otherwise it derives `<database>_test` on the same server (for example
   `inventory_db` → `inventory_db_test`), creates it when missing, and applies
   `scripts/schema.sql` plus the bundled BS calendar.

A URL that names the development database is refused before any test starts,
and `server/db.ts` applies the same refusal at import time, so a bare
`npx tsx --test` cannot reach the dev database either. Export
`TEST_DATABASE_URL` only when the test database lives on a different server;
each run prints the database it chose.

## 🛠️ Operational Commands Reference

| Action | Command |
| :--- | :--- |
| **Development Server** | `npm run dev` |
| **Redis Preflight** *(required before a production boot: PING, version, read/write round trip)* | `npm run check:redis` |
| **Type Check & Lint** | `npm run lint` |
| **Unit Tests** | `npm test` *(runs on the isolated test database below)* |
| **Repo-Layer Guard (no SQL in controllers)** | `npm run check:no-inline-sql` |
| **Branch-Predicate Guard (partitioned tables)** | `npm run check:branch-predicates` |
| **Read-Model Queue (pending / replay / reconcile / rebuild + verify)** | `npm run read-models:pending` · `npm run read-models:flush` · `npm run read-models:reconcile` · `npm run read-models:rebuild -- --stock --verify` |
| **PgBouncer transaction-mode Proof** *(needs PgBouncer; `PGBOUNCER_BIN` overrides the default path)* | `npm run verify:pgbouncer` |
| **Redis cross-worker invalidation Proof** *(needs a live Redis at `REDIS_URL`; runs one worker per process)* | `npm run verify:redis-invalidation` |
| **Permission Fan-out Proof (C2)** *(needs a live Redis at `REDIS_URL` and PostgreSQL; runs one worker per process)* | `npm run verify:permissions-fanout` |
| **Production Build** | `npm run build` |
| **Start Production Server** | `npm start` |
| **Automated DB Setup (Node)** | `npm run setup:pg -- --force` *(after a verified backup; add `--skip-backup-check` only for a disposable database)* |
| **Automated DB Setup (Shell)** | `npm run setup:postgres` |
| **Database Integrity Check** | `npm run integrity:check` |
| **BS Calendar / BS-Date Audit** *(add `-- --apply` to correct)* | `npm run audit:bs-dates` |
| **API Smoke Test** *(server must be running)* | `npm run smoke` |
| **Production Boot Timing** *(after `npm run build`; needs Chrome + demo DB)* | `npm run check:boot-timing` |
| **Bootstrap Payload Measurement** *(server must be running)* | `npm run measure:bootstrap` |
| **Write-Latency Benchmark** *(server must be running; `BASE_URL` and `C` select the target and concurrency; `--arm before\|after\|both` prints the cold-pool and warm-pool columns from one run, pairing `before` with a server booted `PG_WARM_POOL=0` and `--skip-b`, e.g. `BASE_URL=http://localhost:3100 C=50 npm run bench:write -- --arm both`)* | `npm run bench:write` |
| **Catalog Round-Trip Proof** *(server running against a PgBouncer; counts PostgreSQL round trips at the pooler with `SHOW STATS`, `POOLER_ADMIN_PORT` selects the admin port)* | `npm run verify:catalog-roundtrips` |
| **BS Reference Calendar** *(reference data; the demo seed refuses to run without it)* | `npm run seed:bs-calendar` |
| **Full Reset & Verification Seed** | `npm run seed:verify` |
| **PM2 Process Status** | `pm2 status` |
| **View Server Logs** | `pm2 logs enterprise-erp` |
| **Restart Application** | `pm2 restart enterprise-erp` |
| **PostgreSQL Backup** *(verified dump + manifest; `BACKUP_DIR` defaults to `./backups`)* | `npm run backup` |
| **Disaster Recovery / Restore Runbook** | [docs/disaster-recovery-runbook.md](docs/disaster-recovery-runbook.md) |

### ⏱️ Production Boot Timing Check

`npm run check:boot-timing` serves the built app from `dist/` on a free port and reloads the saved **Create Sales Invoice** tab twice in headless Chrome — once with an empty bootstrap cache, once warm. It samples every animation frame and fails if the lazy `Loading module…` fallback or the shell sync spinner is ever actually visible after the splash lifts, or if the app root is ever blank. It also asserts that the warm reload never mounts the shell spinner (the cached bootstrap paints immediately). It prints first paint, FCP, the splash window and any exposed-loading frames for both reloads.

It then proves the settled page can **receive input**, not merely that it rendered: the tab is brought to the front and must report itself visible and focused, `<main>` must contain an interactive control, and the chosen control must survive the browser's own hit-test (nothing covering it), not be disabled or read-only, take focus, and change value when text is typed through the real event path. A hidden or unfocused document, a backdrop over the field, a disabled form or a never-interactive loading shell fails the gate with a message naming the element and the reason. `-- --inject overlay|disabled|readonly|unfocusable|nontyping|shell` reproduces each failure state and `-- --self-test` proves every one of them is caught.

It runs against a live dev server too (`npm run check:boot-timing -- --base-url http://localhost:3000 --budget-ms 12000`). Vite's HMR client throws `WebSocket closed without opened.` from `/@vite/client` when repeated automated navigations close its socket mid-handshake; that single message from that single script is counted and printed as ignored dev tooling, because the production bundle ships no HMR client at all — every other page exception stays fatal on both paths. `-- --inject-exception` throws a real application exception in the page to prove that path still fails.

It needs a production build (`npm run build`, or pass `-- --build`), a reachable PostgreSQL and the demo account (`superadmin@example.com` / `Demo@123` by default; override with `BOOT_TRACE_EMAIL` / `BOOT_TRACE_PASSWORD`). Pass `-- --base-url http://host:port` to measure an already-running production server instead of starting one. Chrome/Edge/Chromium is auto-detected; set `BOOT_TRACE_BROWSER` if needed. It is not part of `npm test`, which must stay runnable without a browser, but CI runs it as a hard gate after the production build: `npm run setup:pg -- --force --skip-backup-check` seeds the demo account first, the CI budget is 12 s instead of the 6 s local default, and a missing browser fails the job rather than skipping the check. A launch that dies before writing `DevToolsActivePort` — a known GitHub-runner flake — is retried up to three times with a fresh profile before the gate fails.

---

## 📡 Paged Register Endpoints

Large ledgers are **not** shipped wholesale through `GET /api/bootstrap`. Each
register below is served by its own list endpoint with server-side filtering
and pagination, so the client loads exactly one page of rows at a time.

| Register | Endpoint | Status |
| :--- | :--- | :--- |
| Serial Log Register | `GET /api/serial-log` | **Trimmed from bootstrap** — the register is the endpoint's only consumer, so the table no longer ships in the bootstrap payload at all |
| Consumables Issue Register | `GET /api/stock-operations?type=CONSUMABLE_ISSUE` | **Trimmed from bootstrap** — register self-fetches its page; the remaining wholesale consumers (StockOperations' panels, movement ledger) are fed by the deferred `GET /api/bootstrap/local?key=stockOperations` hydration that runs right after bootstrap |
| Purchase Orders Register | `GET /api/purchase-orders` | **Trimmed from bootstrap** — register self-fetches its page; the KPI surfaces (shell badges, dashboard, notifications), the FY closing wizard and the vendor-bill PO picker read scoped open-PO pages from this endpoint. The movement ledger still takes the deferred `GET /api/bootstrap/local?key=purchaseOrders` slice; global search reads its own bounded `GET /api/global-search` page |
| Purchase Invoices Register | `GET /api/purchase-invoices` | **Trimmed from bootstrap** — register self-fetches its page; the KPI unpaid-bill count is a one-row page's aggregate and the FY closing wizard reads its year's rows from this endpoint. Registers' links, financial statements and VAT/audit reports still take the deferred `GET /api/bootstrap/local?key=purchaseInvoices` slice |
| Purchase Returns Register | `GET /api/purchase-returns` | **Trimmed from bootstrap** (OPS-3) — the register self-fetches its page; the deferred `GET /api/bootstrap/local?key=purchaseReturns` slice keeps the returnable-quantity calculation fed after a cold load |
| Sales Returns Register | `GET /api/sales-returns` | **Trimmed from bootstrap** (OPS-3) — the register self-fetches its page; the deferred `GET /api/bootstrap/local?key=salesReturns` slice keeps the returnable-quantity calculation fed after a cold load |
| Activities Log / System Audit Trail | `GET /api/bootstrap/local?key=auditLogs` | **Trimmed from bootstrap** (OPS-3) — the screen hydrates from the live 200-row slice after bootstrap, so the security trail no longer rides every login; unauthorized roles still receive an empty gated slice |
| Sales Invoices Register | `GET /api/sales-invoices` | **Trimmed from bootstrap** — the register self-fetches its page, and the Returns create form searches the same endpoint by invoice number or customer (full row incl. `items`); the Sales register no longer has a full-array fallback |
| Shipment & Transfer Register | `GET /api/shipments/page` (+ `GET /api/shipments/overview`) | **Trimmed from bootstrap** — the register pages; the shell badges, header count, dashboard KPI, notification center and receive lanes read exact per-status counts and the in-flight rows from `/overview`; the FY closing wizard keeps the bounded bare-array `GET /api/shipments` read |
| Customer Master Directory | `GET /api/customers` | **Trimmed from bootstrap** (VOL-4a) — always a `{ data, page, pageSize, totalItems, activeItems, totalCreditLimit }` envelope; `branchId`, `query`, `status`, `page`, `pageSize` filter server-side, `all=1` returns the full filtered set for CSV export. The `query` contains-search is backed by `idx_customer_records_search_trgm` (120k rows: 406 ms → 32 ms), and every picker in the app reads at most 20 matching rows from here instead of holding the national directory. Branch scope is enforced by the route guard **and** re-applied in SQL from the session; the picker sends the shell's active branch |
| Fixed Asset Register & Depreciation | `GET /api/fixed-assets/page` (+ `/overview`, `/available`, `/lookup`) | **Trimmed from bootstrap** (ASSET-1) — the register and Asset Deployments page/filter server-side (`pageSize` capped at 200, stable `created_at DESC, id DESC`; the date-wise depreciation view orders by party-invoice date) and the export is the bounded `all=1` read (20,000 rows, `truncated` flag). `/overview` returns exact status counts, formula totals (cost / accumulated / NBV) computed with the **same shared depreciation function the registers render**, `byBranch=1` for Financial Statements, `groupBy=master` for the depreciation summary, and the closing-wizard diagnostics (active count, missing-rate tags, annual depreciation with the 15% statutory fallback). `/available` is the deployment picker's bounded ACTIVE/unassigned list (2,000 + truncation) and `/lookup` resolves one asset by id, tag or serial. Branch scope is re-applied in SQL from the session; the legacy `GET /api/bootstrap/local?key=assets` still answers for an older bundle |
| Customer Device Register | `GET /api/customer-devices/page` (+ `/overview`) | **Trimmed from bootstrap** (VOL-4b) — the register pages and filters server-side (`pageSize` capped at 200, stable `created_at DESC, id DESC`); `/overview` returns exact per-status counts for the KPI cards. `all=1` returns the filtered export set, capped at 20,000 rows with a `truncated` flag. The search uses `idx_customer_devices_global_trgm` and a `(branch_id, created_at DESC, id DESC)` page index; branch scope is re-applied in SQL from the session. The legacy bare-array `GET /api/customer-devices` is **retired** (CDR-1, 2026-10-27): EXCH-1 moved the last reader, the Device Exchange picker, to `/page` with the search and the RENTAL/ACTIVE filter applied in SQL, READ-1 deleted the client wrapper, and the server route and its 2,000-row query are gone — no request can ask for a device array. `/api/bootstrap/local?key=customerDevices` is **retired** as well (CDR-2, 2026-10-27): the slice answered the whole `customer_device_records` table to a cached pre-VOL-4b bundle no current screen can call (5.29 MiB raw / 431.5 KiB gzip at the 12k model), so its mapping now feeds the operational cache alone and the key answers 410 Gone — no request can read a device table wholesale |
| Suppliers Warranty | `GET /api/warranties/vendor` | **Self-fetching** (WTY-6) — the inbound coverage register pages and filters in SQL by `status`, `query`, category, start-date range and the session branch. Each row carries the stored exact expiry plus the server-computed state and days remaining; the KPI cards are exact counts over the whole filtered set. Not a bootstrap slice |
| Sellers Warranty | `GET /api/warranties/seller` | **Self-fetching** (WTY-6) — the outbound coverage register over the same filtered read. Its rows are what the customer was promised at issue/sale/exchange, with the same stored-expiry state rule; the retired 12-month recomputation is gone |

### Keyset pagination (SCALE-2)

The high-volume registers — customers, sales invoices, stock operations, serial
log, journals, subledger entries and audit logs — accept
`?cursor=<opaque>&limit=<n>` and answer
`{ items, nextCursor, hasMore }` (the older `data`/`page`/`pageSize` fields
remain as aliases). The cursor is the last row's composite sort key
(`created_at DESC, id DESC`, `journal_date_ad DESC, journal_no DESC, id DESC`,
`(customer_name, customer_id)`, `(entry_date_ad, id)`), base64url-encoded and
HMAC-signed in `server/src/utils/keysetCursor.ts`; it is bound to its table and
rejects a tampered or cross-table value with `400 INVALID_CURSOR`. A first
page sends `limit` without a cursor. `page`/`pageSize` still work as a bounded
compatibility alias, clamped so its OFFSET never exceeds 10,000; `all=1`
exports are hard-capped at 10,000 rows. A cursor/report read without a branch,
a bounded date range or one customer answers `400 SCOPE_REQUIRED` (a global
`ALL` read still needs a date floor; the customer scope exists for the customer
ledger's receipt-invoice picker).

The customer directory, sales invoices, consumables/stock operations, serial
log, posted vouchers, subledger book ledger and audit register now send `limit`
for the first page and append through `nextCursor` with **Load more**. A
filter/branch/date change resets to the first cursor page and the footer ends
at `hasMore=false`; a scope refusal is shown inline instead of an empty list.
The shared client reader is `client/src/hooks/useKeysetPager.ts` with
`client/src/components/common/KeysetLoadMore.tsx`. Purchase and sales returns,
the pullout/damage/log stock-operation panels and the customer ledger's open
invoice picker also use it, so their filters reset the cursor and their footers
end at `hasMore=false`. The serial-focused audit lookup intentionally keeps its
targeted capped read; the audit stock-movement sub-tab and the operational
registers outside the SCALE-2 set (fixed assets, warranty, shipments and the
PO/PI document registers) keep their bounded offset windows.

`GET /api/bootstrap` now carries only the identity/permission shell, switchable
branches, fiscal-year context, company profile, settings/preferences and
`dataVersion`/ETag. The master and ledger arrays hydrate from
`GET /api/bootstrap/local?key=…` after first paint. The measured shell is
**2,489 B gzip** on the demo database and **10,421 B gzip** with 500 branches;
the budget test is `tests/scale2BootstrapBudget.test.ts`.

> **Guarded:** these are the only server-paged lists in the app. Adding a
> `pageSize:` request key to any other feature screen fails
> `tests/registerRefreshDomains.test.ts` until it is wired to a register
> refresh key (see **Targeted Real-Time Refresh** below).

### Capacity profile: millions of customers, 50 branches, 500 readers

The read paths are sized for a customer directory that can grow into the
**millions** (recorded at 1,000,000 customers) across 50 branches, 1,000
product types and 500 concurrent users, with five years of transaction
history. The directory pages by a stable name order in SQL with an opaque
keyset cursor, so page depth never walks an OFFSET; national, branch and
status filters each have a matching index, and the six-column contains search
keeps its trigram index. The high-volume registers (sales invoices,
purchase orders, purchase invoices, stock operations, transaction and audit
logs) order by `created_at`/`timestamp_ad` through composite branch indexes,
so a page does not sort a branch's whole history.

The PostgreSQL pool defaults to **40** connections (`PG_POOL_MAX`) instead of
20, which keeps ordinary reads moving behind long report queries on a
single-instance deployment. Boot opens the pool up front (`warmDatabasePool`,
one line in the boot log) and raises the pool's `min` to that size, so
`idleTimeoutMillis` cannot shrink it back, because client setup — TCP, SCRAM,
session — was what a cold concurrent burst actually paid for. A PgBouncer in
`pool_mode=transaction` in front is supported as `DATABASE_URL`: the statement
timeout is on the role rather than the startup packet, no request path uses a
session `SET`, `LISTEN`, a session advisory lock or a temp table without
`ON COMMIT DROP`, and the pool can then be warm cheaply because PgBouncer
multiplexes those clients onto far fewer server connections. `PG_STATEMENT_TIMEOUT_MS` (default 30,000; `0`
disables) is applied as a session startup parameter on both the primary and
reporting pools, so a runaway statement becomes the typed 503 instead of
holding a connection. The breaker knobs — `DB_BREAKER_FAILURE_THRESHOLD` (3),
`DB_BREAKER_WINDOW_MS` (30,000), `DB_BREAKER_COOLDOWN_MS` (5,000),
`DB_BREAKER_MAX_COOLDOWN_MS` (30,000) and `DB_RETRY_AFTER_SECONDS` (2) — are
validated at boot; an invalid value stops startup instead of silently using a
default. JSON responses above 1 KiB are gzip-compressed.
For more than one application instance, put PgBouncer in front of PostgreSQL
and keep the sum of instance pool sizes below the database's connection
budget; for reporting-heavy loads, move the financial reports to a read
replica. `PG_WARM_POOL=0` boots a deliberately cold pool, which is what the
benchmark's `before` arm measures against. Small catalog reads are a Redis
read-through on the same configuration (`server/src/state/catalogCache.ts`): a
version key plus the payload, `CATALOG_CACHE_TTL_MS` (default 5000 ms) as the
enforced staleness bound, and an `INCR` of the version after a write commits and
before the response — so the next read on the writing worker misses, and every
other worker sees the new version at once. A production boot always has Redis; a
dev/test process without `REDIS_URL` reads straight from PostgreSQL. The customer CSV export (`all=1`) is deliberately an explicit,
single-request path, not a login/bootstrap path.

### Warranty coverage endpoints

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/warranties/vendor` | GET | Suppliers Warranty page: `status`, `query`, `category`, `startFrom`, `startTo`, `branchId`, `page`, `pageSize`; defaults to **all** statuses and returns the stored exact expiry, the server-computed `warrantyState`/`daysRemaining` and the all-status KPI counts. `all=1` returns every filtered row (CSV export) in the same envelope |
| `/api/warranties/seller` | GET | Sellers Warranty page with the same filters, `all=1` export shape and envelope, over the promise given to the customer |
| `/api/warranties/:id` | PATCH | Corrects one coverage period: validates the start/end pair, supersedes the current row (history stays) and writes an audit entry; requires `warranty-edit`. Branch scope is resolved from the session, never the query string |

### `GET /api/bootstrap` refuses honestly when it cannot scope to a fiscal year

The payload is scoped to one fiscal year, and an unusable fiscal-year master is a
configuration problem — never a database outage:

| Situation | Status | Signal |
| :--- | :--- | :--- |
| explicit `?fiscalYearId=` naming a year that does not exist | **400** | `fiscalYearNotFound: true`, the id echoed back |
| `fiscal_years` is empty | **409** | `noCurrentFiscalYear: true`, "No fiscal year is configured…" |
| rows exist but none is flagged `is_current` | **409** | `noCurrentFiscalYear: true`, "No fiscal year is flagged as current…" |
| the connection genuinely failed | **503** | database-unavailable message |

It never falls back to a different year (that would serve a view nobody asked for)
and never answers an unscoped 200 (every-year figures in an accounting system are
silently wrong numbers). The client renders 400/409 refusals through
`client/src/components/common/BootstrapBlockedBanner.tsx`. A 503 is the one case
that reaches `DatabaseSetupBanner`, which now shows the server's reason and the
setup steps only after a request has actually failed — the initial "not known
yet" state no longer claims the database is offline. Proof:
`tests/bootstrapFiscalYearHonesty.test.ts` (four fiscal-year states over real
HTTP against a database built from `schema.sql` alone).

### Request parameters (all optional)

| Parameter | Meaning |
| :--- | :--- |
| `page`, `pageSize` | 1-indexed page and page size (clamped to 1–500). Omit `page` to get the legacy full-array response. |
| `query` | Free-text search — covers document/reference numbers, names, remarks, and the JSONB `items` blob. |
| `branchId` | Branch filter (scoped reads are enforced server-side per role). |
| `status` / `paymentStatus` | Register-specific status filter. |
| `dateFromAD`, `dateToAD` | Inclusive AD date bounds (`YYYY-MM-DD`) on the register's date column. |
| `all=1` | Return **every** filtered row (used by CSV export). |

### Response envelope (paged mode)

```json
{
  "data": [ ...rows for this page... ],
  "page": 1,
  "pageSize": 20,
  "totalItems": 1234,
  "statusCounts": { "IN_STOCK": 7, "DAMAGED": 2 },
  "pendingValue": 141250,
  "receivedValue": 0,
  "sums": { "taxable": 197500, "vat": 25675, "grand": 223175, "unpaid": 147750 }
}
```

- `statusCounts` powers the register's KPI cards; `pendingValue`/`receivedValue`
  (purchase orders) and `sums` (purchase invoices) are SQL aggregates over the
  **full filtered set**, so metrics stay exact even when one page is displayed.
- Omitting `page` returns the legacy plain array, so an older caller keeps
  working unchanged. Slices still carried as deferred hydration (for example
  the FY closing wizard's documents) arrive through
  `GET /api/bootstrap/local?key=<slice>`, the same endpoint the targeted SSE
  refresh uses — never through the bootstrap payload itself. The movement
  ledger and Dashboard read their own `/api/transaction-logs` window.
- New SQL for these endpoints lives in the repo layer (`server/src/models/*.repo.ts`);
  controllers only assemble the envelope. Filters are validated (date format,
  page clamping) before they reach SQL.

---

## ⚡ Targeted Real-Time Refresh

Every mutation broadcast carries a `domain` tag (resolved in
`server/src/syncDomains.ts` from the audit module or the explicit event type,
e.g. `CREATE_PURCHASE_ORDER` → `PROCUREMENT`, `STOCK_UPDATED` → `STOCK`).

On a known domain the client re-fetches only the affected bootstrap slice(s)
through `GET /api/bootstrap/local?key=<slice>[&branchId=…][&fiscalYearId=…]`,
which returns `{ dataVersion, <slice>: rows }` — company-wide slices are served
from the runtime caches, branch/fiscal-year-scoped slices re-run the same
operational-data query as the full bootstrap. Unknown domains, mixed event
bursts, and slice-fetch failures fall back to the full bootstrap, so the UI can
never be left stale.

Two rules make that contract true rather than approximately true
(`docs/audit-2026-11-28.md`, C1 and H3):

- **An event is only published after its transaction commits.**
  `server/src/db/afterCommit.ts` keeps a request-scoped queue
  (`AsyncLocalStorage`), `withTransaction` drains it after `COMMIT` and discards
  it on any error, and `logAuditEvent` registers its broadcasts and its audit
  mirror through it. A slice refresh therefore always reads a database that
  already contains the change, and a rolled-back write announces nothing.
- **`dataVersion` strictly increases.** It is `Math.max(now, previous + 1)`, not
  a bare `Date.now()`, because the client refreshes only on a *greater* version:
  two mutations in the same millisecond used to produce one refresh.

The mapping is pinned by unit tests (`tests/syncDomains.test.ts`): a new audit
module without a domain mapping fails the suite instead of silently degrading
to full-bootstrap refreshes.

### 🛡️ Paged-Register Refresh Keys & Source Guards

Six registers fetch their own server-paged rows, so bootstrap-slice refreshes
alone cannot cover them: **Serial Log**, **Purchase Orders**, **Purchase
Invoices**, the **Consumables Issue register** (inside StockOperations), the
shared **Returns Register** (purchase + sales returns) and **Sales Invoices**.
`DOMAIN_REGISTER_KEYS` (`client/src/utils/registerRefreshDomains.ts`) maps each
domain to the register counters whose current paged fetch must re-run (e.g.
`PROCUREMENT → serialLog, purchaseOrders, purchaseInvoices, returnsRegister`);
the header Refresh button and the unknown/mixed-burst fallback bump all six
(`bumpAllRegisterRefresh`), and the burst → refresh-plan decision lives in the
unit-testable `SseDomainBurst` class.

`tests/registerRefreshDomains.test.ts` guards the whole chain by reading the
real sources, so an unwired new fetch fails the suite instead of shipping:

- **Registers pinned** — each self-fetching register's exact `api.*` surface,
  the effect deps carrying its refresh key, and *every* App.tsx render site
  passing its counter (2 PurchaseOrders, 2 PurchaseInvoices, 1
  SerialLogRegister, 11 StockOperations, 4 ReturnsRegister, 2 SalesInvoices).
  A newly added unwired mount fails.
- **All 132 feature screens pinned** — a coverage table asserts every screen
  under `client/src/features` exists in `SCREEN_SURFACE_PINS` with its exact
  server-call surface (`api.*` methods **and** named `services/api` imports —
  a bare `api.*` scan misses a named helper), so a fetch added by any mechanism must be
  pinned deliberately.
- **Tripwires** — raw `fetch`/`axios`/`EventSource` are banned in every
  screen; no hardcoded BS date literal may appear in `server/src` **or**
  `client/src` (a fixed date is wrong on every day but one, and the client copy
  of it reached stored BS columns — `tests/bs_date.guard.test.ts` scans both
  trees, with an empty client allowlist); a `pageSize:` request key may appear **only** in the six wired
  registers, and the 11 mount/selection self-fetch screens (ledgers, BS
  calendars, Category/Uom/Locations, doc numbering, FinanceDashboard) are
  pinned as whole-list and register-unwired **by design** — with the keep-mounted tab container
  (components/common/KeepMounted.tsx) they no longer remount on a tab
  switch either: each self-fetching screen fetches on its FIRST activation
  and then stays mounted, and all 11 opt in to a refetch on every tab
  re-activation via `useActivationKey(tabKey)` in their fetch effect's deps
  (pinned by the MOUNT_REFETCH_ACTIVATION_TABS guard). The container also
  memoises each tab's element (A1, `utils/screenElementMemo.ts`): when a root
  render leaves a screen's inputs unchanged, React receives the same element
  object and skips that screen — measured at 40 → 10 screen renders for ten
  keystrokes with four tabs open (tests/keepMountedRenderCount.test.ts).
  The shell's own UI state — sidebar, barcode/search overlays, notification
  panel, profile modal, dismissed ids and the keyboard shortcuts that open them —
  lives in `components/layout/AppShell.tsx`, not the root (A2): App hands it the
  workspace `<main>` and the bootstrap banners as elements, so a shell state
  change re-renders the shell and leaves the tab tree untouched — measured at
  1 workspace render for every shell interaction (tests/appShellRenderCount.test.ts).
- **Counts stay honest** — `npm test` ends with a docs-count gate
  (`scripts/docsTestCounts.ts`): every current-state test-count claim in this
  README, handoff.md and SESSION_NOTES.md must equal the run's real suite
  size; historical per-arc records are exempt by design. Screen tallies
  quoted in the docs are pinned the same way by a live check in the
  feature-screen coverage test.

---

## 🧱 Architecture Notes

- **API client**: split into per-domain modules under `client/src/services/api/`
  (`http`, `auth`, `bootstrap`, `inventory`, `procurement`, `finance`, `admin`,
  `sync`) and assembled by a barrel that preserves the original `api` object —
  feature work no longer funnels through a single file.
- **Reversal transactions**: damage and consumable-issue reversals restore
  stock, cancel damage records, and insert reversal ledger rows in **set-based
  batch statements** (unnest-driven), keeping the transaction span constant
  regardless of line-item count instead of holding a pooled connection through
  per-item loops.
- **Runtime state**: shared state lives in `server/src/state/runtimeState.ts` as ESM live
  bindings (module-level mirrors of business tables hydrated from PostgreSQL at boot and
  refreshed after every committed write) that serve as read caches and the PostgreSQL-down
  fallback. `app.ts` is a slim composition root + facade over the extracted modules
  (boot, SSE, transactions, audit, doc numbering, permissions core). The full audit —
  which mirrors are load-bearing guards vs. pure caches vs. vestigial, and the
  safe order for retiring them — is documented in
  [`docs/mirror-audit.md`](docs/mirror-audit.md).
- **Post-commit side effects**: a transaction's external effects (SSE
  broadcasts, the in-process audit mirror) are queued in
  `server/src/db/afterCommit.ts` and run only after `COMMIT`; a rollback
  discards them. `withTransaction` opens one queue per attempt, so a deadlock
  replay cannot re-announce work the aborted attempt never committed.
- **Permission caches fan out like the reference caches**: the matrix, the
  per-user overrides and the permission-set grants announce their writes on the
  shared bus under the reserved cache name `permissions`
  (`server/src/state/cacheInvalidation.ts`), and every worker re-reads all three
  tables together. Without this, `requirePermission` enforced whichever worker
  the load balancer happened to pick.
- **Stock reads fail closed**: `GET /api/stock` answers `503 DB_UNAVAILABLE` when
  the live read fails on a PostgreSQL-connected server instead of serving the
  boot-time projection, because the gates downstream decide on those numbers.
  The mirror is the register only in demo mode.
- **Stock cannot go negative at the database level**: `inventory_stock` carries
  `CHECK (quantity_on_hand >= 0)` (`inventory_stock_qoh_nonnegative`, migration
  `0063`), so a path that forgets its own `WHERE … >= qty` guard is refused
  rather than silently writing `-1`.
- **Port binding**: `PORT` is validated as a positive integer; ambient
  `PORT=0` or empty values fall back to 3000 instead of binding an ephemeral
  port.
- **Excel I/O (exceljs)**: the vulnerable `xlsx` package is replaced by
  `exceljs` behind `client/src/utils/excel.ts` (`readFirstSheetRows` /
  `buildTemplateWorkbook`), which preserves xlsx's exact string-normalization
  contract (empty cells → `''`, numbers as full-precision strings) so parsers
  need no logic changes. `npm audit` is clean (0 vulnerabilities).
- **Bundle chunking**: production chunks are split by `manualChunks` —
  `vendor-react`, `vendor-icons` (lucide), and `vendor-excel` (exceljs, lazy-loaded
  with the BS calendar utility so the ~270 kB gz library downloads only on first
  use). Rarely-used screens use `React.lazy` + `Suspense`.
- **CI gates** (`.github/workflows/ci.yml`, on every push/PR): typecheck →
  full 3620-test suite against PostgreSQL 18 **and Redis 7** service containers
  (zero DB or Redis skips; the two unconditional skips are Windows-only
  real-signal checks, which CI runs, and the live-drain check runs under
  `LIVE_DRAIN_REQUIRE_REAL_SIGNAL=1` so its preconditions cannot silently skip it) →
  no-inline-SQL guard → no-raw-dialogs guard → production build (`vite build` +
  server bundle) → startup bundle-size budget → production boot-timing gate
  (headless Chrome: the splash must cover the lazy fallback and shell spinner on a
  cold reload, and a warm reload must paint cached bootstrap without the spinner)
  → `npm audit --omit=dev` (fails on any production-dependency advisory).
  A separate `docker-build` job builds the `Dockerfile` a release uses and
  boots the image against the same service containers; it passes only when
  `/api/health` answers, so a base tag that disappeared or a `COPY` of a path
  that moved fails on the push instead of at a deploy.
  A `static-checks-windows` job runs the typecheck and the source guards on
  `windows-latest`, and `check:secrets` refuses a tracked file that holds a
  credential-shaped string (a PEM key block or a provider token).
- **CI failures report themselves**: the suite runs against a database created
  from `scripts/schema.sql` alone, so each suite provisions the reference data it
  needs (`tests/fixtures/referenceData.ts`); a failing run prints a GitHub
  `::error` annotation per failing test plus a job-summary table
  (`scripts/ciTestAnnotations.ts`), so a red build is readable from the run page
  without downloading the job log.
- **HTTP security**: helmet headers on every response, JSON body limit with 413 passthrough
  (the central error handler forwards body-parser's 4xx status), and the auth chain is
  `authenticateUser → public-route bypass → requireSseAuth (sync routes) → requireAuth →
  requirePostgres → fiscal-lock → role gate → branch scope → per-route permission matrix`.

---

## 📄 License

This project is licensed under the MIT License.
