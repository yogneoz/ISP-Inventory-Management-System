# Audit-log retention and archive/export (2026-12-24)

`audit_logs` is range-partitioned by month (`audit_logs_YYYYMM`). The table is
append-only: normal `UPDATE` and `DELETE` are refused by trigger, and retention
is meant to be a partition **detach**, never a row delete. Until this policy,
nothing exported or dropped old months. This document defines the retention
period, the archive format and the order of operations.

## Retention period

| State | Period | Where |
| --- | --- | --- |
| Online monthly partitions | **24 complete months** (current month + 23 prior months) | PostgreSQL `audit_logs` |
| Archive copies | **7 years** from the end of the fiscal year the event belongs to | Off-host encrypted storage, read-only |
| Undated / `audit_logs_default` rows | Kept; never dropped by the archive command | PostgreSQL `audit_logs_default` |

Seven years covers Nepal tax and audit review windows with a safety margin. If
the company's legal adviser sets a longer period, change this document and the
`AUDIT_LOG_ARCHIVE_RETENTION_YEARS` environment value together. A month must not
be dropped unless a verified archive exists off host.

## Archive format

Each monthly archive has two files under the archive directory (default
`backups/audit-archive`, set `AUDIT_ARCHIVE_DIR` to an off-host path):

- `audit_logs-YYYYMM.ndjson.gz` — one JSON row per line, ordered by
  `(timestamp_ad, id)`, gzip compressed.
- `audit_logs-YYYYMM.manifest.json` — format `audit-log-archive-v1`, row count,
  first/last timestamp, gzip byte size, SHA-256 of the `.ndjson.gz` file, source
  table, partition month and creation time.

The manifest records the checksum of the compressed file. Verify it before any
drop and again when restoring. The archive file is written to a temporary name
and renamed only after the row count and checksum are checked.

## Commands

```bash
# Show the retention cutoff and the month partitions that are old enough to archive.
npm run audit:archive -- plan

# Export one month and verify the written file (no database change).
npm run audit:archive -- archive --month 2025-01 --out /mnt/offhost/audit-archive

# Export a date range without touching partitions.
npm run audit:archive -- export --from 2025-01-01 --to 2025-01-31 --out /mnt/offhost/audit-export.ndjson.gz

# Verify an existing archive manifest.
npm run audit:archive -- verify --manifest /mnt/offhost/audit-archive/audit_logs-202501.manifest.json

# Drop an archived month (detaches and drops only the monthly child table).
npm run audit:archive -- archive --month 2025-01 --out /mnt/offhost/audit-archive --drop
```

`--drop` re-writes and verifies the archive, refuses a month inside the 24-month
online window unless `--force` is given, then in one transaction runs
`ALTER TABLE audit_logs DETACH PARTITION audit_logs_YYYYMM` followed by
`DROP TABLE audit_logs_YYYYMM`. The parent table, DEFAULT partition and every
other month stay untouched. Copy the archive and manifest to the off-host
storage and verify the checksum there before running `--drop`.

## Access and export

- Only the Database Operator may run the archive/drop command; the archive
  directory is writable only by that account and readable by the Data Owner and
  Auditor roles.
- Exports are read-only copies. `export` never changes the database.
- Do not use raw `DELETE FROM audit_logs`; the append-only trigger refuses it
  outside a sanctioned purge, and a retained history must survive.
- Record each archive (month, row count, SHA-256, destination, operator, date) in
  the operations log. Keep the archive encryption key off host beside the backup
  key custodian procedure in `docs/disaster-recovery-runbook.md`.
