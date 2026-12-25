# Ledger-posting audit — payroll, fixed assets, stock valuation, returns, year-end close

_Date: 2026-12-23 · Read-only static audit at `main` `0125b46` (PR #97 merged).
No code changed in the audit pass. No concurrency test was executed in that
pass; every finding below cites the source lines that showed the gap._

**Status (2026-12-24): all six findings L1–L6 are fixed.** PR #99 (`fbc1d55`)
and PR #100 (`f3a3086`) derive the party and money values from the locked
original invoice, refuse cancelled sales invoices, and keep the invoice lock,
over-return check, insert/approval and posting in one transaction. The
concurrency proof is in `tests/returnsPostingGuards.api.test.ts` (parallel HTTP
returns for sales and purchases).

## Why this audit

The 2026-12-22 accounting audit
([worklist/2026-12-22-accounting-audit-remediation](../worklist/2026-12-22-accounting-audit-remediation/README.md))
found 10 issues, four High, and a fresh-eyes pass found six more. This pass asks
the same questions of the other modules that post to the same ledger and share
its period locks: **payroll, fixed assets, stock valuation, purchase/sales
returns, and year-end close.**

Method: read each posting path, its SQL constants, and its HTTP controller. Look
for the failure shapes the accounting audit found: source-owned fields accepted
from the request, missing lifecycle checks, reads outside the transaction that
posts, and unlocked/idempotency gaps.

## Findings

| # | Sev | Area | Finding | Fix shape | Status |
| --- | --- | --- | --- | --- | --- |
| L1 | High | Sales returns | A sales return takes the customer from the request body, not from the original invoice. `post_salesReturns` builds `newRet` with `customerId: req.body.customerId \|\| null` and `customerName: req.body.customerName \|\| 'Walk-in Customer'` (`server/src/controllers/sales.controller.ts:1017-1018`). `postSalesReturnJournal` posts the AR control leg with those values (`server/src/services/returnPosting.service.ts:120-140,190-200`). | Read the invoice customer in `SR_LOCK_INVOICE_SQL`; refuse a body customer that differs and always post the invoice party. | Fixed (#99) |
| L2 | High | Purchase returns | A purchase return prefers the request body supplier over the invoice: `supplierId: req.body.supplierId \|\| invoiceRow.supplierId` and `supplierName: req.body.supplierName \|\| invoiceRow.supplierName` (`server/src/controllers/procurement.controller.ts:2149-2150`). The AP control leg uses those values. | Select `supplier_id` and `supplier_name` with the invoice lock; refuse a mismatch and always post the invoice supplier. | Fixed (#99) |
| L3 | High | Sales and purchase returns | Return values are computed from request line prices, not from the original invoice. Both handlers call `computeBillTotals(items, ...)` on `req.body.items` (`sales.controller.ts:925-928, 983-1010`; `procurement.controller.ts:2097-2100, 2144-2168`). The original invoice line price, discount and tax rate are not used except for missing tax category on sales lines. `applyPurchaseReturnEffects` then relieves inventory at `billLineNetAmounts(items)` from the same request lines (`procurement.controller.ts:2034-2044`). | Derive each return line's unit price/discount/tax from the original invoice (or reject a mismatch) and cap the return total at the invoice line value; the over-return check must use the same server-side values. | Fixed (#99) |
| L4 | High | Sales and purchase returns | Concurrent returns can exceed the sold/invoiced quantity. The over-return count runs on `pgPool` outside the insert transaction: `SR_RETURNED_QTY_SQL` loop + `srValidateAgainstInvoice` at `sales.controller.ts:1041-1047`, then `withTransaction` at `1058-1064`; same pattern at creation for purchase returns (`procurement.controller.ts:2194-2201`, `2215-2221`) and at draft approval for both (`sales.controller.ts:1272-1283`, `procurement.controller.ts:2405-2414`). `SR_LOCK_INVOICE_SQL` and `PR_LOCK_INVOICE_SQL` end in `FOR UPDATE`, but on a pool query with autocommit the lock is released at statement end and never held across the check and insert. | Open one transaction, `SELECT ... FOR UPDATE` the original invoice, run the returned-quantity query and validation on that same client, then insert and apply effects before commit. Do the same on draft approval. Add a two-connection parallel test. | Fixed (#99, #100) |
| L5 | Medium | Sales returns | A sales return can post against a cancelled invoice. `post_salesReturns` never checks `invoiceRow.status`, and `SR_LOCK_INVOICE_SQL` (`server/src/models/sales.repo.ts:524-525`) does not select `status`. Cancelling an invoice refuses while posted returns exist (`SI_BLOCKING_RETURNS_SQL`), but a return created after the cancellation still restocks stock and posts a contra sale. Purchase returns already refuse a cancelled bill (`procurement.controller.ts:2125`, approval at `2401`). | Add `status` to `SR_LOCK_INVOICE_SQL` and refuse a return when it is not `POSTED`, at creation and at approval. | Fixed (#100) |
| L6 | Medium | Sales returns | The sales return handler reads the in-memory bootstrap mirror before PostgreSQL: `salesInvoices.find(...)` at `sales.controller.ts:937-941`, and only queries the database when the row is missing or has no items (`944-949`). A stale mirror can supply old items, customer, branch or status while the database row has moved. The purchase return handler already queries PostgreSQL first (`procurement.controller.ts:2110-2115`). | Query the locked invoice from PostgreSQL first when connected; use the mirror only as the offline/demo fallback. | Fixed (#99) |

## Reviewed with no new finding

| Area | What was checked | Result |
| --- | --- | --- |
| Payroll posting | Direct and approved-draft paths share `postPayrollRunSideEffects` (`server/src/controllers/payroll.controller.ts:1641-1680`), which checks TDS eligibility, posts the journal and applies loan recovery. Draft post and pay lock the run row (`PAYROLL_RUN_LOCK_ROW_SQL`); loan recovery locks active loans `FOR UPDATE OF l` (`server/src/models/hrEmployeeLoans.repo.ts:148-159`) and the ledger path locks year then period through `postJournal`. Payroll payments cap the amount at the outstanding net and lock the run row. | No gap found. |
| Fixed assets | The depreciation run takes one advisory lock per branch and period, checks period status, claims each `(asset, period)` in `fixed_asset_depreciation_postings` before posting, and posts all assets in one transaction (`fixedAssets.controller.ts:630-810`). `postJournal` re-checks the open period and year under `FOR SHARE`, so the unlocked pre-check cannot slip a posting into a closed month. Voiding checks posted depreciation and reverses through the posting service. | No gap found. |
| Stock valuation | `postStockValueJournal` uses caller-read weighted-average costs; stock moves read the locked `inventory_stock` row in the same transaction. The inventory reconciliation service is read-only. The return paths that relieve/restock stock inherit findings L2–L3 on party and value. | No separate gap found. |
| Year-end close | `closeFiscalYear` locks the fiscal-year row `FOR UPDATE` and takes a per-year advisory lock, refuses a closed year, an existing `YEAR_END_CLOSE` journal or an existing snapshot, then posts closing journals through `postJournal` (`accountingClosing.service.ts:478-660`). The cumulative P&L sweep is documented on `FISCAL_YEAR_PNL_BALANCE_ROWS_SQL`. | No gap found; the single-shot guard holds under the row lock. |

## Suggested remediation order (completed)

1. **L1, L2** — done in PR #99: a body party that differs from the invoice is
   refused, and the journal always posts the invoice party.
2. **L3** — done in PR #99: `deriveReturnItemsFromInvoice` rebuilds each line
   from the original invoice; `tests/returnsPostingGuards.api.test.ts` pins it.
3. **L4** — done in PR #100 and #99: the invoice row lock, returned-quantity
   check, insert/approval and effects share one transaction; parallel HTTP
   calls in `tests/returnsPostingGuards.api.test.ts` prove it.
4. **L5, L6** — done in PR #100: `SR_LOCK_INVOICE_SQL` selects `status` and
   both create and approval refuse a non-POSTED invoice; connected mode reads
   the locked invoice from PostgreSQL first.

## Limits

This pass read the current code and SQL. It did not run a concurrent-return
experiment, query a production database, or change a test. Each finding names
the source lines to verify; a remediation round should add a failing test first
for L4 (two connections) and L1/L2 (a request naming another party).
