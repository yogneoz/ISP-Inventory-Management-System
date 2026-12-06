# VAT return — scoped plan

**Status: Milestone 1 implemented (2026-12-03); see §13 for what shipped.** Vendor TDS, multi-currency,
journal maker-checker and the rest of the finance shortlist stay out of scope; §11 records
what the same inspection found about them so the next plan starts from facts.

The target is one thing: **a monthly VAT return that ties to the ledger, can be filed, and
cannot be quietly falsified afterwards.** The purchase-side register that exists today is the
input half of that document, not the document.

## 1. What the tree already provides (inspected)

| Area | Today |
|---|---|
| Output VAT | `postSalesInvoiceLedger` (`server/src/services/invoicePosting.service.ts:158`) credits `TAX_OUTPUT` by `invoice.vatAmount`; revenue is `grandTotal − vatAmount`. **5210** `VAT Payable / Output VAT`, `postingRole: 'TAX_OUTPUT'` (`server/src/config/nfrsChart.ts:720-724`). |
| Input VAT | `postPurchaseInvoiceLedger` (`invoicePosting.service.ts:201`) debits `TAX_INPUT`. **2210** `VAT Receivable / Input VAT Credit`, `postingRole: 'TAX_INPUT'` (`nfrsChart.ts:433-441`). |
| Returns | `postSalesReturnJournal` debits `TAX_OUTPUT` ("output VAT reversed", `server/src/services/returnPosting.service.ts:174`); `postPurchaseReturnJournal` credits `TAX_INPUT` ("input VAT reversed", `returnPosting.service.ts:226`). Four posting paths, all carrying `sourceType`/`sourceId` on the journal. |
| Documents | `sales_invoices` / `purchase_invoices` / `sales_returns` / `purchase_returns` each carry `taxable_amount`, `vat_amount`, `non_taxable_amount`, `grand_total`, `status`, `fiscal_year_id`, `items JSONB` (`scripts/schema.sql:890-930`, `519-566`, `956-999`, `1003-1050`). Line items carry `taxRate` (`client/src/types/index.ts:184`), so 13% vs 0% is line-addressable. |
| Periods | `gl_periods` is a calendar month keyed `YYYY-MM` (`scripts/schema.sql:2135-2151`), `UNIQUE (fiscal_year_id, period_key)`, `status OPEN/CLOSED`; every journal names its `period_id`. `periodBounds()` / `periodKeyForDate()` already validate the key (`server/src/services/accounting.service.ts:288-305`). Close/reopen is `POST /api/accounting/periods/:id/close|reopen` under `gl-close` (`server/src/routes/accounting.routes.ts:483-486`). |
| Purchase register | `client/src/features/finance/VatRegister.tsx` — purchase invoices only, filtered client-side off the bootstrap `PurchaseInvoice[]`, CSV export `IRD_Nepal_VAT_Register` with columns `Tax Invoice #, Date (AD), Date (BS), Supplier Name, PAN / VAT #, Taxable Subtotal, VAT n%, Grand Total, Status` (`VatRegister.tsx:66`). |
| Rate | One company-wide rate from `company_profile.default_tax_rate` via `getDefaultTaxRate()` (`client/src/utils/taxConfig.ts`), never hard-coded in labels — except the export's PAN fallback, below. |

**Absent, confirmed by search:** no `vat_return`/`vatReturn` identifier anywhere in `server/src`
or `client/src`; no output-side register; no filing record; no period/carry-forward logic.

## 2. The gap, stated plainly

The ledger knows the answer and the documents know the answer, but nothing compares them, and
nothing can be filed.

1. **No output side.** Sales invoices reach 5210 and stop there. There is no screen or query
   that says what was collected in a month.
2. **No month.** The register is a filtered list of every purchase invoice ever loaded, not a
   period of assessment.
3. **No netting.** The IRD return asks for output minus input with **credit carried forward**
   when input exceeds output. Neither figure is computed anywhere.
4. **No tie to the ledger.** The register reads operational documents; 2210/5210 are written
   by the posting services. An invoice cancelled or backdated produces two numbers that were
   never compared.
5. **No filing lock.** Nothing records that a month was filed, by whom, on what figures, so a
   late edit silently changes a number that has already gone to IRD.
