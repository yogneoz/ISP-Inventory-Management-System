# Accounting audit remediation (2026-12-22)

Status: **complete**. Source: static audit of the accounting module done on
2026-12-22 (10 findings). Work in WSL clone `/home/clientadmin/isp-live`.

## Findings and fixes

| # | Sev | Finding | Fix | Status |
|---|---|---|---|---|
| A1 | High | VAT carry-forward revives an old credit | Select the latest filed return before the period and use its carry-forward even when 0 | [x] |
| A2 | High | Cleared cheque loses the customer/supplier ID | Store the party id on the cheque instrument and pass it on the control leg | [x] |
| A3 | High | Cheque clearance settles any linked invoice without checks | Validate invoice status, party, branch and remaining balance before posting/settling | [x] |
| A4 | High | Opening-balance edits fail or post to the wrong year | Scope opening slots/source ids per fiscal year and post into the selected year | [x] |
| A5 | Medium | Journal delete bypasses period, year and source rules | Restrict delete source types and enforce open period/year inside the transaction | [x] |
| A6 | Medium | Direct payroll post skips loan recovery | Call loan recovery in the direct path or refuse loan deductions | [x] |
| A7 | Medium | Manual journal endpoint accepts server-owned fields | Whitelist manual journal fields and force server-owned source fields | [x] |
| A8 | Medium | Accounting outbox can double-post under concurrency | Claim rows with locking/status lease and conditional status updates | [x] |
| A9 | Low | VAT filing date stores the period end date | Store the actual filing date (validated input or business date) | [x] |
| A10 | Low | Fiscal opening routes return raw error text | Return generic 500 messages and log details on the server | [x] |

## Implementation notes

- A1: `VAT_CARRY_FORWARD_SQL` now reads the most recent `FILED` return before the period even when its `credit_carried_forward` is zero.
- A2: Added nullable `cheque_instruments.party_id` in `scripts/schema.sql` and migration `0108_accounting_audit_remediation.sql`; sales/procurement capture pass the invoice party id; manual cheque create/patch accepts optional `partyId`; register returns `partyId` and keeps `party` in the correct column order.
- A3: Cheque clearance locks the linked invoice in the instrument branch and checks direction/doc type, invoice `POSTED` status, unpaid balance, and party identity before settling. Purchase invoices now carry `status` (`POSTED`/`CANCELLED`) via `scripts/schema.sql` and migration `0109_purchase_invoice_status.sql`, so cancelled purchase invoices are refused too.
- A4: `gl_opening_balance_slots` primary key is `(branch_id, source_key, fiscal_year_id)` with a fiscal-year FK; opening source ids include the fiscal year; stock/vendor routes pass the selected year; GL/customer accepts optional `fiscalYearId`; UI sends `selectedFyId`.
- A5: Journal delete accepts only `MANUAL`, `CASH_RECEIPT`, `CASH_PAYMENT`, `CASH_BANK`; open fiscal year and open period are checked in the delete transaction.
- A6: `post_payrollRun` calls `applyPayrollLoanRecoveries` and audits `RECOVER_HR_EMPLOYEE_LOANS` when recoveries exist.
- A7: Manual journal route builds an explicit payload, restricts source types to the four manual types, and forces `sourceId`/`reversalOfId` to null.
- A8: Outbox flush locks each owed row (`FOR UPDATE`) inside the posting transaction, marks `POSTED` in the same transaction, and guards `MARK_POSTED`/`MARK_FAILED` with `status IN ('QUEUED','FAILED')`.
- A9: VAT filing accepts validated `filedOnAD` (YYYY-MM-DD real date) and defaults to `businessDateAD()`; the stored filed date is the actual date.
- A10: All five fiscal opening route 500 responses return fixed generic text; details remain in server logs.

## Follow-up review (fresh eyes)

| # | Finding | Fix | Status |
|---|---|---|---|
| R1 | A manual journal that already had a posted reversal could still be deleted, leaving the contra unbalanced | Lock the journal inside the delete transaction and refuse delete when a reversal exists | [x] |
| R2 | Concurrent failures could push an outbox row past the 10-attempt cap | Guard `OUTBOX_MARK_FAILED_SQL` with `attempts < 10` | [x] |
| R3 | Outbox recovery from an existing journal left `journal_no` empty | Select the existing journal number in `JOURNAL_SOURCE_EXISTS_SQL` and carry it to the POSTED row | [x] |
| R4 | Opening zero/removal paths repeated fiscal-year checks; manual source list was duplicated; cheque settlement had a redundant flag | Share fiscal-year and lock helpers, share `MANUAL_JOURNAL_SOURCES`, and remove the unused flag | [x] |
| R5 | VAT filing date accepted a valid date prefix with trailing text | Validate the whole trimmed string as `YYYY-MM-DD` | [x] |
| R6 | Editing a posted cheque from the register sent locked money fields, so the server refused notes/bank corrections | Send only the allowed fields (`bankName`, `memo`, `clearedOn`) for a posted cheque | [x] |

## Verification

