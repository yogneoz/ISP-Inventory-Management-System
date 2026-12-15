# AD/BS dual-date reporting — scoped plan

**Status: Phases 1–4 implemented (2026-12-04); Milestones 2–4 pending.** Written
after inspecting the existing BS (Bikram Sambat) plumbing, the reporting filters, the settings
surface and the live demo database. §9 records the three owner decisions that shaped the work;
§7 marks what has landed and what each later phase still owes.

The target is one thing: **every report can be filtered and grouped in either calendar, and the
two calendars return identical figures for the same days.** No dates are duplicated in rows, no
write path learns a second date, and nothing can drift from `bs_day_records`.

## 1. The question answered: how does each row get its Nepali date today?

The UI does **not** send a BS date, and must not. The flow on every dated write is:

1. The client sends one AD date (`invoiceDate`, `paymentDate`, `journalDate`, …). `DateField`
   (`client/src/components/DateField.tsx`) is already calendar-aware for *display*, but its value
   is always the AD string.
2. The server derives the BS half **from that same AD date**, inside the write transaction, via
   `bsDateOrThrow(adDate, client)` (`server/src/utils/bsDate.ts:118`) or `bsDateOr400` on an
   Express path. Both read `bs_day_records` (`server/src/config/bsCalendar.ts:150`).
3. The row stores both halves: `*_date_ad DATE` is authoritative, `*_bs VARCHAR(20)` holds
   `'YYYY-MM-DD BS'` for display. 103 AD date columns and 110 BS columns exist in
   `scripts/schema.sql`.
4. If the day is unseeded the write is **refused** with a 400 carrying `bsDateReason` and
   `calendarCoverage` — never a guessed date. `BS_NOT_SEEDED` is the stored marker for legacy
   rows.
5. The repository throws if a caller tries to insert without the derived value, e.g.
   `procurement.repo.ts:428`: *"purchase-invoice insert requires invoiceDateBS resolved from
   bs_day_records"*.
6. `tests/financeBsDateWriteGuard.test.ts` scans the tree for an `INSERT` column list that
   carries an AD business date without its `_bs` twin, with an explicit exemption map.

So the BS date on every row is **derived, not transcribed**, which is why it is complete and why
a client cannot forge it. That part is done and should not be reworked.

## 2. What the tree already provides (inspected)

| Area | Today |
|---|---|
| Day dimension | `bs_day_records` — `ad_date DATE PRIMARY KEY` → `bs_date`, `bs_year`, `bs_month`, `bs_month_name`, `bs_month_name_np`, `bs_day`, `day_of_week_name(_np)`, `fiscal_year`, `fiscal_year_id`, `quarter`, `is_weekend` (`scripts/schema.sql:1454`). |
| Month dimension | `bs_months` — `(bs_year, bs_month)` PK → `ad_date` (first day), `ad_end_date` (last day), `bs_date`/`bs_end_date`, month names EN/NP, `fiscal_year`, `fiscal_year_id`, `quarter` (`scripts/schema.sql:1476`), rebuilt by `rebuild_bs_months()` (`:1491`). |
| Calendar years | `bs_calendar_years` — `days_in_months INT[]`, `start_ad`, `start_ad_source`, `is_provisional` (`:1428`). |
| Live data (demo DB) | 2 922 day records covering **AD 2021-04-14 → 2029-04-13** (BS 2078-01-01 → 2085-12-30), **96 month rows**, 8 calendar years, 12 days per month, quarter assigned (`Chaitra 2085 = 2029-03-15 … 2029-04-13`, Q3). |
| Month dimension consumers | **None.** `bs_months` is read by nothing in `server/src` or `client/src`; `rebuild_bs_months()` is called from five seeding paths in `admin.controller.ts` (642, 1426, 1541, 1669, 1890). It is a correct, maintained dimension with no readers. |
| BS-native report | `BS_LEDGER_SUMMARY_SQL` (`server/src/models/accounting.repo.ts:1571`) groups posted lines by `bs_year`/`bs_month`/`quarter`/`fiscal_year` of `d.ad_date = l.journal_date_ad`, returning the AD **and** BS range per row. Screen: `client/src/features/finance/BsLedgerSummaryRegister.tsx`. The AD window is still the query parameter. |
| Quarter rule | `getNepaliQuarter(monthBS)` (`client/src/utils/nepaliCalendar.ts:545`): months 4–6 = Q1 (Shrawan–Ashwin), 7–9 = Q2 (Kartik–Poush), 10–12 = Q3 (Magh–Chaitra), 1–3 = Q4 (Baisakh–Ashad). Fiscal-year code: `formatNepaliFiscalYearCode` (`:529`). Server-side the same rule is stored in `bs_day_records.quarter`/`bs_months.quarter`, never recomputed. |
| Range filter | `usePeriodRangeFilter` + `PeriodRangeField` (`client/src/components/common/PeriodRangeField.tsx`): after the §8 rollout no register screen calls it directly — the register screens read `useRegisterPeriodFilter` (which wraps it), and every `AccountingRegisterShell` finance register still inherits it through `useAccountingScope`. It edits **AD strings** only. `AccountingRegisterShell` exposes applied `fromDate`/`asOfDate` (`:36-40`) and `rangeQuery: {branchId, from, to}`. |
| Display mode | `user_preferences.dateMode` ∈ `BS | AD` (`settings.repo.ts:60`), mirrored in `SessionContext.dateMode` for `formatDualDate` labels. Per user, not per company. |
| Company settings | `app_settings` key/value, 2 whitelisted keys, SUPER_ADMIN (`settings.repo.ts:45-48`); `company_profile` single row with identity, currency and `default_tax_rate` (`schema.sql:1541`, upsert `admin.repo.ts:146`/`:204`, boot seed `dbBoot.ts:373`, mapping `columnMappings.ts:513`). **No time-zone or calendar keys anywhere.** |
| Time | `BUSINESS_TIME_ZONE = 'Asia/Kathmandu'` hard-coded (`shared/businessDate.ts:18`); `businessDateAD`/`businessTimeHHMM` format through it. Client "today" is `localTodayAD()` (`client/src/utils/localDate.ts`), the browser clock. |

## 3. The real gap

Rows carry the BS **date string**; nothing carries a filterable BS **month or quarter**, and no
endpoint accepts a Nepali-calendar range.

1. **No month key.** To filter "Magh 2082" a query must join `bs_day_records` on every row's AD
   date — cheap, but no screen does it, and there is no shared place that owns the rule.
