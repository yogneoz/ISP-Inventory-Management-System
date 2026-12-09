# ERP invariant review — what is most at risk

**Date:** 2026-11-29 · **Status:** R1 is implemented (`c74afa2`): `PERIOD_FOR_SHARE_SQL` used only by `ensureOpenPeriod`, plus `tests/periodCloseRace.concurrency.test.ts`; deleting `FOR SHARE OF p` turns that suite red on the blocking assertion. R2 is implemented too (`permission_epoch` + `tests/permissionEpochResync.test.ts`); neutralising the resync fails 3 of its 4 cases. R3 is implemented (`6dd7cd7`): `restore_checks.sql` asserts control-account and period-balance agreement, both consumers fail naming the account or the period, `--boot` starts the real server against the restored database, and a weekly job runs the drill; neutralising the control assertion fails its new test case. R4 is implemented (`db473e0`): one test posts every document kind on one throwaway database and requires all ten control accounts to agree company-wide and per branch, and `npm run check:control-agreement` runs the same rule in `build-and-boot-timing` and the weekly restore drill; neutralising the verdict fails the drift case, and skipping the per-branch scopes fails both. **Scope:** `docs/audit-2026-11-28.md`, `docs/accounting-module-review.md`, `docs/architecture-backlog.md` read against the actual server code. **No code changed.**

## Method and limits

I read the three documents in full, then went to the code each relevant claim points at: `accounting.service.ts` (`postJournal`, `ensureOpenPeriod`, `setPeriodStatus`), `accounting.repo.ts` (the fiscal-year and period SQL), `recurringClose.service.ts` (period close/reopen), `accountingClosing.service.ts` (fiscal-year close), `state/cacheInvalidation.ts` and `state/sharedStore.ts` (permission fanout), and `scripts/check_restore_drill.mjs` / `restore_verify.mjs` / `restore_checks.sql` (restore drill).

Every `file:line` below was re-opened against the working tree at commit `9593b6f` on 2026-11-29, and each one is listed again in the citation audit at the end of this document. Four citations were wrong or wider than the code supports when this was first written; they are corrected here.

What this is **not**: I ran no query against your database, measured no contention, and changed nothing. Every "today" statement below is a statement about code I read, with the file and line. Where I say a race is open, I mean the lock is absent in the source — I have not observed it happen.

The 2026-11-28 audit is a strong document and it closed three real criticals. This review is about what is **left** after it, ranked by what it would cost you if it fired in production.

## The ranking

| # | Invariant | State today | Why it ranks here |
|---|---|---|---|
| **R1** | A posting never lands inside a period reported closed | **Open when this was written, fixed the same day** — see the status note above | Runs 12× a year, not once; breaks the close's own attestation; invisible afterwards because the ledger is append-only |
| **R2** | Every worker enforces the committed RBAC answer | **Fixed for delivery and for loss** — the committed epoch is re-checked every second | Authorization, silent, unbounded duration; only visible if you compare two workers |
| **R3** | A restore produces a system whose *domain* invariants hold | **Fixed** — the restore is checked against the invariants, booted for real, and drilled weekly | A wrong-but-consistent source passes every check |
| **R4** | A control account always equals the sum of its subledger | **Fixed** — every posting kind is proved on one database, and the guard runs in CI and weekly | Enforced at write already; what was missing was the cross-path proof and a signal, and a later posting pipeline is exactly what they catch |

---

## R1 — Period close can commit between a posting's read and its insert

**The invariant.** Once `gl_periods.status = 'CLOSED'` for a period, no journal may appear in that period afterwards. A month-end close is an attestation: "these are the numbers for July." A journal that lands afterwards makes the attestation false, and because `trg_gl_journals_append_only` forbids rewriting history, it stays false.

**What the code does today.**