6. **A hard-coded supplier PAN.** `VatRegister.tsx:72` exports `SupplierPAN:
   inv.vendorBillNumber || '600123987'` — the vendor bill number as the supplier's PAN, then a
   literal PAN when that is empty. The same fallback prints in the table body at `:241`. Any return built on this data inherits the defect, so it is fixed inside this
   scope.

## 3. Decisions

- **D1 — Documents are the source, the ledger is the check.** Output/input VAT come from
  `status = 'POSTED'` invoices and returns dated in the period, not from the GL, because a
  return reports documents (tax invoice numbers, supplier PANs). The GL movement on 5210/2210
  for the same period is computed alongside and shown as a difference that must be zero. The
  register is never "reconciled by hand".
- **D2 — Company-level return, branch breakdown as information.** A VAT registration is one
  PAN, so there is one return per period, not one per branch; the payload carries a per-branch
  split for internal review. (Open question 1.)
- **D3 — One period = one `gl_periods` row.** No new period concept, no fiscal-year arithmetic;
  `periodBounds()` validates the key and `gl_periods.status` is what a filing requires.
- **D4 — Filing requires a closed period, and filing is separate from closing.** Close stops
  posting; file records the figures. Filing an OPEN period is refused with a message naming
  the close action.
- **D5 — A filed return is immutable and the draft is not.** DRAFT rows recompute on every
  read (nothing is cached to go stale). Filing writes the snapshot, the per-bucket totals and
  the GL figures into the row. Unfiling is an explicit, audited action with a reason, and it
  does not reopen the period.
- **D6 — Credit, not refund.** Input above output produces `credit_carried_forward`, which
  becomes next month's `credit_brought_forward`. Refund claims stay manual (out of scope).
- **D7 — Export is client-side,** with `exportToCSV` from the same payload the screen shows,
  matching how the existing register exports. No server CSV endpoint.

## 4. Schema delta

One table, appended to `scripts/schema.sql` and mirrored in `server/src/boot/dbBoot.ts`
migrations (the boot path already adds columns with `ADD COLUMN IF NOT EXISTS`).

```sql
CREATE TABLE IF NOT EXISTS vat_returns (
    id VARCHAR(50) PRIMARY KEY,
    return_number VARCHAR(60) UNIQUE NOT NULL,        -- 'VAT-2026-07'
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,                   -- YYYY-MM, copied for listing
    status VARCHAR(10) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'FILED')),
    -- Snapshot: written by the filing action, zero on a draft (a draft recomputes).
    output_vat NUMERIC(14,2) NOT NULL DEFAULT 0,
    input_vat NUMERIC(14,2) NOT NULL DEFAULT 0,
    credit_brought_forward NUMERIC(14,2) NOT NULL DEFAULT 0,
    net_payable NUMERIC(14,2) NOT NULL DEFAULT 0,
    credit_carried_forward NUMERIC(14,2) NOT NULL DEFAULT 0,
    taxable_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
    zero_rated_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
    exempt_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
    taxable_purchases NUMERIC(14,2) NOT NULL DEFAULT 0,
    zero_rated_purchases NUMERIC(14,2) NOT NULL DEFAULT 0,
    exempt_purchases NUMERIC(14,2) NOT NULL DEFAULT 0,
    gl_output_vat NUMERIC(14,2) NOT NULL DEFAULT 0,   -- movement on 5210 in the period
    gl_input_vat NUMERIC(14,2) NOT NULL DEFAULT 0,    -- movement on 2210 in the period
    filed_at TIMESTAMP WITH TIME ZONE,
    filed_on_ad DATE,
    filed_by VARCHAR(150),
    acknowledgement_no VARCHAR(100),
    note TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT vat_returns_period_uq UNIQUE (period_id),
    CONSTRAINT vat_returns_filed_ck CHECK ((status = 'FILED') = (filed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_vat_returns_period ON vat_returns(period_key);
```

`vat_returns` is not partitioned, so `return_number` can be a plain `UNIQUE` — it does not need
a `document_identity_registry` row (that table exists for partitioned documents,
`scripts/schema.sql:657-665`).

No change to `gl_journals`, `gl_periods`, or any invoice table.

## 5. Server