2. **AD-only API.** Every report takes `from`/`to` as AD dates. A user who thinks in BS months
   has to convert by hand; `DateField` will display BS but the value it hands up is AD, so the
   conversion happens invisibly per screen.
3. **No month/quarter selector.** There is no control that says "Magh 2082" or "2082-Q2" and
   resolves to `[ad_date, ad_end_date]` from `bs_months`. The dimension that exists for exactly
   this is unused.
4. **No company switch.** Dual-date display is a personal preference, so two operators see
   different labels on the same report, and there is no way for a company that reports only in
   AD to turn the BS half off.
5. **Time zone is a constant.** Fine for today's single-zone install, but it cannot be set,
   audited, or shown on the company profile.

## 4. Design decision: denormalize the month into every row, or join the dimension?

The request was to write month and quarter into each row. That is the obvious reading and it is
the wrong trade. The evidence:

**Option A — add `bs_year`/`bs_month`/`bs_quarter` (+ month name) to every dated table.**
- 103 AD date columns exist. Adding four columns each means ~400 columns, a backfill, and an
  every-INSERT change; the write guard (`financeBsDateWriteGuard.test.ts`) would have to enforce
  four more paired values on every path, and `TABLE_EXEMPTIONS`/`COLUMN_EXEMPTIONS` would grow.
- The values are a pure function of the AD date. Duplicating a function's output into 40 tables
  is how the two copies eventually disagree — after a BS calendar repair, a re-seed, or one
  insert path that stamps `bs_month` from a different source. `bs_months` is *rebuilt* from
  `bs_day_records` for precisely this reason; per-row copies cannot be rebuilt the same way
  without a full-table rewrite of the ledger.
- It buys nothing at this scale: the ledger holds 324 journals and 16 purchase invoices. Even at
  a million rows, `JOIN bs_day_records d ON d.ad_date = …` is a primary-key hash/merge join
  against a 2 922-row table.

**Option B — join the dimension (recommended).**
- `bs_day_records` is keyed on `ad_date`; `bs_months` is keyed `(bs_year, bs_month)` with
  `ad_date`/`ad_end_date` as the month's AD bounds. A month filter becomes a **range on the AD
  column** resolved before the query runs, so `idx_gl_journals_date`, the partitions on
  `gl_journals(journal_date_ad)` and every existing index keep working. This is the one
  non-negotiable rule: never wrap the AD column in a conversion function inside `WHERE` — on a
  partitioned table that forfeits partition pruning, and it is the classic way this feature gets
  implemented and then has to be rewritten.
- Grouping output by month/quarter is the same join, already proven by
  `BS_LEDGER_SUMMARY_SQL`.
- Zero write-path change, zero drift, and `bs_months` finally gets the readers it was built for.

**The hybrid, if a measurement ever demands it.** If one report on one high-volume table needs
index-only month access, add a single generated `bs_month_key CHAR(7)` to *that* table, backfill
it, and add it to the write guard. Do it on evidence, per table — not speculatively across 40.

**Recommendation: Option B.** The month and quarter information the request asks for already
exists, correctly, in `bs_months`; what is missing is the wiring that lets a screen ask for it.

## 5. The reporting contract

One window, two calendars, resolved server-side.

```
GET /api/accounting/statements/bs-summary?branchId=B1&bsMonth=2082-04
GET /api/accounting/statements/trial-balance?branchId=B1&bsQuarter=2082-Q2
GET /api/accounting/statements/profit-and-loss?branchId=B1&bsFiscalYear=2082-83
GET /api/accounting/statements/bs-summary?branchId=B1&calendar=AD&from=2025-12-17&to=2026-02-12
```

Every one of those responses carries the resolved window beside its figures:

```json
"window": {
  "calendar": "BS", "fromAd": "2025-07-17", "toAd": "2025-08-16",
  "label": "Shrawan 2082 BS", "bsYear": 2082, "bsMonth": 4,
  "bsMonthName": "Shrawan", "bsQuarter": "Q1", "bsFiscalYear": "2082-83",
  "bsFrom": "2082-04-01", "bsTo": "2082-04-31", "bsRangeLabel": "Shrawan 2082 BS"
}
```

`fromAd`/`toAd` are the days the SQL filtered, not a restatement of the request: an `asOf` read
reports its fiscal-year start as `fromAd`, and a balance sheet asked for a BS month reports the
month as the window while it reads the month's last day as its as-of date.

- `shared/bsReporting.ts` — **pure** resolver, no I/O:
  `resolveReportingWindow({ calendar, bsMonth, bsQuarter, bsFiscalYear, bsFrom, bsTo, from, to }, months)` →
  `{ adFrom, adTo, bsFrom, bsTo, bsYear, bsMonth, bsMonthName, bsMonthNameNp, bsQuarter, fiscalYear }`.
  The `months` argument is the `bs_months` rows, so the rule is unit-testable without a database
  and identical on both tiers.
- `server/src/models/bsPeriod.repo.ts` — loads the month dimension once, cached, invalidated by
  the existing BS-seed broadcast and `hydrateBsCalendarFromDb` (`config/bsCalendar.ts:189`), so a
  re-seed takes effect without a restart.
- Every report response carries `window` (both calendars + the month/quarter labels), so a screen
  labels without deriving anything — same contract as `BsLedgerSummaryResponse` today.
- A BS month/quarter/fiscal-year request is resolved to AD bounds **before** the SQL predicate.
  Out-of-coverage requests are a 400 with the same wording as `bsDateFailureMessage`, not an
  empty result set.
- Client: `PeriodRangeField` gains a calendar mode and two presets — BS month picker (list from
  the bootstrap month dimension) and fiscal quarter picker — both of which fill the existing
  from/to draft, so `AccountingRegisterShell`'s "editing never loads anything; Apply does" rule
  is preserved. Quarter labels reuse the `Q1 · Shrawan–Ashwin` map already in
  `BsLedgerSummaryRegister.tsx:26`.

Quarter → AD bounds comes from the month rows, not from arithmetic: Q1 = months 4–6 of the BS
year, spanning `min(ad_date)` … `max(ad_end_date)`. Fiscal year = Shrawan 1 … Ashad end of the
`fiscal_year` label. This keeps 12 different month lengths (30–32 days) and the `is_provisional`
year rule out of the client.

## 6. Company profile: dual-date switch and time zone

Three columns on `company_profile` (a setting, not a per-user preference):

