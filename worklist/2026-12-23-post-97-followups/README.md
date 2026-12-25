# Post-PR #97 follow-ups (2026-12-23)

Status: **complete on branch `chore/post-97-followups`** (PR pending).

Started after PR #97 merged as `0125b46` and the push CI run `51075386066`
passed.

## Todo list

- [x] 1. Rehearse the database upgrade on an old-release copy and write rollout notes for migrations 0107–0109 (plus new 0110).
- [x] 2. Audit the other modules that post to the ledger, using the accounting audit method.
- [x] 3. Add a scheduled production check for control-account agreement and outbox backlog, with an alert.
- [x] 4. Backfill or repair old cheques that have no `party_id`.
- [x] 5. Update the session handoff docs to match `main` after PR #97.
- [x] 6. Clean up stale branches and decide the state of the stale Windows workspace copy.

## 1. Upgrade rehearsal and rollout notes

- Test: `tests/accountingReleaseUpgrade.api.test.ts`. Builds a throwaway
  database from the schema and migrations at `f0aaeb4` (last migration `0106`),
  seeds 2,000 purchase invoices, 2,000 cheques, one live and one orphan opening
  slot, and one closed-year balance row. Current runner applies `0107`–`0110`,
  asserts cleanup/columns/keys, schema parity with a fresh install, and an empty
  replay.
- Measured locally on PostgreSQL 18.7 (WSL, 2026-12-23): **178–184 ms** for
  `0107`–`0110` on that fixture. This is a shape rehearsal, not a production
  volume measure.
- Rollout note: `docs/migration-0107-0110-rollout.md` (what each migration
  changes, lock/data-cleanup notes, preflight SQL, post-upgrade verification,
  rollback).

## 2. Ledger-posting audit

- Document: `docs/ledger-posting-audit-2026-12-23.md`.
- Open findings from the read-only audit at `0125b46`:
  - **L1 High** Sales return customer comes from the request body, not the
    original invoice.
  - **L2 High** Purchase return supplier prefers the request body over the
    invoice.
  - **L3 High** Return values come from request line prices, not the original
    invoice lines.
  - **L4 High** Concurrent sales/purchase returns can over-return: the
    `FOR UPDATE` invoice lock and over-return count run on the pool outside the
    insert transaction; draft approval repeats the pattern.
  - **L5 Medium** Sales return accepts a cancelled invoice.
  - **L6 Medium** Sales return reads the in-memory mirror before PostgreSQL.
- Payroll posting, fixed-asset depreciation/void, stock valuation and year-end
  close were reviewed with no new finding (reasons recorded in the audit).
- **Closed 2026-12-24:** L1–L6 were fixed by PR #99 (`fbc1d55`) and PR #100
  (`f3a3086`). `tests/returnsPostingGuards.api.test.ts` covers party/value
  derivation, cancelled invoices and parallel returns. The audit document marks
  every finding fixed.

## 3. Scheduled accounting health check with alert

- Command: `npm run check:accounting-health` (`scripts/check_accounting_health.ts`).
  Runs control-account agreement and reads outbox totals (owed, failed, parked).
  Exits 0 when clean, 1 on mismatch/backlog, 2 when it cannot run. On 1 or 2 it
  POSTs JSON `{ text, incidents, asOf, checkedAt }` to `ALERT_WEBHOOK_URL` when
  set.
- Workflow: `.github/workflows/accounting-health.yml`, daily at 05:17 UTC and on
  `workflow_dispatch`.
- Required repository secrets: `PRODUCTION_DATABASE_URL` (read-only ledger
  connection) and `ACCOUNTING_ALERT_WEBHOOK_URL` (Slack-compatible incoming
  webhook or any JSON `{text}` endpoint). Until the first secret is set, the
  scheduled job fails with a clear missing-DB message.
- Tests: `tests/accountingHealthCheck.test.ts` (4 pass: alert payload, healthy
  report, failing report, webhook POST and HTTP error). Local run against the
  seeded development database printed all 10 control accounts agreeing and
  `0 owed, 0 failed, 0 parked`.

## 4. Cheque `party_id` backfill

- Migration `0110_cheque_party_backfill.sql`: fills NULL `party_id` from a
  same-branch linked sales/purchase invoice, else from an exact case-insensitive
  name match only when it names one customer (same branch) or one supplier;
  ambiguous rows stay NULL for finance to fix on the cheque edit form (party
  picker already enabled while not posted). Idempotent, data-only.
- Test: `tests/chequePartyBackfill.api.test.ts` (1 pass).

## 5. Handoff docs

- `SESSION_HANDOFF.md`: current state at `0125b46` + CI run `51075386066`;
  canonical WSL path changed to `/home/clientadmin/isp-live`.
- `SESSION_NOTES.md`: new top entry for 2026-12-23; current-state test counts
  synced to 3612 (`npm run docs:sync-tests -- 3612`).
- `worklist/2026-12-22-accounting-audit-remediation/README.md`: path changed to
  `/home/clientadmin/isp-live` (directory was root-owned; recreated as
  clientadmin and content kept).
- `PROJECT_MAP.md`: WSL path and user updated; `docs/README.md` and
  `worklist/README.md` index the new docs.

## 6. Branch cleanup and Windows workspace

- Remote branches before cleanup: 31 branches plus `origin/HEAD` (the earlier
  count of 27 merged included the symbolic `origin` HEAD entry). Actual: **26
  merged, 5 unmerged**.
- Deleted **26 merged remote branches**. Deleted **24 merged local branches**.
- Remaining remote branches: `main` plus the 5 unmerged reviewed below.
- Review of the 5 unmerged remote branches (all left in place):
  - `damaged-stock-window` (`32f40fa`, 2026-12-15, 1 commit): `git cherry`
    shows `-` (patch already on `main`); redundant, safe to delete after a
    human confirms.
  - `feat/physical-stock-audit-window` (`8f99832`, 2026-12-15, 1 commit):
    `git cherry` shows `-` (patch already on `main`); same as above.
  - `feat/dashboard-premount-prewarm` (`25ed808`, 2026-12-21, 2 commits):
    overlaps merged PR #95/#96 but has 2 unmerged commits; keep and compare
    before deleting.
  - `fix/reconcile-0087-verifier` (`5f50547`, 2026-12-16, 1 commit): unique
    commit not on `main`; keep until reviewed.
  - `stock-valuation-window` (`399e26e`, 2026-12-15, 5 commits): unique feature
    branch, not on `main`; keep.
- Unmerged local-only branches left alone: `docs/migration-0106-rollout`,
  `feat/hr-audit-remediation`, `fix/perf-followups`, plus the same 5 unmerged
  remote branches.
- Windows workspace decision: **keep `D:\inventory-dev\ISP-Inventory-Management-System`
  in place** (it hosts the Freebuff workspace folders) but treat it as stale
  and non-canonical; `SESSION_HANDOFF.md` and `PROJECT_MAP.md` now name
  `/home/clientadmin/isp-live` as the only working copy. Do not edit, test or
  commit there.
- Local note: the old root-owned `worklist/2026-12-22-accounting-audit-remediation`
  directory could not be deleted after it was recreated with the same name; it
  was renamed to `worklist/2026-12-22-old-backup/` and locally excluded in
  `.git/info/exclude`. It is not tracked and not in this branch.
