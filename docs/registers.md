# Registers: one contract, one period controller

This is the guide that was missing. It records what a register is in this app,
the audit that exposed the gaps in the sales/VAT/returns registers, and the
rules to follow before adding or changing one. It is deliberately short enough
to read before coding and specific enough to settle the usual questions.

## 1. What counts as a register

A register is a read-only list of posted documents for one branch and one
period. It is not a form, not a dashboard and not a second ledger. It shows the
same figures the ledgers store, with the tax breakdown visible on the row, and
it never computes a statutory total of its own.

Every register has the same five parts:

1. **Gate** — a permission operation checked in the sidebar, the tab map and the
   server route. The screen is not a hidden URL.
2. **Scope** — one branch and one period, both driven by the header bar.
3. **Rows** — one posted document per row, with its taxable base and its VAT.
4. **Controls** — search, a status/rate filter where the documents have one.
5. **Honest empty/error state** — "no documents in this period", never a blank
   table that looks like a broken query.

## 2. One period controller: the header bar

The header owns the branch, the BS/AD display and the fiscal year. A register
MUST follow them; it must not draw a second fiscal-year selector.

- `useFiscalYearScope()` (`client/src/hooks/useFiscalYearScope.ts`) turns the
  header's selected year into `defaultFrom` / `defaultTo` in AD.
- `useAccountingScope()` seeds every accounting register's date field from it,
  and re-seeds when the header year changes.
- A register that owns its filter (Sales Invoices, Purchase Bills, Returns,
  Purchase VAT) uses `useRegisterPeriodFilter()`
  (`client/src/hooks/useRegisterPeriodFilter.ts`). It combines the header year,
  the seeded BS dimension and the month/quarter presets, so those five screens
  move together when the header year changes and a preset from the old year is
  cleared rather than applied to the new one.
- The BS month and quarter pickers list only the header year's **12 months**
  and **4 quarters**. Labels are names (`Baisakh`, `Q1 · Shrawan–Ashwin`), not
  `Baisakh 2082 BS` repeated twelve times. The fiscal year is not an option in
  the filter card; there is one fiscal-year control and it is in the header.
- The header list includes every year that has started, including an open year
  that has already ended: that is the year an operator must select in order to
  close it. Only an open year that has not begun is hidden.

The complete default is:

| Header year | From | To |
| --- | --- | --- |
| The year containing today | FY start | today |
| A closed/historical year | FY start | FY end |
| No year resolved yet | no start (inception) | today |

## 3. Audit findings (2026-12-05)

The screenshot that prompted this audit showed a branch named
`VAT Return Branch` and a filter card with a fiscal-year dropdown. Both were
symptoms, not features.

### 3.1 The branch is a leaked test fixture

`tests/vatReturn.api.test.ts` creates a branch per run:

```ts
const RUN = Math.random().toString(36).slice(2, 7).toUpperCase();
const BR = `VAT${RUN}`;   // e.g. VATSWLCH
```

`branches` is referenced by `gl_journals`, `gl_journal_lines`,
`gl_subledger_entries`, `gl_period_balances` and `transaction_logs` with
`ON DELETE RESTRICT`. The old cleanup deleted the invoices but not those ledger
rows, so `DELETE FROM branches` failed on every run; the failure was swallowed
by `.catch(() => undefined)`. Twenty-four `VAT Return Branch` rows had
accumulated in the development database, one per run.

Fixes in this change:

- the suite deletes the ledger rows before the branch (`cleanupBranch`);
- it sweeps any fixture-shaped leftovers at start and after (`VAT` + five
  upper-case characters, name exactly `VAT Return Branch`);
- the fixture branch is still created per run, so shards stay isolated.

To remove the rows already in a database, after confirming they are fixtures:

```sql
-- Inspect first: these must all be test fixtures.
SELECT id, code, name FROM branches
 WHERE name = 'VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$';

-- Then delete their ledger rows, then the branches (run inside a transaction).
BEGIN;
DELETE FROM gl_journal_lines   WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM gl_journals        WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM gl_subledger_entries WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM gl_period_balances WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM gl_party_period_balances WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM transaction_logs   WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM accounting_outbox  WHERE branch_id IN (SELECT id FROM branches WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$');
DELETE FROM branches           WHERE name='VAT Return Branch' AND code = id AND code ~ '^VAT[A-Z0-9]{5}$';
COMMIT;
```

The root cause was tests writing to the application database. The runner now
resolves a separate test database (`TEST_DATABASE_URL`, or `<database>_test`
derived from `DATABASE_URL`), refuses a URL that names the development database,
and `server/db.ts` repeats that refusal at import time. A suite that creates a
branch deletes every ledger row that references it first, then the branch.

### 3.2 Missing taxable and VAT columns