| Column | Default | Meaning |
|---|---|---|
| `dual_date_enabled BOOLEAN NOT NULL` | `TRUE` | Company-wide switch. `FALSE` is an international tenant: every BS column, label, picker and export field is hidden, the effective calendar is forced to `AD`, and a dated write no longer blocks on a missing `bs_day_records` row (§9.3). The server keeps storing the BS half whenever it can, so turning the switch back on shows correct history. |
| `default_calendar VARCHAR(2) NOT NULL` | `'BS'` | Seeds a new user's `dateMode` preference (the user may still switch while dual reporting is on). |
| `business_time_zone VARCHAR(64) NOT NULL` | `'Asia/Kathmandu'` | See the ruling below. Immutable once any business transaction exists. |

Screen: `client/src/features/settings/CompanySetupManagement.tsx` (970 lines, already the company
profile editor) gets a **Reporting calendar** card. Write path is the existing
`COMPANY_PROFILE_UPSERT_SQL` + `admin.controller`, so the change is column-list + validation +
`tests/admin.repo.test.ts` assertions, not a new endpoint.

**The time-zone ruling, stated plainly.** A configurable *business* time zone would break the
BS calendar. `bs_day_records` maps each AD day to exactly one BS day, and the fiscal year,
`gl_periods` and the daily document counters are all anchored to Kathmandu days. If business
dates were computed in, say, UTC+00:00, then for 5 h 45 min of every day the UTC date and the
Nepali date disagree — the same instant would carry two different BS dates depending on which
code path read the clock, which is the exact bug `shared/businessDate.ts` was written to fix.
Therefore:

- `businessDateAD`/`businessTimeHHMM` **stay** on `BUSINESS_TIME_ZONE` (Kathmandu). Encoding
  Nepal's calendar in another zone is a correctness bug, not a preference.
- `business_time_zone` governs **timestamp display and export only** — `audit_logs.timestamp`,
  `created_at`/`updated_at`, report "generated at", PDF/CSV letterheads — and is surfaced so an
  operator can prove which clock stamped a row.
- - **The clock setting is immutable once the ledger has rows.** Migration 0080 installs
  `trg_company_business_time_zone_immutable`, which refuses an UPDATE of the column while
  `gl_journals` has any row, and `putCompanyProfile` returns a 409 with both zone names before
  the write reaches the trigger. Before the first journal it is an ordinary setting, so an
  install is configured once during setup and never re-based mid-ledger.
- **An international tenant (`dual_date_enabled = FALSE`) never blocks on the calendar.**
  `bsDateOrThrow`/`bsDateOr400` and the ledger resolvers look the day up first and return its
  real `YYYY-MM-DD BS` value whenever `bs_day_records` covers it; the switch decides only what
  happens on a miss — the `BS not seeded` marker instead of throwing, so a date outside the
  seeded 2078–2085 BS table still posts. The marker (not `NULL` or `''`) is deliberate: several
  columns are `NOT NULL` with a `CHECK (… <> '')`, and every reader already treats the marker as
  "not a date" via `isBsDateMissing`.

The screen says so: choosing a non-Nepal zone is allowed for display and shows an inline note
  that business dates and the BS calendar remain Asia/Kathmandu. If a future install genuinely
  needs another business calendar, that is a second calendar (with its own day table), not a
  time-zone field.

## 7. Schema and code changes, phase by phase

**Phase 1 — schema, settings and window resolver. Implemented 2026-12-03.**
- `scripts/migrations/0080_company_reporting_settings.sql` (+ the same columns in
  `scripts/schema.sql`): `dual_date_enabled`, `default_calendar`, `business_time_zone`, the
  `IN ('BS','AD')` check, and `trg_company_business_time_zone_immutable`. Persisted through
  `COMPANY_PROFILE_SELECT_SQL`/`COMPANY_PROFILE_UPSERT_SQL` (25 binds), the boot seed, the
  bootstrap column map and the shared `CompanyProfile` type; the settings gate returns 400 for a
  bad calendar/zone and 409 for a zone change once `gl_journals` has a row.
- `server/src/config/companyCalendar.ts` — the in-memory settings holder the write guards read
  (a leaf module, so `utils/bsDate.ts` never imports application state);
  `state/runtimeState.ts` is its only writer.
- `server/src/utils/bsDate.ts` — `bsDateOrThrow`, `bsDateOr400` and both ledger resolvers resolve
  the BS day first and honour `dual_date_enabled` only on a miss (§9.3).
  `tests/financeBsDateWriteGuard.test.ts` pins both modes.
- `shared/bsReporting.ts` — the pure resolver and the canonical query ordering. The project has
  no Zod dependency, so the "schema" is a hand-written parser with typed error codes
  (`ReportingWindowError.code`) rather than a new package.
- `server/src/models/bsPeriod.repo.ts` (cached `bs_months` read, invalidated at all five
  `rebuild_bs_months()` call sites), `server/src/services/bsReporting.service.ts` (resolve +
  ApiError), `GET /api/accounting/bs-months` (dimension, quarters and coverage for pickers).
- Tests: `tests/bsReportingWindow.test.ts` — month bounds from real month lengths, quarter and
  fiscal-year spans, the AD twin returning identical bounds, out-of-coverage refusals, the
  dual-date switch, and the canonical query string.

**Phase 2 — endpoints return `window`. Implemented 2026-12-03.**
- `resolveStatementWindow` (`server/src/services/accountingStatements.service.ts`) resolves the
  request through `resolveRequestWindow` **before** it builds the read, so every statement keeps
  filtering the same `*_date_ad` columns and indexes; the result carries
  `StatementWindow.periodWindow`. AD input parses without touching `bs_months`; a BS selector
  reads the dimension once (cached, invalidated by every calendar rebuild).
- Endpoints that now return `{ …figures, window }`: `statements/trial-balance`,
  `statements/bs-summary`, `statements/profit-and-loss`, `statements/balance-sheet` (point in
  time — the period's last day), `statements/balance-sheet-movement`, the branch P&L and branch
  balance-sheet matrices, `statements/cash-flow`, the group and account drill-downs, and
  `cash-book`. The three item-level analysis reads (`/api/accounting/analysis/sales`,
  `/purchase`, `/products`) joined them on 2026-12-14 — a BS month, quarter or fiscal year resolves
  to its AD bounds before the invoice SQL runs, and `compareFrom`/`compareTo` stay the AD range the
  operator picked. `GET /api/accounting/bs-months` serves the dimension the pickers need.
- Refusals are the resolver's coded 400s (`BS_PERIOD_NOT_SEEDED`, `CONFLICTING_WINDOW`,
  `INVALID_BS_MONTH`, `INVALID_BS_QUARTER`, `INVALID_BS_FISCAL_YEAR`, `INVALID_CALENDAR`,
  `DUAL_DATE_DISABLED`) instead of an empty statement.