| File | Contents |
|---|---|
| `server/src/models/vatReturn.repo.ts` (new) | SQL only — `check:no-inline-sql` is a gate, so every query lives here: period documents by type, wave of totals, GL movement on the two accounts, the return row by period, insert/update-on-file/unfile. |
| `server/src/services/vatReturn.service.ts` (new) | Bucketing, credit carry, GL-vs-document difference, filing rules (D4–D6), audit via `logAuditEvent`. Reuses `periodBounds()` for key validation and the 2210/5210 `postingRole` lookup rather than hard-coding account codes. |
| `server/src/controllers/vatReturn.controller.ts` (new) | Request parsing (period key, branch filter, annex cursor), response shape. Thin, like the statements controllers. |
| `server/src/routes/accounting.routes.ts` | Three routes beside the statements block (`:521-616`). |

```
GET  /api/accounting/vat-return?periodKey=2026-07[&branchId=…]   gl-view
GET  /api/accounting/vat-return?periodKey=2026-07&cursor=…       gl-view   (annex page)
POST /api/accounting/vat-return/:periodKey/file                  gl-close
POST /api/accounting/vat-return/:periodKey/unfile                gl-close
```

`GET` payload:

```
period: { key, startDateAD, endDateAD, status: OPEN|CLOSED, filed: null | {at, on, by, ack} }
totals: { outputVat, inputVat, creditBroughtForward, netPayable, creditCarriedForward,
          taxableSales, zeroRatedSales, exemptSales,
          taxablePurchases, zeroRatedPurchases, exemptPurchases }
reconciliation: { documentOutput, glOutput, outputDifference,
                  documentInput,  glInput,  inputDifference, accounts: {output:'5210', input:'2210'} }
branches: [{ branchId, branchName, outputVat, inputVat, netPayable }]
annex: { rows: [{ kind: SALES_INVOICE|PURCHASE_INVOICE|SALES_RETURN|PURCHASE_RETURN,
                  docNumber, docDateAD, docDateBS, partyName, partyPan, rateBucket,
                  taxable, vat, total }], nextCursor }
```

Totals and reconciliation are always complete; only the annex paginates (a month's documents,
200 a page). A FILED period returns the snapshot instead of recomputing, and the annex is then
read from the documents as they stood on `filed_on_ad` — if a document in that period changed
after filing, the screen says so instead of silently disagreeing with the filed figures.

**Rate bucketing.** `vat_amount > 0` and every line at the configured rate → taxable; all lines
at 0% → zero-rated; `non_taxable_amount > 0` lines → exempt. Documents whose `items` cannot
carry a rate (imported rows) fall back to `vat_amount > 0`, and the row is marked `rateFrom:
'amount'` so the screen can flag it rather than pretend.

**Filing rules.** `POST …/file`: 409 if already filed; 409 with the close action named if the
period is `OPEN`; 400 if any annex document lacks a counterparty PAN (a warning the operator can
override with `note`, because an unregistered supplier is a legitimate case); then one
transaction that writes the snapshot, the GL figures and the audit row.

## 6. Client

- `client/src/features/finance/VatReturn.tsx` (new): period picker (defaults to the last closed
  month), the totals block with credit carried forward explained in one line, the reconciliation
  strip (documents vs ledger, difference in red unless zero), the branch split, the paginated
  annex with the four document kinds, `File return` / `Unfile` behind `gl-close`, and
  `Export CSV` / print through `exportToCSV` + `DocumentLetterhead` like the register.
- The reporting calendar (dual-date Phase 3, 2026-12-03): the registers built on
  `AccountingRegisterShell` (trial balance, profit & loss, balance sheet, cash flow, BS ledger
  summary) carry the company's AD ⇄ BS toggle and BS month/quarter/fiscal-year presets, resolve
  through `shared/bsReporting.ts` and render the `window` the endpoint returns. This screen keeps
  its own `gl_periods` month picker on purpose: a VAT **filing** period is a calendar month, and a
  BS month can straddle two of them, so the return keeps filing on `periodKey` and reports its
  annex rows in BS dates. Moving the VAT reporting view onto the shared window is a separate
  change; no VAT behaviour changed in Phase 3.
