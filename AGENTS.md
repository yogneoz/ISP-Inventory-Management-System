# Project rules for agents

## The mobile-support rule (standing)

Every change to a route, table or field that a mobile client or an external
partner consumes ships **in the same commit** with:

1. **the contract document update** — `docs/contracts/mobile-v1.md` or
   `docs/contracts/partner-v1.md`;
2. **the fixture** — the request/response example the client is coded against;
3. **the contract test** — a test that fails when the shape drifts.

A behaviour change that leaves one of those behind is an incomplete change, not
a follow-up: the phone and the portal are outside this repository, so their
compatibility cannot be fixed later by editing a screen here.

Surfaces this applies to:

- `/api/v1/*` — the mobile clients (see `server/src/routes/mobile.routes.ts`):
  the in-tree `mobile-expo/` app (Expo / React Native) and the Android/Kotlin
  client, which is built outside this repository;
- `/api/partner/v1/*` — the subscription portal and any future partner
  (`server/src/routes/partner.routes.ts`, gated by an API key bound to an
  `integration_partners` row).

## Ownership boundary

The portal owns subscriptions; this ERP owns receivables, stock and HR. Do not
create a second writer for a number either side already owns:

- a subscription period becomes a **service invoice** (`service_invoices` +
  `postJournal`). Never a `sales_invoices` row: that path deducts branch stock
  per line and refuses the document when stock is absent.
- partner stock consumption decrements `inventory_stock` through the guarded
  UPDATE and records a CONFLICT row when there is not enough — it never goes
  negative and never silently drops.
- HR leaves the building only through the outbox allowlist in
  `queueHrSnapshot` (identity and org; no salary, PAN or bank).

## Repo conventions that are enforced by guards

- All SQL lives in `server/src/models/*.repo.ts` (`npm run check:no-inline-sql`).
- Every `logAuditEvent` is awaited (`npm run check:audit-await`).
- Mutations against partitioned tables name a branch or a row key
  (`npm run check:branch-predicates`).
- No `confirm()`/`alert()` in the client (`npm run check:no-raw-dialogs`).
- Every bare import names a package its own `package.json` declares
  (`npm run check:imports-declared`). A package that resolves only because npm
  hoisted it into `node_modules` is not a dependency; declare it with a version
  you can justify.
- No two test files that reach the database assign the same generated business
  key to a UNIQUE column (`npm run check:test-fixtures`). A shard runs its files
  in parallel against one database, so a shared `ONT-1` fails on a constraint in
  a file nobody changed. Reference data and SQLSTATEs are out of scope by shape.
- Every `overrides` entry is a record in `handoff.md` §15.11a
  (`npm run check:overrides`): consumer, advisory, pinned version, and the
  condition that removes it. The guard also proves the pin still changes what
  resolves, so an inert pin may not call itself a fix, and it fails a row whose
  last-reviewed date is more than 180 days old.
- The Node version is one version (`npm run check:toolchain`): `.nvmrc`,
  `engines.node`, every `FROM node:` tag in the `Dockerfile` and every
  `node-version:` in `.github/workflows/*.yml` name the same major, and the
  Docker tag carries a patch number. Move them in one commit.
- Every registered `/api/v1/*` and `/api/partner/v1/*` route, and every field its
  doc lists, must still exist (`npm run check:contract-parity`). Add a route
  without a line in `docs/contracts/` and CI fails.
- No tracked file carries a credential-shaped string (`npm run check:secrets`).
  A test vector needs a named entry in `KNOWN_SAFE` in
  `scripts/check_secrets.ts` with the reason, and a real key needs rotation.
- `static-checks-windows` must pass before `main` moves: the typecheck and the
  source guards on `windows-latest`, no database. Ruleset 29083878 makes it a
  required check on `main` beside `static-checks`, `mobile-expo`,
  `docker-build`, `build-and-boot-timing`, the six `test-suite` shards and
  `docs-count-gate`. A drive letter, a backslash or a CRLF assumption breaks
  there and nowhere else, so a red Windows job is a real defect in the change.
- Migrations are immutable once recorded; mirror every table in `scripts/schema.sql`
  so `npm run verify:fresh-install` stays identical.
- `npm run ci:local` runs the same steps as `.github/workflows/ci.yml`
  (`npm run check:ci-parity`). A step added to the workflow and not to the
  runner is a gate every local run skips; a step that cannot run locally goes in
  `CI_ONLY_JOBS` or `CI_ONLY_STEPS` with its reason.
- Every test file needs its measured duration in `scripts/testDurations.json`
  (`npm run test:durations`, then `npm run shards:build`); `npm run
  check:shard-plan` fails on a new test file the plan has never seen. A monthly
  job (`npm run check:shard-drift`) fails when the table is more than 90 days
  old or the shards are more than 1.5x apart.
- When tests are added, move the docs-count pins (README, handoff.md,
  SESSION_NOTES.md) in the same commit; the gate runs at the end of `npm test`.

## Database invariants (`scripts/schema.sql`)

`dbBoot.ts` applies `scripts/schema.sql` on every boot, so every statement in it
must be idempotent (`IF NOT EXISTS`, guarded `DO $$` blocks) and any `CHECK`
rewrite must be a superset of the values already stored.

- **Partitioned tables and pruning.** These are monthly `RANGE` partitions
  (`<table>_YYYYMM`, plus a `_default` that stays empty): `gl_journals` and
  `gl_journal_lines` on `journal_date_ad`, `gl_subledger_entries` on
  `entry_date_ad`, `sales_invoices` on `invoice_date_ad`, `stock_operations` on
  `date_ad`, `serial_log` on `created_at`, `audit_logs` and `transaction_logs`
  on `timestamp_ad`. Carry the partition key in `JOIN` and `WHERE` so the
  planner prunes, and provision the target month before writing
  (`npm run check:partitions` fails once a `_default` partition holds rows).
  Never aggregate a partitioned child across all time without date bounds or a
  lateral join scoped to the page being returned.