- Guard: `tests/bsReportingWindow.api.test.ts` (real HTTP + PostgreSQL) — a BS month, quarter and
  fiscal year each return figures byte-identical (minus `window`) to the explicit AD range of the
  same branch; `asOf` equals its `from=<fiscal-year start>` twin; every refusal is a coded 400; a
  recorded SQL log proves `calendar=AD` never reads `bs_months` while a BS month always does; and
  an international tenant has its BS parameters refused while AD keeps working.
- Deliberately unchanged: `pdf.controller.ts` resolves the same window but prints its own header,
  and the cash-flow forecast CSV export is a file rather than a JSON payload. The VAT return keeps
  filing on `gl_periods` (a BS month is not a filing period).

**Phase 3 — controls. Implemented 2026-12-03.**
- `client/src/utils/periodSelection.ts` — one `PeriodSelection` (`AD` range or `BS_MONTH` /
  `BS_QUARTER` / `BS_FISCAL_YEAR`) that renders to the canonical query with `buildReportingQuery`
  and resolves to AD bounds with the same `resolveReportingWindow` the server runs, so the client
  does no calendar arithmetic. A BS selection deliberately sends **no** `from`/`to` of its own:
  the API refuses two periods in one request (`CONFLICTING_WINDOW`).
- `client/src/components/common/BsPeriodPicker.tsx` — the BS month and quarter presets for the
  header's fiscal year (12 month names, 4 quarters; no second fiscal-year selector), offered only
  from the seeded `GET /api/accounting/bs-months` dimension. It renders `null` when
  `dual_date_enabled = false`. **It draws no calendar switch** (2026-12-05): the app already has
  exactly one, the BS/AD pill in the header that sets `SessionContext.dateMode` and that every
  screen follows, and the register-local AD ⇄ BS toggle Phase 3 first shipped was a second control
  that only moved the register it sat in — on a screen that read a fixed fiscal-year start it moved
  nothing at all. Applying a preset is a shortcut over the manual range, never a mode: it resolves
  to its AD bounds through the shared rule and those bounds land in `PeriodRangeField`, so the range
  stays visible, editable and the default. This is a sibling of `PeriodRangeField`, not a change to
  it: every register shares the shell's filter row and none should re-implement a picker.
- `useAccountingScope` (`AccountingRegisterShell`) now carries `dualDateEnabled`, `bsMonths`,
  `selection`, `selectBsPeriod` and the canonical `rangeQuery`
  (`calendar`/`bsMonth`/`bsQuarter`/`bsFiscalYear` when a preset is applied, `from`/`to` otherwise).
  `client/src/hooks/useAccountingCalendarScope.ts` supplies the tenant half — the bootstrap company
  profile plus `useBsMonthDimension` — and `client/src/hooks/useBsMonthDimension.ts` reads the
  dimension once per session. The header's `dateMode` is read where a screen prints a date; it is
  not copied into the scope, so no screen can hold a calendar the rest of the app does not have.
- Wired end-to-end: `TrialBalanceRegister`, `ProfitAndLossRegister`, `BalanceSheetRegister`,
  `CashFlowRegister`, `BsLedgerSummaryRegister` and the `FinanceDashboard`, which now seeds its
  scope with the current fiscal year's first day and reads `scope.rangeQuery` instead of a
  hard-coded `from: currentFy.startDateAD` — a period control on that screen used to move nothing.
  `BalanceSheetRegister`'s two reads and `getBalanceSheet` now carry the whole statement query,
  which previously dropped `calendar`/`bsMonth`/`bsQuarter` and turned a BS preset into "today".
  Their reads go through `scope.rangeQuery`, so a BS preset reaches the Phase 2 endpoints as
  `bsMonth` / `bsQuarter` / `bsFiscalYear`, and the returned `window` is what the screen shows as
  the period (`AccountingRegisterShell.periodWindow`: `label`, BS range, `fromAd → toAd`).
- The quarterly sales and purchase report is the existing `InvoiceAnalysisRegister` (Sales and
  Purchase Analysis) with the same presets. Phase 3 first sent only the preset's AD bounds; since
  2026-12-14 the invoice read takes `scope.rangeQuery`, so a Shrawan–Ashadh quarter travels as
  `bsQuarter` and the analysis routes resolve it through the shared statement window (see the list
  at the end of this phase).
- `client/src/services/api/accounting.ts` — `StatementQuery` gains `calendar`, `bsMonth`,
  `bsQuarter`, `bsFiscalYear`, `asOf`; `statementQuery` builds through `buildReportingQuery`, so
  client and server share one parameter order; the statement responses carry `window`; and
  `getBsMonths()` reads the picker dimension.
- A typed 400 renders as a sentence plus its code (`client/src/utils/reportingRefusal.ts`) instead
  of an empty table: `INVALID_BS_MONTH`, `CONFLICTING_WINDOW`, `BS_PERIOD_NOT_SEEDED`,
  `DUAL_DATE_DISABLED`, `RANGE_REVERSED`, …
- Tests: `tests/bsPeriodPresets.test.ts` (17) — the canonical params of an AD range, an as-of
  read and each BS kind; the AD bounds each preset resolves to (month, quarter, fiscal year);
  the picker offering only seeded periods and emitting each kind; AD mode without presets; an
  international tenant with no calendar control; the shell showing the picker and the applied BS
  period, and showing neither for an AD-only company; and the refusal-to-message mapping.
  `tests/periodRangeBsMode.test.ts` still pins the BS date fields.