- Registration points, all of which the existing screen touches and therefore all of which this
  screen must touch: `client/src/routes/lazyScreens.ts`, `screenPreload.ts`,
  `screenRoutes.tsx`, `client/src/routes/appPaths.ts`, `client/src/routes/tabPermissions.ts`,
  `client/src/components/layout/Sidebar.tsx` (`NavTab` union + list + nav item),
  `client/src/features/settings/permissionGroups.ts`, `client/src/utils/permissionMatrixData.ts`,
  and the closing wizard's screen map (`FiscalYearClosingWizard.tsx:151,445`).
  Tab id `vat-return`, path `/finance/vat-return`.
- `client/src/services/api/accounting.ts`: `fetchVatReturn`, `fileVatReturn`, `unfileVatReturn`.
- `client/src/features/finance/VatRegister.tsx`: fix the PAN export (§2.6) — supplier PAN from
  the supplier master, blank when absent, and a `Missing PAN` count in the header so the gap is
  visible before it reaches a return. Requires `panVatNumber` on the bootstrap purchase-invoice
  payload (`server/src/models/masterdata.repo.ts` join + `client/src/types/index.ts`).

## 7. Permissions

| Action | Operation |
|---|---|
| View the return, export, print | `gl-view` |
| File, unfile | `gl-close` |
| The existing register's data | unchanged (`vat-register`) |

No new permission id: closing a period and filing its return are the same privilege, and a new
id would need matrix, group and seed updates for no added control.

## 8. Test proof

`tests/vatReturn.api.test.ts`, modelled on `tests/accountingStatements.api.test.ts` (real Express
app, real PostgreSQL, dedicated branch, dates in July 2026 so parallel suites cannot pollute the
period, `purgeAuditLogs` teardown).

1. **Totals.** Post through the real routes: a 13% sales invoice, a 0% sales invoice, a purchase
   invoice, a sales return and a purchase return. Assert output, input, net payable, and each
   rate bucket; assert a second, earlier month is genuinely zero so the numbers cannot be
   hard-coded.
2. **Credit carry.** Input above output in month 1 → `creditCarriedForward` set, `netPayable` 0;
   month 2 shows it as `creditBroughtForward` and nets it.
3. **Reconciliation is real.** Document totals equal the 5210/2210 movement; then post an
   unrelated manual journal against 5210 and assert the difference appears instead of zero, and
   that a journal on an unrelated account does not move it.
4. **Status filters.** A `DRAFT` return and a `CANCELLED` invoice are excluded; a cancelled
   invoice whose compensating journal lands in the *same* period nets to zero on both sides.
5. **Filing.** File a closed period → snapshot stored, immutable under a re-read; second file →
   409; file an OPEN period → 409 naming the close action; unfile without `gl-close` → 403;
   unfile with a reason → snapshot cleared, period still `CLOSED`, audit row present.
6. **Cross-period cancellation edge.** Cancel an invoice from month 1 during month 2 and assert
   the reconciliation difference is *reported*, not swallowed (see §10).

New file means a shard-plan rebuild (`npm run shards:build`) and `npm run check:shard-plan` must
stay green; `npm run test:durations` picks the file up. No change to
`scripts/testDbExclusive.mjs` — this suite does not act on the database as a whole.

## 9. Rollout

1. Schema + boot migration; `npm run integrity:check`.
2. Repo → service → routes, with the API test red first.
3. Screen + registration points; register PAN fix.
4. `npx tsc --noEmit`, `npm run check:no-inline-sql`, `npm run check:shard-plan`, the new suite.
5. `npm run docs:sync-tests -- <n>` for the new count; update §6 P5 of
   `docs/accounting-module-review.md` to point here.

## 10. Out of scope, and one known edge

Not in this plan: refund claims, e-invoicing/CBMS upload, customs VAT on imports, withholding on
imports, per-branch returns, multi-currency VAT, and any change to how invoices post.

**The edge:** `sales_invoices` cancellation leaves the original journal POSTED and appends a
compensating `SALES_INVOICE_CANCELLED` journal. If both fall in the month being filed, documents
and ledger agree. If the cancellation lands in a *later* month, the filed month's ledger movement
still includes the cancelled invoice while the document list no longer does — and the return is
right to show that as a difference rather than net it away. The month is corrected with a sales
return (credit note) in the period where the cancellation happened; the screen links to the
offending document so the operator can see which.

## 11. Appendix — the other five gaps, checked the same way