- The fiscal-year version of this race **was fixed** (audit C3): `FISCAL_YEAR_BOUNDS_SQL` ends in `FOR SHARE` (`server/src/models/accounting.repo.ts:1587-1595`, the `FOR SHARE` clause being line 1595; the code comment above it at 1571-1585 describes the race it closes), and `ensureOpenPeriod` refuses a closed year (`accounting.service.ts:325`).
- The period version **has neither half**:
  - `PERIOD_BY_KEY_SQL` is a plain `SELECT` — no `FOR SHARE` (`accounting.repo.ts:647-649`).
  - `ensureOpenPeriod` reads that row and checks `period.status !== 'OPEN'` (`accounting.service.ts:332` reads the row, `:352` decides on it), then returns; `postJournal` inserts the journal and lines after it (`accounting.service.ts:1011` onwards).
  - The close is `UPDATE gl_periods SET status = …` via `PERIOD_SET_STATUS_SQL` (`accounting.repo.ts:666`), called by `setPeriodStatus` (`accounting.service.ts:389`) which itself reads the row plainly first, from `closePeriodWithChecklist` (`recurringClose.service.ts:679`).
  - No advisory lock is shared between a posting and a close. The three that exist — `OPENING_BALANCE_LOCK_SQL`, `YEAR_END_CLOSE_LOCK_SQL`, `DEPRECIATION_RUN_LOCK_SQL` — do not cover it (`accounting.repo.ts:536` depreciation, `:697` opening balance, `:728` year-end close).
  - Nothing at the database level enforces it either: `gl_journals` has append-only and registry-sync triggers, but no trigger or constraint that refuses a journal whose period is closed (`scripts/schema.sql:5126-5128` is append-only protection, `5488-5490` is registry sync; neither reads `gl_periods`).

**Why the foreign key does not save you.** `gl_journals.period_id` is `NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT` (`scripts/schema.sql:2238`), so inserting a journal does take a lock on the period row — but a `FOR KEY SHARE`, and the close's `UPDATE` changes only non-key columns (`status`, `closed_at`, `closed_by`, `updated_at`), which takes `FOR NO KEY UPDATE`. Those two modes do not conflict, so the FK orders nothing here. It is the same reason the fiscal-year fix needed an explicit `FOR SHARE` on top of its own foreign key (`accounting.repo.ts:1571-1585`).

**The failure scenario.** An accountant closes July on the 1st of August while a sales invoice is in flight. The posting has already read July as `OPEN`; the close checks the checklist, computes `inventoryCloseDifference` — the "inventory valuation equals the INVENTORY control" attestation (`recurringClose.service.ts:670-678`) — and flips the status. The posting then inserts its journal. Outcome: July is closed and carries a journal no one saw, the close's inventory attestation is false at the moment it was recorded, and any period figure a user re-opens later disagrees with what the close reported. Reopening and re-closing does not repair it: the checklist tasks are already `DONE`, and there is nothing that compares "journals in this period dated after `closed_at`" against anything.

**Why it stays silent.** No report reads `closed_at` against `journal.created_at`. The trial balance simply includes the late journal, so the numbers look plausible; only an auditor comparing the close certificate to the ledger would see it.

**The smallest test that exposes it.** Copy the harness of `tests/fiscalCloseRace.concurrency.test.ts` — it already owns a throwaway database and the parking trick (a fourth connection holds the document-sequence row the posting claims next, which parks the posting *inside* `postJournal`, after `ensureOpenPeriod` and before the journal write). Then: parked posting + `closePeriodWithChecklist` on a second connection, with a `lock_timeout` on the close. Assert the close **must block** (SQLSTATE `55P03`) and that the year/period is still open when the posting commits. On today's code the close returns immediately and the test is red — that is the point. A second assertion covers the ordered case: after the close commits, the next posting must be refused `409` (this half already works and is worth pinning).

