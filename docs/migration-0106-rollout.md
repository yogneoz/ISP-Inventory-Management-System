# Migration 0106 production rollout

**Status:** Prepared — not applied to production.
**Prepared:** 2026-12-20
**Release commit:** `9d0e73bf694a8494ae1075fa9062df434a4e5dd4`
**Migration file:** `scripts/migrations/0106_drop_redundant_subledger_index.sql`

This runbook applies migration 0106 to the production database with a verified
backup, a restore rehearsal, clear stop conditions, and post-apply checks. Run
every command from the production repository root unless a step says otherwise.
Replace `<...>` placeholders with the production values. Do not paste secrets
into tickets or logs.

## 1. What migration 0106 does

Migration 0106 runs one statement:

```sql
DROP INDEX IF EXISTS idx_gl_subledger_account_branch_date;
```

- It changes no table rows and no column data.
- It drops the partitioned date index on `gl_subledger_entries` and its child
  indexes on every partition.
- The existing `idx_gl_subledger_account_branch (account_id, branch_id)` index
  stays. The production-volume benchmark found the same subledger query plan
  with that index and monthly partition pruning.
- The final index state has the six indexes kept from migration 0105, plus the
  existing `idx_gl_subledger_account_branch`. The dropped
  `idx_gl_subledger_account_branch_date` must not exist.
- The server applies pending migrations during boot under a PostgreSQL advisory
  lock, before it serves requests. No manual `DROP INDEX` command is needed.

Release `9d0e73bf694a8494ae1075fa9062df434a4e5dd4` contains both migrations
0105 and 0106. Pre-flight records whether production already has 0105:

- **0105 already recorded:** boot verifies its checksum and applies only 0106.
- **0105 not recorded:** boot applies 0105, then 0106, in that order in the same
  boot. The final index state is still the six kept indexes.

### Expected migration ledger values

| Migration | Canonical checksum (`migrationChecksum`) |
| --- | --- |
| `0105_perf_report_indexes` | `e429bb33addc8e31cd9d9d604af31170c8e6f2bc7691165d2fa9edb8ecc67a2a` |
| `0106_drop_redundant_subledger_index` | `c8a9b90ee967f1f4e748200a3802cc3605dccf7b1d13491f35d42dff5a7a9c93` |

Do not edit either migration file after it is recorded. The runner refuses a
changed statement checksum.

## 2. Preconditions and safety

- Production state is not known from the repository. Record the real ledger,
  indexes and database target before you change anything.
- Schedule a low-traffic maintenance window. `DROP INDEX` needs an exclusive
  table lock. It is a fast metadata operation, but it waits behind any open
  transaction that holds a conflicting lock.
- Two people are preferred: a Database Operator runs the commands and a second
  person (Data Owner or reviewer) checks the backup, outputs and sign-off.
- Define the production paths and load the production environment without
  printing secrets:

```bash
export APP_DIR=<production-repository-root>
export BACKUP_DIR=<off-host-or-external-backup-directory>
cd "$APP_DIR"
```

`BACKUP_DIR` must be outside the repository, writable by the backup account and
copied to a different host, mount or object store. If the production `.env` sets
`BACKUP_DIR`, confirm it points to that location.

- Block user traffic at the reverse proxy for the window. Keep the application
  reachable on localhost so the server can boot, apply the migration and pass
  the local checks before users return.
- Do not run `npm run setup:pg` on production. It is a destructive reset tool.
  This rollout uses the normal boot migration runner only.

## 3. Pre-flight checks (read-only)

Run these while the current production app is still serving. Record the output.

### 3.1 Confirm the target and release

```bash
npm run doctor
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c \
  "SELECT current_database(), inet_server_addr(), inet_server_port(), version();"
git fetch origin main
git cat-file -e 9d0e73bf694a8494ae1075fa9062df434a4e5dd4^{commit}
```

Stop if `current_database()` or the host/port is not the intended production
database. Stop if the release commit is not in the remote repository.