- Not yet on the window: the month-end registers that build `{ branchId, from, to }`
  themselves. `AgingRegister` left
  this list on 2026-12-14: it reads `scope.asOfQuery`, so its BS month resolves to the month's
  last day, and the aging payload names the `window` it read like every statement.
  `CashBookRegister` left it on 2026-12-14 too: it reads `scope.rangeQuery` for its cash, bank
  and wallet books, so a BS month, quarter or fiscal year travels as the canonical selector and
  resolves to that window's AD bounds; both endpoints it calls (`cash-book`, `bank-position`)
  already answered through `resolveStatementWindow` and now name the `window` they read. They read the same days as before and are unaffected; each
  adopts `periodWindow` when its own payload is touched.
  `InvoiceAnalysisRegister` and `ProductAnalysisRegister` left the list on 2026-12-14: both read
  `scope.rangeQuery`, the product screen gained the calendar scope it never had (so it offers the
  presets at all), and `resolveStatementWindow` now resolves all three `/api/accounting/analysis/*`
  reads, which return the `window` they read. A comparison stays an AD range on purpose — it is
  the two days the operator picked — and because a preset also writes its AD bounds into the
  register range, "compare previous period" keeps following the window on screen.
  `PartyReconciliationRegister` left the list on 2026-12-14: it starts its working paper from
  `scope.rangeQuery`, and `POST /api/accounting/party-reconciliation` resolves that window through
  `resolveStatementWindow(..., 'TRIAL_BALANCE')` BEFORE the snapshot SQL runs, so a BS month,
  quarter or fiscal year freezes the same days the screen shows and the payload names the `window`
  it read. A paper keeps no opening-balance figure — it snapshots the party's posted lines inside
  the window — so the resolved bounds govern the snapshot start and end, and its BS/AD-twin proof
  compares those lines and their closing arithmetic.
  `BranchConsolidatedRegister` left the list on 2026-12-14, the last of the statement registers:
  its P&L/Trading matrix and its balance-sheet movement read `scope.rangeQuery`, and its closing
  matrix reads `scope.asOfQuery` — a point in time that still carries the preset, so a BS month
  closes on that month's last day. Both endpoints already resolved through
  `resolveStatementWindow` and named the `window` they read; the new proof compares every BS month,
  quarter and fiscal year with its AD twin, so a preset can no longer resolve to a different window
  on this screen.
  `SerialLogRegister` (the serial log register) left the list on 2026-12-14: it
  opens on the header fiscal year, `BsPeriodPicker` beside the range replaces that
  window with one canonical selector, and the typed range clears the preset;
  nothing is read until both bounds exist. It reads its own path,
  `GET /api/serial-log/register` (`get_serialLogRegister` in
  `server/src/controllers/inventory.controller.ts`), which resolves the window
  through `resolveStatementWindow(..., 'TRIAL_BALANCE')` BEFORE any SQL runs and
  reuses the same `serial_log` filter fragment and status-count builder as
  `GET /api/serial-log`, so the cursor page, the per-status counts (the register's
  KPI totals) and the `all=1` CSV walk all read the same two days, and the payload
  names the `window` it read. A request that names no period is the coded 400
  `EMPTY_WINDOW`. It lives on its own path because the serial cache, the sellable
  unit lookup and the customer form still call `/api/serial-log` without a period
  (a lookup, a badge count), and that list must stay available. The proof is
  `tests/serialLogWindow.api.test.ts` (2), on a throwaway database with a seeded
  BS year: every BS month, quarter and fiscal year lists exactly its AD twin's
  rows and status counts, the three windows have different bounds, a window the
  serials are not in lists and counts nothing, the export walks the same window,
  and a bare, unseeded, conflicting or malformed period is a coded 400.
  `StockMovementLedger` (the stock movement register) left the list on 2026-12-14: it opens on the
  header fiscal year, `BsPeriodPicker` beside the range replaces that window with one canonical
  selector, and nothing is read until both bounds exist. It reads its own path,
  `GET /api/stock-movements/register` (`get_stockMovementRegister` in
  `server/src/controllers/stockMovementRegister.controller.ts`), which resolves the window through
  `resolveStatementWindow(..., 'TRIAL_BALANCE')` BEFORE any SQL runs, and the SQL lives in
  `server/src/models/stockMovementRegister.repo.ts`. A request that names no period is the coded
  400 `EMPTY_WINDOW`.
  Opening balances are computed on the SERVER for the whole window and are therefore independent of
  the page on screen: an opening quantity is the authoritative `inventory_stock.quantity_on_hand`
  for the product/branch pair minus the `SUM(quantity_changed)` of every movement from `from + 1
  day` onwards (`FULL OUTER JOIN`, so a product with movements but no stock row, and a stock row
  with no movements, both open at the right figure). The screen's previous reconstruction read a
  capped, client-side slice of the log, so a long history opened at whatever the cap happened to
  keep; that merged `stockOperations`/`damageRecords` path and its "All Time" preset are gone, and
  the payload now carries `{ opening, totals, window }` beside the keyset page, with closing =
  opening + received - delivered - damaged. The `all=1` CSV walk re-reads the same window (cap
  5000, `capped` named) instead of exporting the loaded page. The periodless `/api/stock-movements`
  and `/api/transaction-logs` reads are untouched. The proof is
  `tests/stockMovementRegisterWindow.api.test.ts` (2), on a throwaway database with a seeded BS
  year: every BS month, quarter and fiscal year lists exactly its AD twin's rows, opening balances
  AND window totals, a second keyset page carries the same whole-window opening, a branch account
  sees only its own rows and balance, a window with no movements lists and totals nothing, and a
  bare, unseeded, conflicting or malformed period is a coded 400.
  `StockValuation` (the stock valuation screen) left the list on 2026-12-14: it opens on the header
  fiscal year, `BsPeriodPicker` beside the range replaces that window with one canonical selector,
  and nothing is read until both bounds exist. It reads its own path,
  `GET /api/stock-valuation/register` (`get_stockValuationRegister` in
  `server/src/controllers/stockValuationRegister.controller.ts`, SQL in
  `server/src/models/stockValuationRegister.repo.ts`), which resolves the window through
  `resolveStatementWindow(..., 'TRIAL_BALANCE')` before any SQL and refuses a request with no
  period as the coded 400 `EMPTY_WINDOW`. The old screen valued the CURRENT stock array and then
  filtered rows by each pair's latest movement date, so a BS period moved only the filter and the
  figures stayed "as of now"; that client-side path is gone. The window now owns the arithmetic:
  closing is the authoritative `inventory_stock` quantity minus every movement after the window's
  last day, opening is the same baseline minus every movement from its first day onward, and the
  window's own receipts, dispatches and damage travel beside them — one row per product/branch
  pair, `FULL OUTER JOIN`-ed so a pair with movements but no stock row is still seen. Damaged stock
  follows the same rule over `damaged_qty` and the DAMAGE/DISPOSAL movements. A pair appears only
  when it holds stock at the window end or moved inside it. The screen values those quantities at
  the product's cost and selling price, so the itemized table, the category share, the branch
  matrix, the KPI strip and the CSV all read one window. State the behaviour change plainly: the
  figures are now as of the window end, not as of today, and the "activity range" filter became the
  window itself. The proof is `tests/stockValuationWindow.api.test.ts` (2), on a throwaway database
  with a seeded BS year: every BS month, quarter and fiscal year returns exactly its AD twin's
  rows (openings, in-window movement and closings included), a quiet window values every pair at
  the same quantity in and out, a pair that holds nothing yet is left out of the earlier window,
  a branch account sees only its own rows and is refused another branch, and a bare, unseeded,
  conflicting or malformed period is a coded 400. The browser gate
  `scripts/check_stock_ledger_window.ts` (`npm run check:stock-ledger-browser`, wired into
  `ci.yml`) covers the movement ledger's table, totals and both CSVs in the same production build,
  and balances the valuation screen's own table in the window it names.
  `DayBookRegister` (the book register) left the list on 2026-12-14: the header fiscal year is
  the window a fresh visit opens on, `BsPeriodPicker` beside the range replaces that window with
  one canonical selector, and `GET /api/accounting/journals` resolves it through
  `resolveStatementWindow(..., 'TRIAL_BALANCE')` before any SQL runs, so the keyset read, the
  paged read and the CSV walk all use the same bounds and name the `window` they read. A request
  with no period at all is now the coded 400 `EMPTY_WINDOW` instead of a defaulted
  fiscal-year-to-date window, because a register reads the period its caller named. The proof is
  `tests/dayBookWindow.api.test.ts` (5): every BS month, quarter and fiscal year equals its AD
  twin on a throwaway database with a seeded BS year, the three windows list different rows, a
  branch account sees its own rows, and an unseeded, conflicting or malformed period is a coded
  400.
  `PayrollPostingsRegister` (the voucher register) left the list on 2026-12-14: it opens on the
  header fiscal year, `BsPeriodPicker` beside the range replaces that window with one canonical
  selector, and `GET /api/payroll-runs/postings` resolves it through
  `resolveStatementWindow(..., 'TRIAL_BALANCE')` before its SQL runs, so the list, the totals and
  the CSV walk read the same bounds and the payload names the `window` (it now answers
  `{ rows, window }`). A request with no period is the coded 400 `EMPTY_WINDOW`. The proof runs
  inside `tests/hrPayrollRun.api.test.ts`, where the posted run already lives: every BS month,
  quarter and fiscal year lists exactly the rows of its AD twin, the three windows differ, a
  window the run is not in lists nothing, and a bare, unseeded, conflicting or malformed period is
  `ChequeRegister` (the cheque register screen `client/src/features/finance/ChequeRegister.tsx`)
  left the list on 2026-12-14: it opens on the header fiscal year, `BsPeriodPicker` beside the
  range replaces that window with one canonical selector, and it reads `scope.rangeQuery`, so a
  BS month, quarter or fiscal year travels as the canonical selector instead of an AD range. The
  screen also gained the company calendar scope it never passed, so it offers the presets at all.
  `GET /api/accounting/cheques` (`get_cheques` in `server/src/controllers/chequeRegister.controller.ts`)
  resolves the window through `resolveStatementWindow(..., 'TRIAL_BALANCE')` before its SQL runs,
  so the list, the totals and the CSV export (which exports the rows on screen) all read the same
  bounds, and the payload names the `window` it read. A request that names no period is the coded
  400 `EMPTY_WINDOW` instead of a defaulted fiscal-year window. The proof runs inside
  `tests/chequeRegister.api.test.ts`: every BS month, quarter and fiscal year lists exactly the
  rows of its AD twin, the three windows have different bounds, a window the cheques are not in
  lists nothing, and a bare, unseeded, conflicting or malformed period is a coded 400.
  a coded 400. `VatRegister` (the Purchase VAT Register screen
  `client/src/features/finance/VatRegister.tsx`) left the list on 2026-12-14 as well: it opens on
  the header fiscal year, `BsPeriodPicker` beside the range replaces that window with one
  canonical selector, and the list, the KPI totals and the IRD CSV walk all read that one applied
  period. Because `/api/purchase-invoices` also serves Purchase Bills and the bootstrap/pending
  caches, which ask for a record or a badge count without a period, the register reads its own
  path instead: `GET /api/accounting/vat-register` (`get_vatRegister` in
  `server/src/controllers/vatRegister.controller.ts`) resolves the window through
  `resolveStatementWindow(..., 'TRIAL_BALANCE')` before any SQL runs, reuses the same
  `purchase_invoices` filter fragment and aggregate builders as Purchase Bills, and names the
  `window` it read. A request that names no period is the coded 400 `EMPTY_WINDOW`. The proof is
  `tests/vatRegister.api.test.ts` (3 tests, 429-file shard plan), on a throwaway database with a
  seeded BS year: every BS month, quarter and fiscal year lists exactly its AD twin's rows, the
  VAT/taxable totals belong to that window, the three windows have different bounds, the `all=1`
  export walks the same window, and a bare, unseeded, conflicting or malformed period is a coded
  400.
  The filed VAT return (`VatReturn`) left the list on 2026-12-14, the last surface in this flow with
  its own month picker. Its screen now opens on the header fiscal year, `BsPeriodPicker` beside the
  range replaces that window with one canonical selector, and the typed range clears the preset;
  nothing is read until both bounds exist. `GET /api/accounting/vat-return` (`get_vatReturn`)
  resolves that window through `resolveStatementWindow(..., 'TRIAL_BALANCE')` BEFORE any document
  SQL runs — the annex rows, the totals and the 5210/2210 tie-out all read the same two days — and
  the payload names the `window` it read. A request that names no period is the coded 400
  `EMPTY_WINDOW`; `periodKey=YYYY-MM` still reads that one month, which is its own window. §8 keeps
  FILING on `gl_periods`: a window that is exactly one calendar month names its `period.key` and
  files as before, a wider window (a BS month can span two accounting months) reports and says why
  it cannot file. Coded refusals (`BS_PERIOD_NOT_SEEDED`, `CONFLICTING_WINDOW`, `INVALID_BS_MONTH`)
  are unchanged. The proof is `tests/vatReturnWindow.api.test.ts` (3): every BS month, quarter and
  fiscal year returns exactly its AD twin's rows AND totals, the three windows differ, a window
  with no documents lists nothing, one calendar month names its filing key while a wider one does
  not, and a bare, unseeded, conflicting or malformed period is a coded 400.