- `npx tsc --noEmit` — pass.
- Focused tests (real PostgreSQL, test database):
  - `tests/vatReturn.api.test.ts` — 7/7 pass (includes zero-credit carry-forward and strict filed-date checks)
  - `tests/accountingOutbox.api.test.ts` — 6/6 pass (includes parallel flush once-only and stale-row journal-number recovery checks)
  - `tests/chequeRegister.api.test.ts` — 20/20 pass (includes party id, sales and purchase settlement, and cancelled/paid/overpaid/wrong-party refusals on both sides)
  - `tests/accounting.api.test.ts` — 22/22 pass (includes manual source spoof, delete period/source guards, and refusal to delete a reversed journal)
  - `tests/accountingOpeningClosing.api.test.ts` — 12/12 pass (includes selected-year opening with another year present and generic 500 messages on all five fiscal opening routes)
  - `tests/payrollAccounting.api.test.ts` — 21/21 pass (includes direct-path HR loan recovery)
  - `tests/fiscalOpeningBranchScope.test.ts` — 9/9 pass
  - `tests/vatReturnWindow.api.test.ts` — 3/3 pass
  - `tests/authorization.audit.test.ts` — 17/17 pass
  - `tests/schemaMigrations.test.ts` — 3/3 pass
  - `tests/schemaSnapshot.test.ts` — 5/5 pass
  - `tests/schema.drift.guard.test.ts` — 2/2 pass (after applying migration 0108 to the test database)
  - `tests/schemaSource.parity.test.ts` — 6/6 pass
  - `tests/migrationChecksums.test.ts` — 11/11 pass
- Static guards passed: `check:no-inline-sql`, `check:audit-await`, `check:branch-predicates`, `check:imports-declared`, `check:partitions`.
- Full test suite not run locally (too heavy per `AGENTS.md`).
- Migrations `0108_accounting_audit_remediation.sql` and `0109_purchase_invoice_status.sql` are applied automatically by server boot; both were applied to the local test database only for the drift-guard check.

## Acceptance checks

- [x] Focused tests for each changed module pass
- [x] `npx tsc --noEmit` passes
- [x] Static guards pass (inline SQL, audit await, branch predicates, imports)
- [x] Work note statuses and verification notes updated


## Follow-up findings and fixes (2026-12-22)

| # | Finding | Fix | Status |
|---|---|---|---|
| F1 | `purchase_invoices.status` existed but no route or screen could set `CANCELLED` | Added `POST /api/purchase-invoices/:id/cancel`, transactional stock/serial/ledger/PO reversal, status badge and cancel action in the purchase register; blocks live vendor payments, paid amounts and live purchase returns | [x] |
| F2 | Manual cheque forms could not carry a party id, and edits sent locked fields | Added the shared searchable customer picker and a supplier picker to the cheque form; manual create sends `partyId`; all edits send only changed fields (posted cheques still only send bank/memo/clearedOn) | [x] |
| F3 | Outbox rows parked at 10 attempts had no screen, alert or recovery action | Added branch-scoped pending/failed monitor, summary alert and controlled requeue endpoint/action in Posting Rules; requeue resets attempts/last_error and writes an audit row | [x] |
| F4 | Next-year opening balances could be partially saved with no warning before close | Added per-year/branch `opening-readiness` API and closing-wizard diagnostic that lists missing GL/customer/stock/vendor registers | [x] |
| F5 | Direct posting routes might skip side effects that draft posting calls | Audited direct vs draft pairs: payroll was the only duplicate posting orchestration; direct path also skipped the shared TDS-eligibility check. Both payroll paths now share one posting helper (journal + loan recovery + audit); purchase/sales return direct and approve paths already share their effect helpers | [x] |
| F6 | VAT filing screen did not send `filedOnAD`, and audit detail omitted it | Added filing-date field to the VAT return screen and API payload; `FILE_VAT_RETURN` audit detail now records the filing date | [x] |

### Follow-up verification

- `npx tsc --noEmit` — pass.
- `tests/vatReturn.api.test.ts` — 7/7 pass (includes filing-date audit assertion).
- `tests/accountingOutbox.api.test.ts` — 7/7 pass (includes parked-row monitoring and controlled requeue).
- `tests/accountingOutboxMonitor.api.test.ts` — pass (HTTP monitor/requeue: branch scope, gl-view/gl-post permissions, parked-row reset).
- `tests/purchaseWarrantyCapture.api.test.ts` — 8/8 pass (includes purchase cancel status, stock reversal, compensating movement row, repeat-cancel and paid-invoice refusal).
- `tests/accountingOpeningClosing.api.test.ts` — 13/13 pass (includes opening-readiness missing-register list and branch-scope refusal).
- `tests/payrollAccounting.api.test.ts` — 21/21 pass (shared payroll posting helper).
- `tests/chequeRegister.api.test.ts` — 20/20 pass (party id persistence and clearance checks).
- `tests/procurement.repo.test.ts` — pass.
- Static guards passed: `check:no-inline-sql`, `check:audit-await`, `check:branch-predicates`, `git diff --check`.

## Fresh review fixes (2026-12-22)

- Purchase cancel uses one locked invoice read; cancelled bills are excluded from purchase totals, VAT rows and purchase analysis, and payment/return endpoints refuse them.
- Outbox requeue accepts only failed or parked rows (10 attempts), rejects malformed ids, and the UI requeues only those rows. Empty branch scope sees no rows.
- Cheque linked party clears when the filing branch changes. Opening readiness and closing VAT diagnostics ignore cancelled bills; repeated opening-readiness conditions are simplified.
- Payroll side-effect helper returns only the journal; VAT filing audit detail extracts the filing date once.