### 3.2 Record the migration ledger

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT version, checksum, source, applied_at
FROM schema_migrations
WHERE version IN (
  '0105_perf_report_indexes',
  '0106_drop_redundant_subledger_index'
)
ORDER BY version;"
```

Stop and review before continuing if:

- `schema_migrations` does not exist;
- `0106_drop_redundant_subledger_index` is already recorded (the migration is
  already applied; verify the database instead of rolling it out again);
- `0105_perf_report_indexes` is recorded with a checksum different from the
  value in section 1;
- the latest recorded version is older than 0105 and there are other pending
  migration files besides 0105 and 0106. Confirm the release and schema state
  before you boot new code.

### 3.3 Record the index state before the rollout

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c \
  "SELECT to_regclass('public.idx_gl_subledger_account_branch_date') AS subledger_date_index_before;"

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT c.relname AS index_name, i.indisvalid, i.indisready
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_index i ON i.indexrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relname IN (
    'idx_gl_journal_lines_branch_date',
    'idx_sales_invoices_branch_invoice_date',
    'idx_sales_invoices_fiscal_year_id',
    'idx_serial_log_branch_status',
    'idx_stock_ops_branch_date',
    'idx_txn_product_branch_time',
    'idx_gl_subledger_account_branch',
    'idx_gl_subledger_account_branch_date'
  )
ORDER BY c.relname;"

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) AS invalid_indexes_before FROM pg_index WHERE NOT indisvalid;"
```

Save the outputs as the before snapshot. The six kept indexes may be absent if
production has not applied 0105 yet. They must all be present and valid after
the rollout.

## 4. Enter the maintenance window

### 4.1 Stop the application and check for blocking sessions

Stop the production cluster. With PM2 it is named `enterprise-erp` in
`ecosystem.config.js`:

```bash
pm2 stop enterprise-erp
pm2 status
```

If another supervisor is used, stop the production service with its normal
command. Confirm the app is stopped, then check for long transactions or open
sessions that could block the migration:

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT pid, usename, state, xact_start, wait_event_type, wait_event,
       left(query, 80) AS query
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND (xact_start IS NOT NULL OR state <> 'idle')
ORDER BY xact_start NULLS LAST;"
```

Wait until no long transaction can hold a lock on `gl_subledger_entries` or the
other indexed tables. Do not kill another operator's session without checking
what it is.

### 4.2 Take and verify the backup

Take the backup while the app is stopped so the restore point contains every
committed write before the window.

```bash
bash scripts/backup.sh --dry-run
bash scripts/backup.sh
```

The command must exit `0`. A valid backup is a complete group with a data file
(`.dump` or `.dump.gpg`), `.manifest.json`, `.sha256` and `.verified` marker.
The automated drill selects only `.verified` groups; a `.sealed` group cannot be
read on this host. If encryption uses a recipient-only key, have the Key
Custodian supply a decrypted copy and verify it before continuing. Otherwise
use the `.verified` encryption mode for this window.

Locate and verify the newest complete group:

```bash
BASE="$(ls -t "$BACKUP_DIR"/*.verified | head -n 1 | sed 's/\.verified$//')"
[ -n "$BASE" ] || { echo "STOP: no .verified backup"; exit 1; }
ls -l "${BASE}"*
if [ -f "${BASE}.dump" ]; then ART="${BASE}.dump"; else ART="${BASE}.dump.gpg"; fi
(cd "$BACKUP_DIR" && sha256sum -c "$(basename "$BASE").sha256")
```

Record the backup base path, manifest, checksum and creation time. Copy the
whole group (data file, manifest, checksum and marker) to the off-host location
and confirm the copy exists. Do not continue without a verified backup.

### 4.3 Deploy the release code and build

```bash
cd "$APP_DIR"
git fetch origin main
git checkout main
git pull --ff-only origin main
git rev-parse HEAD
git status --porcelain
npm ci --include=dev
npm run build
npm run check:redis
```

Stop if:

- `git rev-parse HEAD` is not `9d0e73bf694a8494ae1075fa9062df434a4e5dd4`;
- `git status --porcelain` is not empty;
- `npm ci` or `npm run build` fails;
- `npm run check:redis` fails.

Confirm the migration file is present and has the expected checksum:

```bash
test -f scripts/migrations/0106_drop_redundant_subledger_index.sql
npx tsx -e "import fs from 'node:fs'; import { migrationChecksum } from './server/src/boot/migrations'; console.log(migrationChecksum(fs.readFileSync('scripts/migrations/0106_drop_redundant_subledger_index.sql','utf8')))"
```

The printed checksum must be
`c8a9b90ee967f1f4e748200a3802cc3605dccf7b1d13491f35d42dff5a7a9c93`.

### 4.4 Rehearse the migration on a restored copy

This restores the backup into a temporary database, compares every manifest
table and GL totals, then boots the new release against that temporary database
and waits for `/api/health`. The boot applies any pending migration to the
scratch database only. Production data is not changed.

If the production role cannot create a database, set `DRILL_ADMIN_URL` to an
admin URL for the local PostgreSQL instance.

```bash
set -o pipefail
node scripts/check_restore_drill.mjs --backup "$ART" --boot --json \
  | tee /tmp/0106-drill.json
