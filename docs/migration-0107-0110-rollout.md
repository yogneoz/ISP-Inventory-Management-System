# Migration 0107–0110 rollout notes

_Date: 2026-12-23 · Scope: migrations `0107_read_model_coverage`,
`0108_accounting_audit_remediation`, `0109_purchase_invoice_status` and
`0110_cheque_party_backfill`._

`0107` and `0108`–`0109` came with PR #94 and PR #97; `0110` is the cheque party
backfill added in the follow-up branch. The server runs all pending migrations
automatically at boot, in version order, each in its own transaction under a
PostgreSQL advisory lock (`server/src/boot/migrations.ts`). There is no manual
step unless a migration fails.

## What each migration does

| Version | Change | Lock and work |
| --- | --- | --- |
| `0107_read_model_coverage` | Adds nullable `fiscal_years.snapshot_row_count`; fills it from existing `fiscal_year_balances` rows; replaces `rebuild_fiscal_year_balances`. | Short `ALTER TABLE` lock on `fiscal_years`; one aggregate `UPDATE` over `fiscal_year_balances`. |
| `0108_accounting_audit_remediation` | Adds nullable `cheque_instruments.party_id`; gives `gl_opening_balance_slots` a `fiscal_year_id` column, fills it from the slot journal, deletes slots whose journal no longer exists, replaces the primary key with `(branch_id, source_key, fiscal_year_id)`, and adds the fiscal-year foreign key. | Short locks on `cheque_instruments` and `gl_opening_balance_slots`. The slot table is small (at most one row per branch and register before this migration), but the key swap rewrites its index. **Data cleanup:** orphan slots with no journal are deleted. |
| `0109_purchase_invoice_status` | Adds `purchase_invoices.status` (`POSTED` or `CANCELLED`), `NOT NULL DEFAULT 'POSTED'`. | PostgreSQL 11+ adds a constant default without rewriting the table; brief `ACCESS EXCLUSIVE` lock on `purchase_invoices`. Existing bills read as `POSTED`. |
| `0110_cheque_party_backfill` | Data-only backfill of `cheque_instruments.party_id`: linked sales/purchase invoice party first, then an exact case-insensitive name match only when it names one party. Ambiguous rows stay `NULL`. Idempotent. | Row updates over `cheque_instruments` with lookups into invoices, customers and suppliers. No schema change. |

Migrations are immutable once recorded. A database that already recorded any of
these versions skips it. Do not edit an applied file; a changed checksum stops
the boot with a clear error.

## Rehearsal evidence

`tests/accountingReleaseUpgrade.api.test.ts` builds a throwaway database from
the schema and migrations at `f0aaeb4` (the commit before `0107`), so the copy
starts at `0106`. It then seeds the shapes these migrations touch:

- 2,000 purchase invoices (gain `status` in `0109`);
- 2,000 cheque instruments (scanned by `0110`);
- one opening-balance slot tied to a live journal and one orphan slot;
- one closed-year row in `fiscal_year_balances` (backfilled by `0107`).

The current runner then applies `0107`–`0110`. On PostgreSQL 18.7 in WSL on
2026-12-23 the four migrations took **178 ms** in one run. The test asserts:

- all four versions applied in order;
- `0107` set `snapshot_row_count = 1` for the closed year that had one balance row;
- `0108` set the kept slot's `fiscal_year_id`, deleted the orphan slot, and the
  primary key is `{branch_id,source_key,fiscal_year_id}`;
- `0109` gave the existing purchase invoice `status = 'POSTED'`;
- `0108` added `cheque_instruments.party_id`;
- the upgraded schema signature equals a fresh install built from
  `scripts/schema.sql` plus every migration;
- a second migration run applies nothing.

`tests/chequePartyBackfill.api.test.ts` covers `0110`: linked invoice fill,
unique customer/supplier name fill, shared names left `NULL`, existing
`party_id` kept, other-branch invoice ignored, and idempotent re-run.

Limits: this is a throwaway copy on one workstation, not the production volume
or production lock contention. It proves the upgrade path and the cleanup rules.
Measure the real row counts and lock wait with the preflight queries below
before a production deploy.

## Preflight (read-only, on the production database before deploy)

```sql
-- Rows 0107 will aggregate.
SELECT COUNT(*) AS balance_rows FROM fiscal_year_balances;

-- Opening-balance slots 0108 will delete because their journal is gone.
SELECT s.branch_id, s.source_key, s.journal_id
  FROM gl_opening_balance_slots s
  LEFT JOIN gl_journals j ON j.id = s.journal_id
 WHERE j.id IS NULL;

-- Size of the tables that take locks or are scanned.
SELECT COUNT(*) AS purchase_invoices FROM purchase_invoices;
SELECT COUNT(*) AS cheque_instruments,
       COUNT(*) FILTER (WHERE party_id IS NULL) AS cheques_without_party
  FROM cheque_instruments;

-- Cheques 0110 can fill from a source invoice, and cheques left for finance.
SELECT COUNT(*) FILTER (WHERE party_id IS NULL) AS still_missing
  FROM cheque_instruments
 WHERE party_id IS NULL;
```

`party_id` may not exist before `0108` runs; run the cheque count after the
upgrade. The orphan-slot query shows the exact rows `0108` deletes. If any are
unexpected, record them before the deploy.

Recommended steps:

1. Take a verified backup (`npm run backup`) and record its manifest.
2. Restore that backup into a staging database, start the current release
   against staging, and confirm the server boots and `/api/health` answers 200.
3. Check the migration table on staging:
   `SELECT version, duration_ms FROM schema_migrations WHERE version >= '0107' ORDER BY version;`
4. Run the preflight queries on production and compare row counts with staging.
5. Deploy inside a low-traffic window. Migrations run during boot before the
   port opens. A failed migration rolls back its own transaction and stops the
   boot; fix the cause and restart.
6. After boot, run the verification queries below and
   `npm run check:control-agreement`.

## Post-upgrade verification

```sql
SELECT version, duration_ms, source
  FROM schema_migrations
 WHERE version >= '0107'
 ORDER BY version;

SELECT column_name
  FROM information_schema.columns
 WHERE table_name = 'purchase_invoices' AND column_name = 'status';

SELECT COUNT(*) AS non_posted_bills
  FROM purchase_invoices
 WHERE status <> 'POSTED';

SELECT a.attname
  FROM pg_index i
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
 WHERE i.indrelid = 'gl_opening_balance_slots'::regclass AND i.indisprimary;

SELECT COUNT(*) AS cheques_without_party
  FROM cheque_instruments
 WHERE party_id IS NULL;
```

Then open Accounting → Cheque Register and filter uncleared cheques without a
party. Finance fixes those on the cheque edit form (the party picker is enabled
while the cheque is not posted). If a cleared cheque with no party must be
posted, pick the party first; the control leg will then post to that party's
subledger.

## Rollback

Migrations are forward-only. To go back, stop the new release and restore the
pre-deploy backup. Do not delete rows from `schema_migrations` or edit a
migration file. `0108` deletes orphan opening slots by design; the backup is
the only way to get them back.