**Fix shape (not implemented).** A `PERIOD_FOR_SHARE_SQL` used by `ensureOpenPeriod` only, ending in `FOR SHARE` — the same one-word change that fixed C3, on the row that matters monthly. Two details: read-only listings must keep the unlocked `PERIOD_BY_KEY_SQL`, and both paths must take locks in the same order (year, then period) or a close and a posting can deadlock each other instead of serialising.

**Implemented (2026-11-29, `c74afa2`).** `PERIOD_FOR_SHARE_SQL` is `PERIOD_BY_KEY_SQL` with `FOR SHARE OF p`, and `ensureOpenPeriod` is its only caller; the read-only paths keep the unlocked constant. The proof parks a real posting inside `postJournal` on its document-sequence row and requires the real `closePeriodWithChecklist` to block on it (`55P03`) with the period open, then pins the close-first `409` and the reopen. Removing the lock clause fails it on exactly that assertion.

**Cost.** Small — one SQL constant, one call site, plus the concurrency test. It is the cheapest high-severity item in this document.

---

## R2 — A worker that misses one Redis message enforces stale permissions until it restarts

**The invariant.** Whatever the committed `permission_matrix` / overrides / set-grants say, that is what `requirePermission` decides — on every worker.

**What the code does today.** C2 fixed the *live* path properly and proved it across two OS processes: setters announce through `cacheWriteHook`, `cacheInvalidation.ts` publishes `{ name, origin }`, and every other worker re-reads all three tables together and bumps its version (`cacheInvalidation.ts` — `reloadPermissionCaches`, `handleInvalidation`). What was not addressed is **delivery loss**:

- The transport is Redis pub/sub, which has no replay and no persistence. `RedisSharedStore`'s subscriber is `this.command.duplicate()` with only an `'error'` logger (`sharedStore.ts:220-225`; the constructor duplicates the client and registers only `'error'` loggers, `connect()` at `:227-231` does no resubscribe bookkeeping). The client is node-redis (`createClient({ url })`), which re-subscribes its channels on reconnect without any help from this code — and pub/sub replays nothing, so every message published during the gap is gone.
- Nothing re-reads the RBAC tables after a reconnect, on a timer, or on any request. `permissionsVersion` is a per-worker counter (audit M3, acknowledged), so it cannot detect divergence either.
- `reloadPermissionCaches` deliberately keeps the current grants if its re-read fails (`cacheInvalidation.ts`, the `catch` branch) — correct for a transient error, but it means there is no "I am possibly stale" state anywhere.

**The failure scenario.** Redis restarts during a maintenance window at 03:00 and comes back in seconds. At 03:01 an admin revokes `gl-manage` from a role; the write commits, the announcement is published to the new Redis, worker A applies it. Worker B's subscriber had not finished re-subscribing (or was mid-restart), so it applies nothing and keeps the pre-03:00 matrix. From then on, the revoked grant keeps working on every request the load balancer routes to B — indefinitely, until B restarts. Two workers now disagree about authorization and nothing in the system notices.

**Why it stays silent.** Both workers answer 200. The audit trail records the revocation, so a post-mortem can prove the grant *was* removed; nothing shows it was still being honoured.

**The smallest test that exposes it.** `tests/referenceCacheInvalidation.test.ts` already wires two subscribers on one in-memory store. Add the reconnect case: start the subscriber, publish a matrix change (assert applied), then simulate a drop — clear the listener without replay — publish a second change, re-attach, and assert the local binding equals the committed state. Today it does not: the second change never arrives. That test is the negative control; the fix's own test is the same file asserting that a **fresh subscriber** reads the committed state before serving.

**Fix shape (not implemented).** A DB-side monotonic `permissions_epoch` (one row, bumped in the same transaction as the write) plus a check on the enforcement path or a short poll — reload when the local epoch is behind. Cheaper variant: on subscriber `ready`, re-run `reloadPermissionCaches` once, which closes the reconnect gap without adding a per-request read. The epoch is the only version that also survives a missed message with no reconnect.