| Gap | What exists (evidence) | What is actually missing | Size |
|---|---|---|---|
| **Multi-currency** | `gl_journals.currency` + `exchange_rate` (`schema.sql:2320-2321`, `2348-2349`); the manual voucher form takes a currency from `NPR/USD/EUR/INR/GBP` and a rate (`VoucherEntries.tsx:71,165,884`); the service validates and rounds the rate to 6 dp (`accounting.service.ts:1101-1137`) and the repo persists it (`accounting.repo.ts:925,2026`); the voucher dialog prints `currency × rate` (`VoucherDetailDialog.tsx:192`). | Everything else. The form's own comment says the ledger stores base-currency amounts only (`VoucherEntries.tsx:8`) — the currency is a header annotation, there is no foreign amount per line, no rate table, no currency on `sales_invoices`/`purchase_invoices`, no realised FX on settlement (`paymentPosting.service.ts` has no rate), no unrealised revaluation. The per-account `currency` field in the chart dialog (`ChartMaintenanceDialogs.tsx:719`) is never read by a posting. | **L** — rate master, per-document currency and foreign amounts, FX gain/loss accounts, revaluation run, settlement differences. |
| **Maker-checker on manual journals** | `POST /api/accounting/journals` needs only `gl-post`. Two approval precedents: the operational queue `approval_requests` (7 stock/device types in the CHECK constraint, `schema.sql:1389-1425`) and the financial one `approvalInbox.service.ts` — no self-approval refused in SQL (`SELF_APPROVAL`), delegation with an end date, branch scope, conditional UPDATE so a second decision is a 409, and `queueExpenseClaimPosting` so the posting only happens after approval. | A journal approval path at all. The journal route posts inside its own transaction with no draft state, so nothing can sit between "entered" and "posted"; `approval_requests.type` would need a new value plus the columns a journal needs (amount, lines, period). | **M** — reuse the inbox pattern: a draft state or queue, approve → post through `accountingOutbox`, plus `gl-post` vs `gl-approve`. |
| **Credit limits** | `customer_records.credit_limit` (`schema.sql:865`), edited in the customer master (`CustomerMasterDirectory.tsx:1228`), summed for the KPI strip (`masterdata.controller.ts:1235,1336`, `customerKpiCache.ts`), also shown as an account profile field (`ChartMaintenanceDialogs.tsx:802`). | Enforcement. No `creditHold`, `creditCheck`, `creditStatus` or `onHold` anywhere in server or client; the sales posting path debits AR without reading the limit, and `masterdata.repo.ts` is the column's only reader. No exposure view (open AR + overdue against the limit). | **S–M** — a balance query, a check at invoice post with a block/warn/override decision, and one exposure column. |
| **Deferred revenue** | Chart lines exist: `Contract Liabilities / Unearned Customer Advances` (`nfrsChart.ts:664`), `Prepaid Expenses` (`:423`), `Deferred Tax Assets/Liabilities` (`:325`, `:629`), `Accumulated Amortization – Intangibles` (`:289`). | Any sub-ledger. No table, no schedule, no recognition engine; the only "deferred" hits in code are bootstrap-slice deferral, and the sole mention of amortisation is a hint string in `RecurringCloseRegister.tsx:489`. An unearned sale is a manual journal or a recurring template, with nothing tying it to the contract it came from. | **M** — a schedule table keyed to a document/contract, a monthly recognition run posting through the existing journal path, and a review screen. |
| **Vendor TDS** | Machinery exists, for other payees. Accounts: `TDS Payable – Vendors, Rent, Audit & Service Fees` (`nfrsChart.ts:738` — its note already claims lender interest), `TDS Receivable (Withheld by Customers)` (`:452`), `TDS Payable – Salary` (`:728`, `TDS_PAYABLE` role). Working lender module: `tds_applicable`/`tds_exemption_reason`/`tds_exemption_reference` on a loan (`schema.sql:5616-5622`), `default_tds_account_id` (`:5587`), per-transaction TDS with evidence rows, `LENDER_TDS_WORKLIST_SQL`/`LENDER_TDS_REPORT_SQL`, exemption policy shared with payroll (`utils/tdsExemption`), certificate export (`client/src/utils/lenderTdsCertificate.ts`), screen `LenderTdsWorklist.tsx`. Payroll has `hr_tds_slabs` (`schema.sql:3819`) and per-payslip `tds_amount` (`:3954`). | The purchase side. `suppliers` has only `pan_vat_number` — no TDS section, threshold or rate; `purchase_invoices` has `taxable_amount`/`vat_amount`/`non_taxable_amount`/`grand_total` and no `tds_amount`; the purchase posting has no withholding leg, so a vendor bill is paid gross; no vendor TDS certificate or return. | **M** — the lender module is the template: supplier TDS defaults, a per-bill withheld amount with its account, a posting leg, a worklist and a certificate. |