DRILL_STATUS=$?
if [ "$DRILL_STATUS" -ne 0 ]; then
  echo "STOP: restore drill failed; production was not changed."
  exit 1
fi
```

`set -o pipefail` makes the pipeline fail when the drill command fails, even
though `tee` succeeds. Do not continue unless `DRILL_STATUS` is `0`.

Require all of these in the JSON output:

- `"status": "pass"`;
- `"tableComparison": "matched"` (when the manifest is present);
- `"domain"` has `controlMismatches: 0` and `periodMismatches: 0`;
- `"boot"` has `"ok": true`, `"healthStatus": 200`, and `"schemaVersion":
  "0106_drop_redundant_subledger_index"`.

Stop before touching production if the drill fails. Restore the old checkout
if needed and restart the old release; the production migration ledger and
indexes are still unchanged.

### 4.5 Capture the production baseline before boot

Keep the production app stopped. Save the ledger, index and ledger-integrity
baseline for the after checks:

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c \
  "SELECT version, checksum, source, applied_at FROM schema_migrations ORDER BY version;" \
  > /tmp/0106-ledger-before.txt

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -At -F '|' -f scripts/restore_checks.sql \
  > /tmp/0106-gl-before.txt

set -o pipefail
npm run integrity:check | tee /tmp/0106-integrity-before.txt
INTEGRITY_STATUS=$?
if [ "$INTEGRITY_STATUS" -ne 0 ]; then
  echo "STOP: integrity check failed; production was not changed."
  exit 1
fi
```

`set -o pipefail` makes the pipeline fail when `npm run integrity:check` fails,
even though `tee` succeeds. Do not continue unless `INTEGRITY_STATUS` is `0`.
If the check fails, resolve the failure first, or get explicit Data Owner
sign-off for a known pre-existing failure and record it before continuing.

## 5. Apply migration 0106

Boot the new release. The migration runner applies pending migrations under an
advisory lock before the server is ready. In a PM2 cluster one worker applies
the migration and the other workers verify the recorded checksum.

```bash
pm2 restart enterprise-erp --update-env
# If PM2 no longer has the process entry:
# pm2 start ecosystem.config.js --update-env
pm2 logs enterprise-erp --lines 120 --nostream
```

Look for the boot migration line on a worker:

- If 0105 is already recorded:
  `✅ Schema migrations at 0106_drop_redundant_subledger_index; applied 0106_drop_redundant_subledger_index`
- If 0105 was pending:
  `✅ Schema migrations at 0106_drop_redundant_subledger_index; applied 0105_perf_report_indexes, 0106_drop_redundant_subledger_index`

Other cluster workers should report the same current version with no further
`applied` list. Stop and follow the rollback steps if you see a checksum error,
a migration error, repeated worker exits, or missing kept indexes.

## 6. Verification after apply

Do not reopen user traffic until every check in this section passes.

### 6.1 Ledger check

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT version, name, checksum, source, duration_ms, applied_at
FROM schema_migrations
WHERE version IN (
  '0105_perf_report_indexes',
  '0106_drop_redundant_subledger_index'
)
ORDER BY version;"
```

Require:

- both rows exist;
- `0105_perf_report_indexes` checksum is
  `e429bb33addc8e31cd9d9d604af31170c8e6f2bc7691165d2fa9edb8ecc67a2a`;
- `0106_drop_redundant_subledger_index` checksum is
  `c8a9b90ee967f1f4e748200a3802cc3605dccf7b1d13491f35d42dff5a7a9c93`,
  `source` is `MIGRATION`, and `applied_at` is inside this maintenance window.

### 6.2 Index checks

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT c.relname AS index_name, i.indisvalid, i.indisready,
       pg_get_indexdef(c.oid) AS definition,
       (SELECT count(*) FROM pg_inherits inh
        WHERE inh.inhparent = c.oid) AS child_indexes
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_index i ON i.indexrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relname IN (
    'idx_gl_journal_lines_branch_date',
    'idx_sales_invoices_branch_invoice_date',
    'idx_sales_invoices_fiscal_year_id',
    'idx_serial_log_branch_status',
    'idx_stock_ops_branch_date',
    'idx_txn_product_branch_time',
    'idx_gl_subledger_account_branch'
  )
ORDER BY c.relname;"

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c \
  "SELECT to_regclass('public.idx_gl_subledger_account_branch_date') AS dropped_parent_index;"

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "
SELECT count(*) AS leftover_subledger_date_indexes
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename LIKE 'gl_subledger_entries%'
  AND indexdef ILIKE '%(account_id, branch_id, entry_date_ad)%';"

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) AS invalid_indexes_after FROM pg_index WHERE NOT indisvalid;"
```