**Phase 4 — company profile. Implemented 2026-12-04.**
- The settings themselves were already shipped with Phase 1 — migration
  `scripts/migrations/0080_company_reporting_settings.sql`, the `admin.repo.ts` select/upsert
  column lists, the boot seed and the `tests/admin.repo.test.ts` roundtrip. Phase 4 therefore
  added **no migration and no column**, and `columnMappings.ts` gained nothing because there is
  no new column to map. That is a deviation from the sketch below, recorded here rather than
  re-shipped.
- `PUT /api/company-profile` (`server/src/controllers/admin.controller.ts`) now answers a refused
  reporting-calendar save with a typed `code` beside its sentence: `INVALID_CALENDAR`,
  `INVALID_DUAL_DATE_FLAG` (a non-boolean flag), `INVALID_TIME_ZONE`, `CALENDAR_REQUIRES_DUAL_DATES`
  (400) and `TIME_ZONE_LOCKED` (409). `CALENDAR_REQUIRES_DUAL_DATES` is new with this phase:
  `dualDateEnabled: false` while a stored `defaultCalendar` is `BS` is refused instead of being
  silently rewritten, because an AD-only tenant has no BS calendar to default into.
- The route gained `requirePermission('admin-branches')`. The Company Setup screen has always
  gated its Save on that permission (`canManage`), so the write now enforces what the UI claimed;
  before this phase any signed-in account could rewrite the company profile.