- **Global identity on partitioned tables.** A single-column `UNIQUE` or a direct
  foreign key cannot span partitions. Route global uniqueness through
  `document_identity_registry` (`enforce_document_identity()`), and journal
  identity through `gl_journals_registry` / `gl_journal_line_registry`.
- **Append-only ledgers.** `gl_journals`, `gl_journal_lines`,
  `gl_subledger_entries`, `audit_logs`, `fiscal_year_balances` and
  `api_key_audit_logs` carry append-only triggers: never `UPDATE` or `DELETE` a
  posted row. Correct a posting with a linked reversal journal
  (`gl_journals.reversal_of_id`). Never write `branch_stock_balances`,
  `gl_period_balances` or `gl_party_period_balances` directly — triggers on the
  stock and journal tables maintain them.
- **Heavy columns and search.** Never `SELECT *`, and never fetch `BYTEA` or
  base64 `TEXT` payloads (`hr_recruitment_candidates.resume_content`,
  `hr_employee_documents.content`, `field_work_order_evidence.data_base64`,
  `employees.profile_photo`) in list or metadata queries. The generated
  `search_text` columns (purchase invoices/orders/returns, sales returns,
  shipments, stock operations) are queried with a lower-cased `LIKE` so their
  `gin_trgm_ops` indexes are used; index every new foreign key.
- **Dual dates and audit vocabulary.** With `company_profile.dual_date_enabled`
  (the default), pair every stored business date `*_ad` with the server-derived
  BS date `*_bs` from `bs_day_records`; `employees` master dates stay AD-only. A
  new `logAuditEvent` module has to be added to `audit_logs_module_check`, which
  `schema.sql` recreates by `ALTER`.

## Skill routing

Load the relevant installed skill **before** writing or modifying code in its
domain:

- **PostgreSQL and repositories (`supabase-postgres-best-practices`):** load
  before touching `scripts/schema.sql`, `scripts/migrations/*` or
  `server/src/models/*.repo.ts`. Apply its indexing, query-plan, lock-free
  migration and PgBouncer pooling rules. **Ignore every Row-Level Security and
  `auth.uid()` rule** — there is no RLS in this schema. Authorization is enforced
  in Express through `permission_matrix`, `user_permission_overrides` and
  branch-scoped `WHERE` clauses.
- **Backend, API and security (`nodejs-backend-patterns`,
  `api-design-principles`, `security-review`):** keep routes thin, validate all
  inputs, enforce branch isolation on every query, and run `security-review` on
  auth, RBAC, partner API and payment changes.
- **Frontend and TypeScript (`vercel-composition-patterns`,
  `tailwind-design-system`, `typescript-advanced-types`,
  `web-design-guidelines`, `performance`):** build strictly for the Vite +
  React 19 SPA. Never introduce Next.js App Router or React Server Component
  patterns.
- **Mobile (`vercel-react-native-skills`):** use only when working on the
  `mobile-expo/` screens or a native module.
- **Engineering workflow:** `brainstorming` then `writing-plans` then
  `executing-plans` for multi-step features; `test-driven-development` and
  `systematic-debugging` for implementation and bugfixes; `agent-browser` for
  UI/E2E verification; `improve-codebase-architecture` for structural reviews;
  `documentation-writer` for docs; `verification-before-completion` before
  claiming work is done; `git-commit` when asked to commit.

## Local verification policy

**Hardware constraint.** Local development runs on a 2-core / 4-thread host
(Intel Core i3-4160, 16 GB RAM) under WSL2. Do not run the full six-shard
`npm run ci:local` or `npm run test:durations` locally unless the user asks for
it: the run saturates the CPU and swap for about 30 minutes.

**Default local verification before a pull request (the fast path).** Verify
only these, on the tree you are about to push:

1. `npx tsc --noEmit`.
2. The fast static guards: `npm run ci:local -- --only static-checks` — the CI
   `static-checks` job's steps without any database work — and
   `npm run check:ci-parity`. When client files change, add `npm run build` and
   then `npm run check:bundle-budget`.
3. Only the test files that cover the changed modules:
   `node --import tsx --test tests/<relevant>.test.ts`, with the test database
   URL the repo's isolation guard expects. Add a revert proof when the change
   adds behaviour: turn the rule off, watch the new assertion fail, turn it back
   on. `scripts/run_tests.mjs` takes a shard, not a file list, so a targeted run
   goes through `tsx --test` directly.

**Full suite.** Leave the six `test-suite` shards and `static-checks-windows` to
GitHub Actions on the pull request. A pull request is done when all 14 checks
pass (`restore-drill` may report `skipped`). Fix a red shard from its failing
test and re-run that check; do not push the whole suite through this host to
reproduce it.

## Running things here

- Development database for this workstation lives in WSL
  (`wsl.exe -d Ubuntu-24.04 -u root -- bash -lc 'pg_isready -h 127.0.0.1'`), and
  `localhost` resolves to IPv6 on Windows, so scripts that must reach it from
  Windows rewrite the host to the distro address.
- No JDK or Android SDK is installed: the Kotlin app cannot be compiled here.
  Server-side contract tests prove the wire shape; the app is built in Android
  Studio. The client that does run here is `mobile-expo/` (`npx expo start
  --lan` in that folder, Node only).