**Implemented.** `permission_epoch` is one row (`scripts/schema.sql` section 30d, migration `0074_permission_epoch.sql`) that statement-level triggers on `permission_matrix`, `user_permission_overrides`, `permission_set_grants` and `permission_set_members` bump inside the writer's own transaction, so a rolled-back write cannot move it. `reconcilePermissionEpoch()` reads that epoch before the three tables and reloads when it is ahead of what this worker applied; `startReferenceCacheInvalidation` polls it once a second, deliberately without a boot-time seed read (a read there sits after the hydration and could mark a write committed in between as already applied). `tests/permissionEpochResync.test.ts` runs the real `persistPermissionMatrix` with no announcement — the lost message — asserts the worker is still enforcing the old answer, then shows the epoch check flipping it; the poll case needs no message and no reconnect. Neutralising the resync fails 3 of its 4 cases.

**Cost.** Medium — one small table (or a `system_flags` row), one bump, one comparison, one test.

---

## R3 — The restore drill proves the restore matches the backup, not that the data is right

**The invariant.** A restored system is one where the ERP can be trusted again: every journal balances, every control account equals its subledger, every period balance equals its journal lines, and the app boots and can post.

**What the code does today.** `scripts/check_restore_drill.mjs` creates a scratch database, restores the newest verified backup, and compares two things: every parent table's row count against the manifest, and one GL block computed by `scripts/restore_checks.sql` (debit, credit, per-journal imbalances, posted imbalances, a deterministic trial-balance checksum, net). `tests/restoreDrill.test.ts` drives it end to end with real `pg_dump`/`pg_restore`.

The GL block is good and it is genuine. The gaps are what it cannot see:

- **It compares to the source.** If the source is wrong-but-consistent — a control account that drifted months ago, a period whose balances no longer match its lines — the restore reproduces the drift exactly and passes. The drill proves fidelity, not correctness.
- **No subledger, no period-balance check.** `restore_checks.sql` reads `gl_journal_lines` only. Party subledger totals and `gl_period_balances` are not compared to anything.
- **The app is never booted against the restored database.** Nothing proves the restored schema is at a version the code can serve, that the permission matrix is populated, or that the first posting after restore succeeds. `verify:fresh-install` does that for an empty database; nothing does it for a restored one.
- **It is not on a schedule.** `.github/workflows/ci.yml:230` passes `--skip-backup-check` to `setup:pg`, i.e. CI avoids the backup path; the drill runs when someone runs it. An untested restore is a belief, and this one is tested only on demand.

**The failure scenario.** A drifted control account — say the AR control is 12,400 higher than the party subledger after an old manual adjustment — survives every backup since. The drill restores that backup, matches all row counts, matches the checksum (which is computed from the same wrong lines), and reports PASS. Six months later an auditor asks for the aging-to-control tie-out and it does not tie, and the only way back is to reconstruct which journal caused it.

**The smallest test that exposes it.** Two assertions added to `restore_checks.sql` (the drill and `restore_verify.mjs` both run that one file): for every control account, `sum(gl_subledger_entries)` vs the account balance; and per period, `sum(gl_journal_lines)` vs `gl_period_balances`. Then pin it in `tests/restoreDrill.test.ts` the way that file already pins the other checks: build a scratch database, corrupt exactly one subledger row, and assert the drill exits 1 naming the account. A check that has never failed is not known to work.

**Implemented** (`6dd7cd7`). All three parts of the fix shape shipped against the real scripts, not a parallel harness:

- **The checks** are in `scripts/restore_checks.sql`, appended to the one row both consumers already read. `control_mismatches` compares every `gl_accounts` row with `is_control = TRUE` against the sum of its `gl_subledger_entries`, using the rule the Control Account Agreement report already uses (POSTED journal lines on one side, the whole-history party subledger on the other); `period_mismatches` compares every `gl_period_balances` row against the POSTED lines of its own period, branch and account. Each check also returns the first offending `code`/period text, so a failure names the account or the period instead of only a count.
- **Both consumers fail on them.** `check_restore_drill.mjs` pushes a problem naming the account (`1 control account(s) disagree with their party subledger: 2140 gl=100.00 subledger=0.00`) and reports `domain {controlMismatches, periodMismatches, …}` in its JSON. `restore_verify.mjs` asserts both as zero rather than comparing them with the manifest — a manifest comparison would reproduce the backup's drift, which is the whole defect.
- **The boot step** is `--boot` in the drill: after the checks it spawns the real `server/index.ts` against the restored scratch database with `NODE_ENV=production`, waits up to 90 s for `GET /api/health` 200, then requires a non-empty `schema_migrations` ledger version and a non-empty `permission_matrix`. That is the `verify:fresh-install` shape applied to a restore. (It proves the restore is *serveable*; it does not post a document — no session or API key exists for a scratch copy, and the write path's own invariant is what R4's test covers.)
- **The schedule** is a weekly `restore-drill` job in `.github/workflows/ci.yml` (`schedule: cron '0 3 * * 1'`, plus `workflow_dispatch`): it seeds the demo database through `setup:pg`, takes a verified BAK-1 backup, and runs `node scripts/check_restore_drill.mjs --boot --json`. `tests/ciLocal.test.ts` lists it in `CI_ONLY_JOBS` with its reason (the local counterpart is `tests/restoreDrill.test.ts`, which drives the same script).

**The demo dataset had to give something up.** The first honest run of the control check failed on this repository's own seeded database: account 2140 carried 100.00 with no subledger because `scripts/seed/verificationDataset.ts` posted a *deliberate* party-less employee advance "so chart health and the control tie-out have something real to show" (documented in `docs/accounting-upgrade-rollout.md`). That is a state the R4 write path refuses to create, and an absolute control check cannot pass on it. The fixture was retired rather than the check weakened: the unlinked subledger row stays (chart health still has its example), `docs/accounting-upgrade-rollout.md` says so, and the two tests that pinned the difference now pin the tie-out (`tests/acc7DemoSeed.api.test.ts` asserts no control account drifts) or its financial effect (`tests/budgetAllocation.api.test.ts`: 559,700 → 559,800, finance centre 1,100 → 1,200).

**Proof, executed.** `tests/restoreDrill.test.ts` gained two cases. *A control account that disagrees with its subledger fails and names the account*: the drill restores the real backup with `--keep-scratch`, the test adds exactly one subledger row against a control account, `pg_dump`s that database, and the drill is asked about a source that matches itself perfectly — it exits 1, names the account code, and reports `periodMismatches 0` (the period model is untouched by a subledger-only corruption). Neutralising the assertion (`if (false && controlMismatches !== 0)`) makes exactly that case fail; restoring it is 8/8. *Boots the real server against the restored database and serves health* asserts `boot.ok`, `healthStatus 200`, `permissionRows 888` and a `0074_permission_epoch` ledger version.

The failure scenario in this section was then observed for real, not argued: before the fixture change, the drill on the seeded dev database reported **156/156 tables matched, checksum matched, and one control mismatch naming 2140**. After `npm run backup` + `npm run setup:pg -- --force` (172 journals, every published target matching), the drill reports `controlMismatches 0`, `periodMismatches 0` and passes.

**Cost.** Medium — SQL for the checks, more for the boot step. Realised: ~150 lines of SQL and drill, one boot helper, two test cases (the file went from 65 s to 165 s).

---

## R4 — Control-account agreement is enforced on write, but nothing proves it or watches it

**The invariant.** For every control account (AR, AP, payroll payables, TDS/SSF, employee advances and loans, lenders), the account balance equals the sum of its party subledger entries, at every point in time.

**What the code does today — and it is more than I expected.** The write path is genuinely closed:

- A journal line against a control account **must** name a subledger party, and the type must match the account's (`accounting.service.ts:961-975`).
- The party's subledger **book must exist and be active**, or the posting is refused with a message telling the user to create it (`accounting.service.ts:1005`, `:1169`).
- A manual cash/bank voucher is refused if it touches `AR_CONTROL`/`AP_CONTROL` directly, because a receipt with no invoice behind it disagrees by construction (`accounting.service.ts:1015-1028`).
- An account's `code`, `subledgerType` and `isControl` are immutable once created (`accounting.service.ts:738`), so chart repair cannot quietly turn a control account into an ordinary one.
- `postJournalLegs` funnels into the same `postJournal`, so there is no second path to bypass it (`accounting.service.ts:1315`; it builds the lines and returns `postJournal(client, { ...header, lines })` at `:1343`).

What is missing is not the guard — it is the **proof and the signal**: the agreement block exists only as a report (`CONTROL_AGREEMENT_ROWS_SQL`, `accounting.repo.ts:1603`, printed by `pdf.service.ts:1024`), the tests that mention control and subledger are per-module (`accounting.api`, `invoiceAccounting`, `payrollAccounting`, `accountingAging`, `subledgerMaster`…), and nothing asserts the invariant **across every posting type at once**, nor runs it as a scheduled check.

**The failure scenario.** It is a *future* path, not a current one. `docs/architecture-backlog.md` FD-1 records that fixed-asset postings bypass `accounting_outbox`; the next posting pipeline (or the asset outbox when it lands, or a new document type) posts through `postJournal` correctly but with a party that has no book for that branch, or the branch's book is archived mid-year for a period. Per-path tests keep passing because each tests its own path; the cross-type invariant is what catches it, and no test owns it.

**The smallest test that exposes it.** One test, one scratch branch: post one document of each kind (sales invoice, customer receipt, vendor bill, vendor payment, payroll run, depreciation, disposal, consumable issue, stock adjustment, opening balance), then assert for every control account `balance == sum(subledger)` and that total debits equal total credits, failing with the account code and the delta. That single test is the difference between "each path was tested" and "the invariant holds".

**Implemented (`db473e0`).** Two pieces, one rule. `tests/controlAgreement.test.ts` owns a throwaway database (seeded through the same chart, fiscal-year and BS-calendar fixtures the per-module suites use) and drives the real HTTP routes for every posting kind named above: an opening balance that brings AR onto the books with its customer party, a sales invoice, a customer receipt and its reversal, a vendor bill in a second branch, a vendor payment and its reversal, a payroll run, a fixed-asset acquisition, the depreciation run, the disposal, a stock adjustment and a consumable issue. It then asks `scripts/check_control_agreement.ts` for the answer — the same `CONTROL_AGREEMENT_ROWS_SQL` the Control Account Agreement report uses, imported rather than copied — company-wide and then once per branch, and asserts ten control accounts with zero mismatches, the exact balance each path should have left (AR 1,613 = opening 1,500 + sale 113, with the receipt reversed away; AP −1,130 in the other branch only; salary payable −3,950, TDS −500, SSF −550; the other five untouched), and equal total debits and credits per branch. The per-branch half is what a company-wide sum cannot give: the AR and AP figures sit in different branches, so a check that only summed them would pass with a branch swapped.

`npm run check:control-agreement` (`scripts/check_control_agreement.ts`) is the runtime signal. Its as-of date is `GREATEST(latest POSTED journal date, latest subledger entry date)` rather than `CURRENT_DATE`, so a future-dated journal is inside the window and midnight cannot change the answer; it prints one line per scope that agrees, or one line per drifted account naming the code, the branch and the delta, and exits 0 when every account agrees, 1 on drift, 2 when it cannot run. It is wired into `build-and-boot-timing` after `setup:pg` (that seeded database posts through every document path) and into the weekly `restore-drill` job before the backup is taken, so the rule is checked on the source of a backup and then again on its restore.

