# Brainstorm follow-ups (2026-12-24)

Status: **complete on local branch `fix/brainstorm-followups`** (not pushed or
merged yet). `main` stays at `cd0d268`.

## Items corrected

1. **Ledger-posting audit L1–L6** — already fixed in PR #99 (`fbc1d55`) and PR
   #100 (`f3a3086`). The audit document now records that closure; see
   [docs/ledger-posting-audit-2026-12-23.md](../../docs/ledger-posting-audit-2026-12-23.md).
2. **Backup control check** — `npm run check:backup-control`
   (`scripts/check_backup_control.mjs`) checks a complete backup group,
   SHA-256/manifest agreement, 26 h freshness, off-host device, 80% disk use
   and optional `BACKUP_ALERT_WEBHOOK` alert. The disaster-recovery runbook
   states which host steps are still not provisioned. Tests in
   `tests/disasterRecoveryRunbook.test.ts`.
3. **Session control** — migration `0111_user_session_epoch.sql` adds a
   per-user `session_epoch` included in the session fingerprint.
   `POST /api/auth/logout-other-sessions` bumps the epoch and re-issues the
   caller token. The web client signs out after 30 minutes idle, shared across
   tabs through `localStorage`. The server 8 h token lifetime is unchanged.
   Tests in `tests/auth.branch.guard.test.ts`.
4. **Audit-log retention and archive** — `docs/audit-log-retention.md` defines
   24 months online and 7 years archived. `npm run audit:archive -- plan`
   lists eligible months; `archive`, `export` and `verify` write or check
   gzip NDJSON plus a SHA-256 manifest. `--drop` re-verifies the archive, then
   detaches and drops only the monthly partition in a transaction. Tests in
   `tests/auditModuleVocabulary.guard.test.ts`.
5. **Nepali UI pilot — removed (2026-12-27).** The pilot shipped a partial
   English/Nepali dictionary and a language toggle on the login screen and
   sidebar footer, so the menu mixed two languages. The dictionary
   (`client/src/i18n/index.ts`), the toggle and the saved language key were
   deleted. The interface is English only. Tests in
   `tests/uiUxMediumPriority.test.ts` guard that no dictionary or toggle
   exists.
6. **Mobile offline queue** — `mobile-expo/src/offlineQueue.ts` is a pure queue
   with an AsyncStorage adapter in `offlineStorage.ts`. The API push hook syncs
   queued work; screens queue `PUNCH`, `CLAIM` and `WORK_ORDER_COMPLETE` on
   network or 5xx errors. The app shows a sync bar and a manual **Sync now**
   action. Tests in `tests/mobileApiContract.test.ts`.
7. **Real-browser smoke test** — `npm run smoke:browser`
   (`scripts/browser_smoke.mjs`) uses `playwright-core` with system Google
   Chrome. It signs in, opens Create Sales Invoice, picks a serialized
   in-stock product and valid serial, posts the invoice, then checks the stock
   drop and balancing `SALES_INVOICE` journal. The default run is isolated: the
   script creates a throwaway PostgreSQL database, applies the schema, seeds the
   calendar and demo data, builds the client, starts a temporary server on a
   free port, and drops the server and database in a `finally` block.
   `SMOKE_BASE_URL` can still target an existing server; in that mode the script
   cancels the created invoice afterwards. Local isolated run on 2026-12-24
   passed: invoice `INV-KTM-202612240001` (stock 5 → 4), serial
   `SN-ONU-100-KTM-01`, journal `MJ-2083-84-00001` debit = credit = 140; the
   temporary database was dropped and the development database was not changed.
   Tests in `tests/uiUxMediumPriority.test.ts`.
8. **Automated and manual accessibility checks** — `npm run check:accessibility`
   runs axe-core (WCAG 2.0/2.1 A/AA) on ten busy screens at 1440 px and checks
   horizontal overflow at 720 px (200% zoom surrogate). The run recorded in
   `docs/accessibility-audit-2026-12-24.md` has **0 violations and 0 zoom
   overflows**. Shared fixes cover contrast, table-row ARIA, and labels on
   sales, purchase and stock controls. Manual keyboard,
   screen-reader, browser, touch and print checks are in
   `docs/accessibility-checklist.md`.
9. **Slow-test feedback and fixture batching** — `npm run test:slowest` reports
   the slowest test files and phase split from `scripts/testDurations.json`.
   `ensureBsDayRecords` in `tests/fixtures/referenceData.ts` now inserts the
   day records in one jsonb query per call instead of about 31 queries. Tests
   in `tests/shardDrift.guard.test.ts`.

## Verification run (2026-12-24, WSL)

- `npx tsc --noEmit` — pass.
- `npx tsc --noEmit -p tsconfig.json` in `mobile-expo` — pass.
- Targeted non-DB tests: `tests/auditModuleVocabulary.guard.test.ts`,
  `tests/disasterRecoveryRunbook.test.ts`, `tests/uiUxMediumPriority.test.ts`,
  `tests/mobileApiContract.test.ts`, `tests/shardDrift.guard.test.ts` — 48
  pass, 0 fail.
- `tests/auth.branch.guard.test.ts` — 21 pass, 0 fail (against
  `inventory_db_test` with migration 0111 applied and purge bypass enabled).
- `npm run check:shard-plan` — pass (471 files, 6 shards).
- `npm run smoke:browser` — pass (see item 7).
- `npm run check:accessibility` — pass (0 violations on 10 screens).
- `npm run audit:archive -- plan` and `npm run check:backup-control --help` —
  commands run cleanly.
- Test count pins synced to **3646** with `npm run docs:sync-tests -- 3646`.

## Operational gaps (not repo changes)

The repository contains the controls, but this host still needs provisioning:

- Off-host `BACKUP_DIR` target.
- Installed host timer/cron for `npm run check:backup-control`.
- WAL archiving/PITR and the backup alert webhook.
- Sign-off on the manual accessibility checklist by a person using keyboard,
  screen reader and zoom.

Until those exist, do not claim off-host backup protection, a 15-minute RPO or
a completed manual accessibility review.