| Register | Group | Before | After |
| --- | --- | --- | --- |
| Sales Invoices Register | Sales & Customers | Grand total only | + Taxable, + VAT |
| Sales Returns Register | Sales & Customers | Total only | + Taxable, + VAT |
| Purchase Returns Register | Procurement & Purchasing | Total only | + Taxable, + VAT |
| Purchase Bills Register | Procurement & Purchasing | Taxable, VAT | unchanged |
| Purchase VAT Register (Input Tax) | Finance & Accounting | Purchase-only, bootstrap slice, no period filter, mislabelled as sales+purchase | Header-year window, 12 BS months/4 quarters, paged purchase-invoice source whose totals equal Purchase Bills for the same window |
| Monthly VAT Return | Finance & Accounting | Correctly reconciles both sides | unchanged |

The old "VAT Sales & Purchase Register" name was the real duplicate-looking
item: the screen only ever read purchase invoices. It is now named for what it
is, and the page points at the Sales Invoices register for output tax and at the
monthly VAT Return for the reconciliation.

### 3.3 Branch scope drifted from the header

Sales Invoices and Returns opened their branch filter on the first branch while
the header said **All Branches**, so the register silently reported one branch
under a consolidated heading. The Returns form could also hold `ALL` as its
posting branch (the select showed a branch name but the state did not), and the
server accepted any branch id, including one belonging to a different branch
than the original document — restocking and posting the note in the wrong
branch.

Fixes in this change:

- Sales Invoices, Returns and the Consumables register now open on the header's
  scope (`ALL` included) and follow a header branch switch, the same way
  Purchase Bills already did. The Consumables register also seeds its issue-date
  range from the header fiscal year: the server refuses a large-table read that
  carries neither a branch nor a bounded range (`SCOPE_REQUIRED`), so under an
  "All Branches" header an empty range made the first load a 400. Clearing the
  filters restores that year window instead of clearing the range to nothing;
- the Returns form only ever holds a concrete branch, follows the header until
  an invoice is chosen, then takes the invoice's own branch, and refuses to
  submit a consolidated or mismatched branch;
- `POST /api/sales-returns` and `POST /api/purchase-returns` refuse `ALL` and
  any branch that contradicts the original document, and derive the branch from
  that document when the request omits it.

## 4. NFRS / IRD checklist for a register

Before a register is called done, it must answer these:

1. **Cut-off** — rows are filtered by the document's own AD date, and the
   period resolves through `shared/bsReporting.ts` (never a second calendar).
2. **Tax split** — every money row exposes `taxableAmount` and `vatAmount`
   (and `nonTaxableAmount` where the document has exempt lines). A grand total
   alone is not a VAT register.
3. **Returns are reductions** — a credit/debit note is shown as its own document
   with its own tax, never netted into the original invoice.
4. **Party identity** — the PAN shown on a VAT row comes from the party master,
   not from a free-text bill number; a missing PAN is visible and counted.
5. **Posted only** — cancelled documents stay visible with their status, and do
   not silently leave the annex; the monthly return explains the difference.
6. **One source of truth** — the register reads the ledger/document table; it
   does not recompute VAT from line prices at render time.
7. **Export parity** — the CSV/print columns include the same taxable and VAT
   figures as the screen. An export that drops a tax column is not compliant.
8. **Permission** — the operation exists in `permissionMatrixData.ts`, the
   sidebar gate, the tab gate and the server route.
9. **Branch scope** — the server applies the branch predicate in SQL; the client
   does not filter a company-wide payload down to a branch.
10. **Guide** — if the register needs an accounting policy (VAT rate, PAN rule,
    period lock), the screen links to or names it; it does not assume the
    operator remembers a previous screen.

## 5. Adding or changing a register

1. Find the existing register family. Sales-side documents belong to
   `SalesInvoices`/`ReturnsRegister`; purchase-side to `PurchaseInvoices`; ledger
   statements to `components/accounting/*` with `AccountingRegisterShell`.
2. Add the row to the family's table. Reuse its FilterCard, `PeriodRangeField`
   and export helper; do not build a second filter card.
3. If it reads a period, use `useRegisterPeriodFilter()` for an operational
   register, or `useAccountingCalendarScope()` + `useAccountingScope()` for a
   ledger register. Both follow the header year and offer its 12 months/4
   quarters. Do not add a fiscal-year dropdown.
4. If it shows money, add the taxable/VAT columns and the matching export
   columns in the same change.
5. Add the permission operation, sidebar entry, tab map entry and server
   `requirePermission` in one change. A screen without all four is not shipped.
6. Extend `tests/registerLayout.guard.test.ts` if you added a new register file;
   it is the exhaustive list the layout scanners walk.
7. Run `npm run typecheck`, the register tests, and `npm run ci:local`. If you
   added a test file, update the shard plan and the documented test count
   (`npm run shards:build`, `npm run docs:sync-tests -- <count>`).

## 6. What this change did not fix

- Tests now run on their own database: `TEST_DATABASE_URL` when set, otherwise
  `<database>_test` derived by the runner, which creates it and applies
  `scripts/schema.sql`. Both the runner and `server/db.ts` refuse the
  development database.
- Status, vendor and search filters still live in each register's local state.
  The period is shared through `useRegisterPeriodFilter()` and the branch filter
  opens on the header scope, but the controls around them are not one scope
  object yet.