Require:

- the six kept indexes plus `idx_gl_subledger_account_branch` exist;
- every listed index has `indisvalid = true` and `indisready = true`;
- every partitioned index has at least one child index;
- `dropped_parent_index` is `NULL` (shown as an empty value);
- `leftover_subledger_date_indexes` is `0`;
- `invalid_indexes_after` did not increase from the pre-flight value.

### 6.3 Data and application checks

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -At -F '|' -f scripts/restore_checks.sql \
  > /tmp/0106-gl-after.txt
diff -u /tmp/0106-gl-before.txt /tmp/0106-gl-after.txt

npm run integrity:check
npm run check:partitions
curl -fsS "http://127.0.0.1:${PORT:-3000}/api/health"
npm run smoke
```

Require:

- the before and after `restore_checks.sql` outputs are identical (same debit,
  credit, net, trial-balance checksum, imbalance counts, control mismatches and
  period mismatches);
- `npm run integrity:check` has the same result as the pre-apply baseline and
  no new failures;
- `npm run check:partitions` exits `0`;
- `/api/health` returns HTTP 200 with `"status":"ok"` (this endpoint alone does
  not prove database health, so keep the other checks);
- `npm run smoke` exits `0` with no failed checks.

Record the command outputs and close the maintenance window only when all of
these pass. Reopen the reverse proxy, watch the application logs and the first
aging/report requests for errors. The benchmark showed the existing
`idx_gl_subledger_account_branch` index plus monthly pruning gives the same
subledger plan.

## 7. Rollback

Migration 0106 changes no data. Do not edit the migration file, delete its
`schema_migrations` row, or run manual rollback SQL unless a new reviewed
migration is approved.

- **Boot failed before commit:** the migration transaction rolled back and the
  ledger still points at the previous version. Keep the app stopped, read the
  worker log, and fix the cause before retrying. The old release can start
  against the unchanged database.
- **Application problem after 0106, database checks pass:** roll back the
  application code to the previous release, rebuild and restart. The old code
  works with the dropped index because the index was never required for
  correctness. Leave the 0106 ledger row in place.
- **The dropped subledger index must be restored:** after review, add a new
  forward migration (for example 0107) that recreates
  `idx_gl_subledger_account_branch_date`, run it through the normal migration
  runner in a maintenance window, and verify it. Do not change 0106 or remove
  its ledger row. Benchmark evidence says this is not needed for normal
  operation.
- **Database corruption or a failed verification that cannot be fixed forward:**
  stop the app and follow `docs/disaster-recovery-runbook.md`. Restore the
  verified backup from this window with the two-person restore procedure:
  `bash scripts/restore.sh "$ART" --target "$PGDATABASE" --yes --force --safety-dump`
  (or the restore procedure approved by the Restore Approver), then run the
  checks in section 7 of that runbook. Because the backup was taken with the
  app stopped, it contains every committed write before this window.

Stop conditions: checksum error, failed build or drill, missing kept index,
leftover dropped index with a recorded 0106 row, changed GL output, new
integrity failure, failed smoke test, or unhealthy workers. Stop and escalate
instead of retrying blindly.

## 8. Rollout record

Fill this table with the real outputs. Attach command logs to the change record.

| Step | Evidence / result | Operator | Time (UTC) |
| --- | --- | --- | --- |
| Target confirmed | | | |
| Backup base / checksum | | | |
| Backup group copied off-host | | | |
| Restore drill (`--boot`) | | | |
| Release commit confirmed | | | |
| Migration ledger after apply | | | |
| Index checks after apply | | | |
| GL before/after comparison | | | |
| `integrity:check`, `check:partitions`, health, `smoke` | | | |
| Reverse proxy reopened | | | |
| Reviewer / Data Owner sign-off | | | |