**Proof, executed.** The drift half is a real row, not a mock: the second case inserts one subledger row the GL never saw and requires the guard to exit 1, to name the account code at both the company-wide and the branch scope, and to print `delta 25.00`. Neutralising the verdict (`status: 'RECONCILED'`) makes exactly that case fail; skipping the per-branch scopes makes both cases fail (the first on the missing branch scope, the second on the missing branch mismatch); restoring is 2/2. The guard was then run against this repository's development database: ten control accounts, seven branches, all agreeing as of 2026-11-30 — the same answer the R3 drill now requires of a restore.

**Cost.** Small — one test file (two cases, ~6 s) and a ~250-line script; realised as one commit plus one CI line in each of the two jobs.

---

## What the three documents already settled — do not re-open

- **C3, fiscal-year close vs posting:** fixed on both halves (`FOR SHARE` + service-level refusal + audited override), and proven with three executed interleavings in `tests/fiscalCloseRace.concurrency.test.ts`. R1 is the *period* row, not a re-litigation of the year.
- **C1, broadcasts inside the transaction:** closed by the `afterCommit` queue; nothing in this review depends on it.
- **C2, permission fanout:** closed for delivery and proven across processes (`npm run verify:permissions-fanout`). R2 is about a missed message, which that proof does not cover.
- **M3, per-worker `permissionsVersion`:** acknowledged as advisory. R2 argues it is the *only* thing that could have detected the divergence, which is why the epoch is the recommended fix.
- **FD-1, asset postings bypass the outbox:** accepted debt with a named trigger. Do not refactor it as part of R1–R4.
- **Period close already refuses on an inventory-vs-control difference** (`recurringClose.service.ts:670-678`) with a written override. That is the pattern R1's fix should copy: refuse, explain, require a reason.

## Order I would work them in

1. **R1** — cheapest, highest blast radius, and the test harness already exists. Half a day.
2. **R4's test** — no production code, and it turns "we think the ledgers tie" into a fact. Hours.
3. **R2** — the resync-on-`ready` variant is small; the epoch is the durable fix.
4. **R3** — the SQL checks are easy, the boot step and the schedule are the real work.

## Not reviewed here

UI behaviour, query performance, bundle size, the client data-fetching audits, and the 23-minute test-suite duration. Each has its own document; none of them can corrupt a ledger.

## Appendix — citation audit

Every reference in this document, re-opened against the source at `9593b6f` and quoted by what it actually contains.