- `client/src/components/settings/CompanyReportingSettingsCard.tsx` renders on the Company Setup
  screen's SETUP tab, above the identity form: it loads the saved values from the bootstrap
  `companyProfile` slice, saves them alone through `api.updateReportingCalendarSettings`
  (`client/src/services/api/admin.ts`, a `ReportingCalendarSettings` type rather than an ad-hoc
  client), and renders a refusal as a sentence **plus its code** through the existing
  `client/src/utils/reportingRefusal.ts` mapping, extended with the five codes above instead of a
  second table. A non-`admin-branches` user sees the same values read-only with a sentence naming
  who can change them, and the card has no save button.
- `client/src/utils/reportingCalendar.ts` owns the three rules once: `isDualDateEnabled`,
  `resolveSessionDateMode` (a saved per-user preference wins while dual dates are on, otherwise the
  company's `defaultCalendar` seeds the session, and an AD-only tenant is always AD) and the zone
  options. `SessionContext` carries `dualDateEnabled`; `App.tsx` seeds `dateMode` from the profile
  and forces AD when the switch is off; the header's BS/AD pill is hidden for an AD-only tenant
  (`showDateMode` through `AppShell` → `Header`), so there is no control for a calendar the company
  does not use.
- Tests: `tests/companyReportingSettings.api.test.ts` (9, real HTTP + PostgreSQL) — the bootstrap
  read, a round-trip save that leaves the identity columns and the locked zone alone, **each**
  refusal asserted on message *and* code, the 409 while a journal exists, the switch reaching the
  registers (a BS period is `DUAL_DATE_DISABLED` while off and works again when re-enabled), and
  401/403 scoping by role that leaves the profile untouched.
  `tests/companyReportingCard.test.ts` (7) — saved values loaded (not defaults), the read-only
  non-admin card, an admin's save payload (AD forced while dual dates are off), the refusal
  sentence + code + badge, and the session rules of `resolveSessionDateMode`/`isDualDateEnabled`.

Column additions do not change the table count, so `docsTruth.guard.test.ts` and the schema
count pins stay put; the screen-count pins move only if a screen is added (none is planned —
this is a control on existing screens, plus one card on an existing screen).

With Phase 4 shipped this document is history rather than a work queue: there is no Phase 5 to
write, and the next accounting work (vendor TDS, credit limits, journal maker-checker) belongs to
the roadmap milestones in §10. The one check this plan left red is closed: the shard-plan gate
`ci.yml` runs (`npm run check:shard-plan`) is **green as of 2026-12-04**, because
`scripts/testDurations.json` and `scripts/testShardPlan.json` were regenerated from a measured
full run (`npm run test:durations` → `npm run shards:build`). That measurement is also what
assigns the six suites that had landed since the plan was last measured — `bsPeriodPresets`,
`bsReportingWindow`, `bsReportingWindow.api`, `companyReportingCard`,
`companyReportingSettings.api` and `vatReturn.api` — each to exactly one shard. Any later suite
means rerunning both commands; a file with no measured duration fails the gate rather than
silently running nowhere.

## 8. Reporting surfaces that gain the window

`BsLedgerSummaryRegister` (already BS-grouped, AD window), the nine registers that call
`usePeriodRangeFilter` directly (`SalesInvoices`, `ReturnsRegister`, `StockMovementLedger`,
`SerialLogRegister`, `StockValuation`, `DamagedStockTracking`, `PhysicalStockAudit`,
`WarrantyRegister`, `ConsumablesRegisterPanel`),
the finance registers built on `AccountingRegisterShell` (book ledger, vouchers, lender
statement, TDS worklist, payroll postings, customer/vendor ledger), `VatRegister`, the filed VAT
return, and the vendor-TDS worklist in Milestone 2.

The stock valuation screen shipped on 2026-12-14 and extended the opening-balance rule to a
stock-on-hand report: an as-of quantity is a server figure over the whole window too (the
authoritative stock minus the later movements), so "value the stock at the end of a BS quarter"
means that quarter's last day rather than today.

The damaged-stock matrix shipped on 2026-12-15 on the valuation's rule: the usable and damaged
quantities are AS OF the window end (the authoritative stock minus every later movement), while the
units identified and disposed are the window's own `damage_records`. The adjust, dispose and
reverse actions still write against TODAY's stock row, never the window figure.

The physical stock audit matrix shipped on 2026-12-15 on the same rule, for the
CONSOLIDATED_MATRIX tab of `PhysicalStockAudit`: the book quantity is the stock ON HAND at the
window end (`inventory_stock` minus the later movements), the counted quantity is the latest
PENDING or APPROVED `STOCK_AUDIT_RECONCILIATION` submission whose `requested_at_ad` falls inside
the window (per product and branch, from `approval_requests.audit_data->'varianceItems'`), and
the variance is counted minus book; a REJECTED or CANCELLED submission never moves the count. A
pair is listed when it holds stock at the window end or an in-window audit named it, and the
window bar prints how many audit submissions fall inside. The count, submit, approve and reject
actions still write against TODAY's records, and only the rows the operator typed this session
override the server's window figure. The matrix CSV carries the window label and the same filter
as the table.

The suppliers and sellers warranty register shipped on 2026-12-15 on the same rule: the window
selects the coverages whose warranty STARTED inside it (`warranty_coverages.start_date_ad`), while
the state pill, the days remaining and the KPI counts (valid, expiring within 30 days, expired) are
read AS OF the window's last day. The register reads `GET /api/warranties/register` with
`coverageType=VENDOR|SELLER`, which resolves the window through
`resolveStatementWindow(..., 'TRIAL_BALANCE')` before any SQL and returns the window payload with
the counts; the older `/api/warranties/vendor|seller` list paths stay as they were and read today.
The CSV export carries a `Window` column and reads the same window in full. Correcting dates still
goes through the audited supersede flow.

The consumables issue register shipped on 2026-12-15 on the same rule: the window selects the
`CONSUMABLE_ISSUE` operations whose date falls inside it (branch match on `branch_id` or
`destination_warehouse_id`), while the Logged / Reversed status pill and the KPI counts (total,
logged, reversed) are read AS OF the window's last day. `stock_operations` has no `reversed_at`
column, so a `CANCELLED` operation whose `updated_at` (in the Kathmandu date) is after the window
end reads `LOGGED` there; the cancel path stamps `updated_at`. The register reads
`GET /api/consumables/register`, which resolves the window through
`resolveStatementWindow(..., 'TRIAL_BALANCE')` before any SQL and returns the cursor page with the
window payload, counts and `totalItems`; the older `/api/stock-operations` list path stays as it
was and reads today. The panel has no days-remaining column; the CSV carries a `Window` column and
reads the same window in full (`all=1`). No register screen calls `usePeriodRangeFilter` directly
any more; only `AccountingRegisterShell` (through which the finance registers inherit it) and the
shared `useRegisterPeriodFilter` hook remain.

The stock movement ledger shipped on 2026-12-14 with one extra rule this section settles for every
running-balance surface: an OPENING balance is a server figure over the whole window, never a
reconstruction from the rows the client happens to hold. It is the authoritative on-hand quantity
minus the movements after `from`, so paging, a capped read or a CSV walk cannot move it.

The filed VAT return shipped on 2026-12-14 and keeps this section's rule: its READ is one resolved
window (a BS month, quarter or fiscal year, or a typed AD range) resolved before any SQL, while its
FILING stays on `gl_periods` — a filed return is one accounting month, and a BS month can map to
1–2 `gl_periods`. A window that is exactly one calendar month therefore names its filing month and
files exactly as before; a wider window reports the same documents and total and refuses to file
with a sentence saying to pick a month.

## 9. Finalized decisions (2026-12-03)

The owner settled all three questions before Phase 1 was written; the code above implements
them, and a later phase may not quietly reverse one.

### 9.1 Resolution — join/resolve through the dimensions, never denormalize

- No BS month/quarter column is added to a transactional table. The values are a pure function
  of the AD date, and a copy per row is a second source of truth that a calendar repair cannot
  rebuild (while `bs_months` is rebuilt by `rebuild_bs_months()`).
- A BS selector (`bsMonth`, `bsQuarter`, `bsFiscalYear`) is resolved to `{ adFrom, adTo }` from
  `bs_months` **before** the SQL predicate runs, so `*_date_ad` indexes and the
  `gl_journals(journal_date_ad)` partitions still prune. `shared/bsReporting.ts` owns that rule
  for both tiers.
- `bs_day_records` is joined only when a query groups or aggregates by BS month or quarter —
  the shape `BS_LEDGER_SUMMARY_SQL` already uses.
- `calendar=AD` (or `dual_date_enabled = false`) bypasses `bs_months` entirely and filters the
  AD column directly.

### 9.2 Time zone — immutable per-company `business_time_zone`

- The column exists, defaults to `Asia/Kathmandu`, and is editable **only while the install has
  no business transactions**: the service answers 409 after the first journal and the database
  refuses the same UPDATE by trigger. Business dates can therefore never shift under a ledger.
- `businessDateAD`/`businessTimeHHMM` keep using `BUSINESS_TIME_ZONE = 'Asia/Kathmandu'`. The
  setting governs timestamp display and export only (`created_at`, `updated_at`, `audit_logs`,
  "generated at", letterheads).
- `gl_periods` stays AD calendar months. Close, VAT filing and carry-forward are built on them;
  BS is a reporting calendar, not a posting one.

### 9.3 Company-level calendar defaults

- `default_calendar` (`'BS' | 'AD'`, default `'BS'`) and `dual_date_enabled` (default `TRUE`)
  live on `company_profile`; `user_preferences.dateMode` remains the per-user override while
  dual-date reporting is on.
- An international tenant (`dual_date_enabled = false`) hides every BS label, picker and export
  column and forces the effective calendar to `AD`.
- The switch is a display/export concern, not a storage one: a day `bs_day_records` covers is
  stored with its real BS value in both modes, so turning dual dates back on shows correct
  history. It decides only the miss: with dual dates on, an unseeded `bs_day_records` row still
  refuses the write with the seeding instructions; with dual dates off, the write proceeds and
  the `*_bs` column receives the `BS not seeded` marker (non-empty, because several columns
  CHECK `<> ''`, and recognised as "not a date" by `isBsDateMissing`).

The demo database was migrated in place for Phase 1 (`0080` applied, values `true / 'BS' /
Asia/Kathmandu`); it may still be wiped and re-seeded, since `bs_day_records` and `bs_months`
are reference data and are never demo-cleared (`admin.repo.ts:88`).

## 10. Sequencing against the accounting roadmap

Vendor TDS (Milestone 2) ends in a **worklist screen with a period filter** — exactly the surface
Phase 3 changes. Building it before the window exists means writing its filter twice. So the
order is: this plan → Phase 1 → Phase 2 → Phase 3 → then Milestones 2–4, each of which lands on
the finished foundation. Credit limits (Milestone 3) and journal maker-checker (Milestone 4) are
unaffected either way.

## 11. What this plan does not do

- No second date column on any transactional table (§4).
- No change to how BS dates are derived or written (§1) — the existing guard stays as is.
- No branch-level time zone or calendar; Nepal has one zone and the calendar is national.
- No change to `gl_periods`: accounting periods stay AD calendar months, because close, VAT
  filing and carry-forward are built on them. BS is a **reporting** calendar, not a posting one.