Two consequences for sequencing. The **TDS** gap is smaller than it looks, because the hard parts
(exemption policy, worklist, certificate, account plumbing) already exist and are in use. The
**multi-currency** gap is larger than it looks, because what exists is a display field.

## 12. Open questions for the accountant

1. One return per PAN at company level, or does any registration here need branch-level returns?
   (D2 assumes company level.)
2. Does the assessment period follow the AD invoice date, the BS invoice date, or the vendor bill
   date on a purchase? (D3 assumes the AD document date, which is what `gl_periods` buckets.)
3. Is the carried-forward credit capped, and what is the refund route when it is not recoverable?
   (D6 assumes uncapped carry, refunds manual.)
4. Are zero-rated (exports) and exempt treated differently on the form here, or may both sit in
   one column? (The schema already separates them; the form layout may not need to.)
5. Filing due date: the screen shows "25 days after period end" in one constant — confirm the
   current rule rather than letting a stale constant speak for it.

## 13. What shipped (Milestone 1, 2026-12-03)

| Plan item | Shipped as |
|---|---|
| `vat_returns` table, `UNIQUE (period_id)` | `scripts/migrations/0079_vat_returns.sql`. Filed rows snapshot the totals, the per-bucket bases and both ledger figures; a `CHECK` ties `status = 'FILED'` to `filed_at`. |
| Repository / service / controller / routes | `server/src/models/vatReturn.repo.ts`, `services/vatReturn.service.ts`, `controllers/vatReturn.controller.ts`, three routes on `accounting.routes.ts` (`gl-view` read, `gl-close` file/unfile). |
| Filing needs a closed period, unfiling is audited | Enforced in the service: open/missing period → 409 naming the close action, second filing → 409, unfiling needs a reason (400 without one), deletes the snapshot and leaves `gl_periods` CLOSED. Both actions write `FILE_VAT_RETURN` / `UNFILE_VAT_RETURN` audit rows. |
| Screen + registration points | `client/src/features/finance/VatReturn.tsx` and the ten touch points a new tab needs: lazy chunk, preload map, screen route, `appPaths`, `tabPermissions`, `Sidebar` (union, list, nav item), `permissionMatrixData`, `permissionGroups` and the closing wizard's diagnostic map. |
| Supplier PAN | `VatRegister.tsx` no longer exports `inv.vendorBillNumber || '600123987'`; the PAN comes from the supplier master (`useBootstrapData().suppliers`) or the payload's `supplierPan`, and a missing one prints as `—` with a count in the printed letterhead. The return's annex joins `suppliers` server-side and refuses to file a month with a PAN-less purchase document unless a note explains it. |
| Cross-period cancellation | Reported, not netted: the cancelled document leaves the annex while the closed period keeps its journal, so `reconciliation.outputDifference` shows it and the filed snapshot still says what was filed. |
| Tests | `tests/vatReturn.api.test.ts`, 6 tests: totals and buckets, ledger tie-out asserted against a direct SQL sum, the filing gates, the frozen snapshot and duplicate 409, unfiling (403/400/200, audit row, period still closed, refile), the cancellation difference, and the no-PAN note rule. |

**One deviation from §5, and why.** The plan's rate bucketing assumed a document could
distinguish zero-rated from exempt. It cannot: `computeBillTotals` (`server/src/utils/money.ts:64`)
treats every line with `taxRate = 0` as non-taxable, so a 0%-taxed line lands in
`non_taxable_amount` exactly like an exempt one. Shipping the planned split would have meant
inventing a column the documents cannot fill, so the return reports two buckets — `STANDARD` and
`NON_TAXABLE` — and `zero_rated_sales` stays in the table (and on the form) at zero until a line
carries a zero-rated flag of its own. That flag is the prerequisite for the export/zero-rated
column; it is not part of this milestone.