| Citation | What it opens onto | Verified |
|---|---|---|
| `accounting.repo.ts:647-649` | `PERIOD_BY_KEY_SQL` — `SELECT … FROM gl_periods p JOIN fiscal_years fy … WHERE p.fiscal_year_id = $1 AND p.period_key = $2`, no locking clause | yes |
| `accounting.repo.ts:666-671` | `PERIOD_SET_STATUS_SQL` — `UPDATE gl_periods SET status = $2, closed_at = … WHERE id = $1`, no `WHERE status` guard | yes |
| `accounting.repo.ts:1587-1595` | `FISCAL_YEAR_BOUNDS_SQL`, ending `LIMIT 1 FOR SHARE` on line 1595 | yes |
| `accounting.repo.ts:1571-1585` | the comment stating the pre-fix race and why the lock is SHARE, not UPDATE | yes |
| `accounting.repo.ts:536` / `:697` / `:728` | `DEPRECIATION_RUN_LOCK_SQL` / `OPENING_BALANCE_LOCK_SQL` / `YEAR_END_CLOSE_LOCK_SQL` — `pg_advisory_xact_lock(hashtext($1))`; none keyed on a period | yes |
| `accounting.repo.ts:1603` | `CONTROL_AGREEMENT_ROWS_SQL` — GL balance from `gl_journal_lines` vs subledger balance from `gl_subledger_entries`, both date-bounded, POSTED only | yes |
| `accounting.service.ts:317-356` | `ensureOpenPeriod` — fiscal-year refusal at 325, plain period read at 332 (and the lazy insert at 341-350), status refusal at 352 | yes |
| `accounting.service.ts:389-400` | `setPeriodStatus` — plain `PERIOD_BY_ID_SQL` read at 395, `PERIOD_SET_STATUS_SQL` at 398 | yes |
| `accounting.service.ts:1011` | `postJournal` calls `ensureOpenPeriod`, then provisions the journal partition at 1012 | yes |
| `accounting.service.ts:961-975` | control line must carry the account's `subledgerType` and name a party | yes |
| `accounting.service.ts:1002-1006` | refuses a control account with no active subledger book | yes |
| `accounting.service.ts:1015-1028` | refuses `CASH_RECEIPT` / `CASH_PAYMENT` / `CASH_BANK` journals that touch `AR_CONTROL` / `AP_CONTROL` | yes |
| `accounting.service.ts:1166-1170` | refuses a control line whose party has no book (general or the party's own) | yes |
| `accounting.service.ts:738-742` | `code`, `subledgerType`, `isControl` are immutable after creation | yes |
| `accounting.service.ts:1343` | `postJournalLegs` returns `postJournal(client, { ...header, lines })` — one posting path | yes |
| `recurringClose.service.ts:670-678` | the close's inventory-vs-`INVENTORY`-control attestation, refused without a written override | yes |
| `recurringClose.service.ts:679` | `setPeriodStatus(… 'CLOSED' …)` — the status flip itself | yes |
| `scripts/schema.sql:2238` | `gl_journals.period_id … REFERENCES gl_periods(id)` — the FK whose KEY SHARE does not order the close | yes |
| `scripts/schema.sql:5126-5128` | `trg_gl_journals_append_only` — BEFORE UPDATE OR DELETE | yes |
| `scripts/schema.sql:5488-5490` | `trg_gl_journals_registry_sync` — AFTER INSERT OR DELETE | yes |
| `state/cacheInvalidation.ts` (whole module) | publish → subscribe → `reloadPermissionCaches`; no reconnect resync, and the catch keeps current grants | yes |
| `state/sharedStore.ts:220-231` | subscriber is `command.duplicate()`; only `'error'` handlers; `connect()` pings, sets `connected` | yes |
| `pdf.service.ts:1024` | `sectionTitle('Control account agreement')` — the report's print path | yes |
| `scripts/check_restore_drill.mjs:350` | runs `restore_checks.sql` against the restored scratch database | yes |
| `scripts/restore_verify.mjs:81` | runs the same `restore_checks.sql` and compares it to the manifest | yes |
| `.github/workflows/ci.yml:230` | `npm run setup:pg -- --force --skip-backup-check` — CI skips the backup proof | yes |

### Corrections made to the first draft

| Was | Now | Why |
|---|---|---|
| `accounting.repo.ts:1583-1590` | `:1587-1595` | the constant starts at 1587; `FOR SHARE` is line 1595, outside the old range |
| `sharedStore.ts:220-243` | `:220-225` | 220-225 is the constructor that duplicates the client; 226+ is unrelated `connect` |
| `accounting.service.ts:1018-1027` | `:1015-1028` | the guard opens with its comment at 1015 and closes at 1028 |
| `accounting.repo.ts:1598` | `accounting.repo.ts:1603` | 1598 is the doc comment; the query is `CONTROL_AGREEMENT_ROWS_SQL` at 1603 |

One claim was strengthened by checking rather than weakened: the R2 bullet said pub/sub has no replay, and the code confirms the subscriber is a plain duplicate with no resubscribe bookkeeping (`sharedStore.ts:220-231`). The library's own reconnect behaviour (node-redis re-subscribes but replays nothing) is a property of the client, not something this repository tests — treat that half as documented behaviour, not as measured here.
