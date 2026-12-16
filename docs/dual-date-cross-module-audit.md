# Cross-module dual-date and runtime audit

Audit date: 2026-12-15. Baseline: `main` at `46b248d`, branch `feat/cross-module-dual-date-and-fixes`.

Scope is the authorized cross-module follow-up to `docs/dual-date-reporting-plan.md` (which is complete and is not the work queue for this audit). The reference contract is `docs/registers.md` and the migrated registers `CashBookRegister`, `PartyReconciliationRegister`, `StockMovementLedger` and `ConsumablesRegisterPanel`.

| Module | Gaps | Status |
| --- | ---: | --- |
| Dashboards | 2 | Fixed |
| Finance & Accounting | 16 | Fixed |
| HR | 10 | Fixed |
| My Workplace | 0 | Zero gaps |

Gap types:
- **A** — raw `<input type="date">` or custom from/to state where a shared component fits.
- **B** — endpoint accepts a date range without `resolveStatementWindow`.
- **C** — missing BS/AD labels, broken presets, or export/window differs from the screen.
- **D** — boundary bug (UTC vs Asia/Kathmandu day edge, timestamp end-of-day).
- **E** — console error, TS/React warning, or unhandled 400/500.

## 1. Dashboards

Screens reviewed:
- `client/src/features/finance/FinanceDashboard.tsx` — shared shell, fiscal-year calendar scope and BS presets present; statement/cash-book/aging reads follow the chosen window.
- `client/src/features/dashboard/CompanyOverview.tsx` — no user date-range filter; reads fiscal-year-to-date from header props. **No date filter, no gap.**
- `client/src/features/dashboard/Dashboard.tsx` — no user date-range filter; reads recent logs for the header fiscal year. **No date filter, no gap.**
- `client/src/features/dashboard/DashboardBudgetAlerts.tsx` — card only, no date filter of its own. **No date filter, no gap.**
- `client/src/features/finance/FinanceDashboard.tsx` Budgets tab and `client/src/components/accounting/BudgetVariancePanel.tsx` / `BudgetAllocationPanel.tsx` — gap D-1 below.

Endpoints reviewed:
- `/api/accounting/budgets/variance`, `/variance/alerts`, `/variance/utilisation`, `/variance/lines`, `/variance/departments` — gap D-2 below.
- `/api/accounting/statements/*`, `/api/accounting/cash-book`, `/api/accounting/bank-position`, `/api/accounting/aging` — already resolve through `resolveStatementWindow`; no gap.
- `/api/reports/financial-summary`, `/api/reports/financial-summaries` — fiscal-year reads with no range query; no gap.

- [x] **D-1 — FinanceDashboard Budgets tab ignores the chosen period.** `client/src/features/finance/FinanceDashboard.tsx:1711`, `client/src/components/accounting/BudgetVariancePanel.tsx:92`, `BudgetAllocationPanel.tsx:142`. Type **C** (selector/preset does not move the Budgets view). Severity: medium. Planned fix: pass the shell's applied window (`rangeQuery`) into the budget panels and send the canonical selector; show the resolved `window` label. Planned test: BS month/quarter parity with AD twins and the on-screen window label for the Budgets tab.
- [x] **D-2 — Budget variance endpoints accept raw `from`/`to` without the shared window resolver.** `server/src/controllers/budget.controller.ts:321,340,358,399,458` (alerts, utilisation, lines, departments, variance). Type **B**. Severity: high. Planned fix: resolve each query through `resolveStatementWindow(..., 'TRIAL_BALANCE')` before SQL, return `window` metadata, keep legacy AD bounds working. Planned test: BS month/quarter AD parity, start/end inclusive behavior, `BS_PERIOD_NOT_SEEDED` 400 for an unseeded BS period, and response `window` metadata.

## 2. Finance & Accounting

Screens reviewed:
- `CashBookRegister`, `PartyReconciliationRegister`, `TrialBalanceRegister`, `ProfitAndLossRegister`, `BalanceSheetRegister`, `CashFlowRegister`, `BsLedgerSummaryRegister`, `BranchConsolidatedRegister`, `ChequeRegister`, `VatRegister`, `VatReturn`, `InvoiceAnalysisRegister` (main period), `ProductAnalysisRegister`, `PayrollPostingsRegister` (manual shared-window shape), `DayBookRegister` (BS picker + fiscal year + server window), `ChartOfAccountsRegister` / `PostingRulesRegister` (no date-range read; **no date filter, no gap**).
- `RecurringCloseRegister` (period dropdown/template forms, not a date-range filter), `FiscalYearClosingWizard` (wizard form dates), `VoucherEntries` (voucher form dates), `FixedAssetRegister` / `DepreciationRegister` (form dates / no date-range filter), `DailyCashClose` (single business-day filter — gap below), `AuditTrailReports` (no user date-range filter), `VendorOpeningBalances` (fiscal-year selector, not a date range). **No date-range filter, no gap** except where listed below.
- Gaps: CashBook preset wiring, Aging preset wiring, Customer/Vendor/Employee ledgers, Subledgers book modal, Lenders statement, Lender TDS worklist, DailyCashClose date input, InvoiceAnalysis comparison fields.

Endpoints reviewed:
- Statements, cash-book, bank-position, aging, day book journals, analysis, VAT, cheque, party reconciliation, PayrollPostings: already on `resolveStatementWindow`; no gap.
- Gaps: customer ledger, vendor ledger, employee ledger, subledger book entries, lender statement, lender TDS worklist.
- `/api/accounting/budgets/*` is tracked under Dashboards D-2.

- [x] **F-1 — Cash Book has no BS month/quarter presets.** `client/src/features/finance/CashBookRegister.tsx:30`. Type **A/C**. Severity: medium. Planned fix: pass `useAccountingCalendarScope()` into `useAccountingScope` so the shared `BsPeriodPicker` renders and sends canonical BS selectors. Planned test: BS picker renders and cash-book request uses `calendar=BS&bsMonth=...`, server returns matching `window`.
- [x] **F-2 — AR/AP Aging has no BS month/quarter presets.** `client/src/features/finance/AgingRegister.tsx:27`. Type **A/C**. Severity: medium. Planned fix: pass `useAccountingCalendarScope()` into `useAccountingScope`; `asOfQuery` already resolves to the BS period's last day. Planned test: BS picker renders; aging request carries canonical BS selector and response `window` matches AD twin.
- [x] **F-3 — Customer Ledger period filter is AD-only custom state.** `client/src/features/finance/CustomerLedger.tsx:67,88,105`, `client/src/components/common/LedgerView.tsx:373`. Type **A/C**. Severity: high. Planned fix: back the ledger filter with `useRegisterPeriodFilter` + `BsPeriodPicker` and send canonical BS selectors with the header fiscal-year default; keep the party and branch controls. Planned test: UI/API BS preset parity and export window parity with the screen.
- [x] **F-4 — Customer ledger endpoint accepts a date range without the shared resolver.** `server/src/controllers/sales.controller.ts:1311-1314` (`fromAd`/`toAd` passed to `buildPartyLedger`/`buildPartyLedgerPage`, export `all=1`). Type **B**. Severity: high. Planned fix: map canonical/legacy period params to `resolveStatementWindow(..., 'TRIAL_BALANCE')` before querying; return `window` and the resolved bounds; both page and `all=1` export use the same window. Planned test: BS month/quarter AD parity, inclusive boundaries, `BS_PERIOD_NOT_SEEDED`, export/page window metadata parity.
- [x] **F-5 — Vendor Ledger period filter is AD-only custom state.** `client/src/features/finance/VendorLedger.tsx:49,65` via shared `LedgerView.tsx:373`. Type **A/C**. Severity: high. Planned fix: same shared period hook/picker as Customer Ledger. Planned test: BS preset parity and export window parity.
- [x] **F-6 — Vendor ledger endpoint accepts a date range without the shared resolver.** `server/src/controllers/procurement.controller.ts:1717-1720` (`fromAd`/`toAd`). Type **B**. Severity: high. Planned fix: same resolver path and `window` metadata as Customer Ledger. Planned test: BS month/quarter AD parity, inclusive boundaries, `BS_PERIOD_NOT_SEEDED`, window metadata parity.
- [x] **F-7 — Employee Ledger period filter is AD-only custom state.** `client/src/features/finance/EmployeeLedger.tsx:119-120,422`, `client/src/services/api/index.ts` `getEmployeeLedger`. Type **A/C**. Severity: high. Planned fix: use the shared period hook/picker with the header fiscal-year default; send canonical BS selectors; label the resolved window. Planned test: BS preset parity with AD twins and export/title window parity.
- [x] **F-8 — Employee ledger endpoint accepts a date range without the shared resolver.** `server/src/controllers/payroll.controller.ts:1178,1192-1193`. Type **B**. Severity: high. Planned fix: resolve the period through `resolveStatementWindow(..., 'TRIAL_BALANCE')` before SQL and return `window` plus resolved bounds. Planned test: BS month/quarter parity, inclusive start/end dates, `BS_PERIOD_NOT_SEEDED`, window metadata.
- [x] **F-9 — Subledger book ledger modal period filter is AD-only custom state.** `client/src/features/finance/SubledgersManagement.tsx:139-140,343,865`. Type **A/C**. Severity: medium. Planned fix: use the shared period hook/picker in the book ledger header and send canonical selectors. Planned test: BS preset parity and window label/metadata.
- [x] **F-10 — Subledger book entries endpoint accepts a date range without the shared resolver.** `server/src/controllers/subledgers.controller.ts:461,470-471`. Type **B**. Severity: high. Planned fix: resolve the period through `resolveStatementWindow` before SQL and return `window`. Planned test: BS month/quarter parity, inclusive dates, `BS_PERIOD_NOT_SEEDED`, window metadata and cursor/export parity.
- [x] **F-11 — Lender statement period filter is AD-only custom state.** `client/src/features/finance/LendersManagement.tsx:246-247,368,1267`. Type **A/C**. Severity: high. Planned fix: use the shared period hook/picker and send canonical selectors; statement CSV header names the resolved window. Planned test: BS preset parity and CSV/window header parity.
- [x] **F-12 — Lender statement endpoint accepts a date range without the shared resolver.** `server/src/controllers/lenders.controller.ts:1915,1927-1928`. Type **B**. Severity: high. Planned fix: resolve through `resolveStatementWindow(..., 'TRIAL_BALANCE')` before SQL and attach `window`. Planned test: BS month/quarter parity, inclusive boundaries, `BS_PERIOD_NOT_SEEDED`, window metadata.
- [x] **F-13 — Lender TDS worklist period filter is AD-only custom state.** `client/src/components/accounting/LenderTdsWorklist.tsx:33-34,51,124`. Type **A/C**. Severity: medium. Planned fix: use the shared period hook/picker; canonical BS selectors and resolved window label. Planned test: BS preset parity, unseeded BS refusal message, window metadata.
- [x] **F-14 — Lender TDS worklist endpoint accepts a date range without the shared resolver.** `server/src/controllers/lenders.controller.ts:1800,1812-1813`. Type **B**. Severity: high. Planned fix: resolve through `resolveStatementWindow` when any period is supplied and return `window`; keep no-period behavior working. Planned test: BS month/quarter parity, inclusive boundaries, `BS_PERIOD_NOT_SEEDED`, window metadata.
- [x] **F-15 — Daily Cash Close uses a raw AD-only date input.** `client/src/features/finance/DailyCashClose.tsx:336-340`. Type **A/C**. Severity: low. Planned fix: use shared `DateField` with `mode={dateMode}` and a BS/AD label; keep the single-day API parameter. Planned test: BS mode renders the Nepali picker and converts to the same AD `dateAD` request.
- [x] **F-16 — Invoice Analysis comparison dates use raw AD-only inputs and custom draft state.** `client/src/features/finance/InvoiceAnalysisRegister.tsx:142-143,475,485`. Type **A**. Severity: low. Planned fix: use shared `PeriodRangeField` for the comparison window (stays an AD comparison range) with Apply/Clear behavior. Planned test: comparison query still sends `compareFrom`/`compareTo` and rejects reversed/partial ranges.

## 3. HR

Screens reviewed:
- `AttendanceLeave` — range filter gap H-1; affected endpoints below.
- `HrReports` — custom preset dropdown / UTC dates gap H-7; affected endpoints below.
- `EmployeeBranchTransfersDialog` — local range filter gap H-10; endpoint below.
- `Payroll` — effective-date as-of single-date control for salary structures and run creation forms; no date-range filter. **No date-range filter, no gap.**
- `EmployeeDirectory`, `EmployeeDocumentsDialog`, `EmployeeProfileDialog`, `EmployeeTransferDialog`, `Lifecycle`, `Performance`, `Recruitment`, `OrgMasters`, `OrgChart`, `PayrollOutputsModal` — forms/profile/list screens with single-record dates, no date-range filter. **No date-range filter, no gap.**

Endpoints reviewed:
- `/api/hr/reports/workforce`, `/api/hr/reports/payroll` — gap H-8.
- `/api/hr/branch-transfers` — gap H-11.
- `/api/hr/attendance`, `/api/hr/holidays`, `/api/hr/leave-requests`, `/api/hr/payroll-inputs`, `/api/hr/shift-roster` — gaps H-2 to H-6.
- `/api/hr/self-service/*`, `/api/hr/branch-transfers/:id/approve|reject`, salary/statutory/recruitment/performance/lifecycle endpoints — no query date range; no gap.

- [x] **H-1 — Attendance & Leave range filter is AD-only local state with UTC defaults.** `client/src/features/hr/AttendanceLeave.tsx:184,296-297,850-861`. Type **A/C/D**. Severity: high. Planned fix: replace local `from`/`to` with `useRegisterPeriodFilter` + `BsPeriodPicker` + `PeriodRangeField`, use localTodayAD for any default, send canonical selectors, show the resolved window. Planned test: BS preset parity with AD twins, end-of-day/NPT boundary, window label.
- [x] **H-2 — HR attendance endpoint accepts raw `from`/`to` without the shared resolver.** `server/src/controllers/hrAttendance.controller.ts:569,574-575`. Type **B**. Severity: high. Planned fix: resolve any supplied period through `resolveStatementWindow` before SQL; keep optional/no-period reads working. Planned test: BS month/quarter parity, inclusive date boundaries, `BS_PERIOD_NOT_SEEDED`.
- [x] **H-3 — HR holidays endpoint accepts raw `from`/`to` without the shared resolver.** `server/src/controllers/hrAttendance.controller.ts:470,475-476`. Type **B**. Severity: high. Planned fix: resolve supplied period through `resolveStatementWindow` before SQL. Planned test: BS/AD parity, inclusive dates, `BS_PERIOD_NOT_SEEDED`.
- [x] **H-4 — HR leave-requests endpoint accepts raw `from`/`to` without the shared resolver.** `server/src/controllers/hrLeave.controller.ts:375,383-384`. Type **B**. Severity: high. Planned fix: resolve supplied period through `resolveStatementWindow` before SQL. Planned test: BS/AD parity, inclusive dates, `BS_PERIOD_NOT_SEEDED`.
- [x] **H-5 — HR payroll-inputs endpoint accepts raw `from`/`to` without the shared resolver.** `server/src/controllers/hrPayrollInputs.controller.ts:183,194-195`. Type **B**. Severity: high. Planned fix: resolve supplied period through `resolveStatementWindow` before SQL and use the resolved AD bounds for the period/day-limit checks. Planned test: BS/AD parity, inclusive dates, `BS_PERIOD_NOT_SEEDED`, day-limit behavior.
- [x] **H-6 — HR shift-roster endpoint accepts raw `from`/`to` without the shared resolver.** `server/src/controllers/hrShiftRoster.controller.ts:58-59`. Type **B**. Severity: medium. Planned fix: resolve supplied period through `resolveStatementWindow` before SQL; keep the default 7-day window when no period is given. Planned test: BS/AD parity, inclusive dates, `BS_PERIOD_NOT_SEEDED`.
- [x] **H-7 — HR Reports uses AD-only presets and UTC day boundaries.** `client/src/features/hr/HrReports.tsx:51-55,76-83,452-453,527-536`. Type **A/C/D**. Severity: high. Planned fix: replace the preset dropdown with `useRegisterPeriodFilter` + `PeriodRangeField` + `BsPeriodPicker`, default to the header fiscal-year window, use localTodayAD, show the resolved window label. Planned test: BS month/quarter parity with AD twins, NPT boundary default, UI preset rendering.
- [x] **H-8 — HR reports endpoints accept `dateFrom`/`dateTo` without the shared resolver and return no window metadata.** `server/src/controllers/hrReports.controller.ts:39,72-99,137,248,312,489` (workforce, payroll). Type **B/C**. Severity: high. Planned fix: accept canonical `from`/`to`/BS selectors (and keep legacy `dateFrom`/`dateTo` mapping), resolve through `resolveStatementWindow` before SQL, return `window` metadata plus resolved `period` bounds; default stays last 365 days when no period is given. Planned test: BS/AD parity, inclusive run/separation dates, `BS_PERIOD_NOT_SEEDED`, `window` metadata parity for both endpoints.
- [x] **H-9 — Branch transfer history dialog uses AD-only local range state.** `client/src/features/hr/EmployeeBranchTransfersDialog.tsx:55-56,65-68,178-185`. Type **A/C**. Severity: medium. Planned fix: use `useRegisterPeriodFilter` + `BsPeriodPicker` + `PeriodRangeField` and send canonical selectors; show the resolved window. Planned test: BS/AD preset parity and window label.
- [x] **H-10 — Branch transfers endpoint accepts `dateFrom`/`dateTo` without the shared resolver.** `server/src/controllers/hrEmployeeBranchTransfers.controller.ts:20,38-63`. Type **B**. Severity: high. Planned fix: map legacy `dateFrom`/`dateTo` and canonical selectors into `resolveStatementWindow` before SQL, return `window` in the response (`{ rows, window }` with backward-compatible array handling where needed) and keep the 500-row ceiling. Planned test: BS/AD parity, inclusive effective-date/created-at NPT boundary, `BS_PERIOD_NOT_SEEDED`, window metadata.

## 4. My Workplace

Screens reviewed (routes under My Workplace):
- `EmployeeSelfService` (`/hr/self-service`, My Profile) — profile read, no date-range filter. **No date filter, no gap.**
- `MyStock` (`/hr/self-stock`) — custody panel, recent movement list, no date-range filter. **No date filter, no gap.**
- `EmployeeAttendance` (`/hr/self-attendance`) — fixed server rolling 90-day window, no user date-range filter. **No date filter, no gap.**
- `EmployeeLeave` (`/hr/self-leave`) — own balances/history, no date-range filter. **No date filter, no gap.**
- `EmployeePayslips` (`/hr/self-payslips`) — own posted/paid payslips, no date-range filter. **No date filter, no gap.**
- `EmployeeDocuments` (`/hr/self-documents`) — own vault, no date-range filter. **No date filter, no gap.**
- Approval/custody views cross-checked: `ApprovalWorkflowCenter` and `AssetLifecycleReviewPanel` (approval route), `EmployeeStockPanel` (custody panel) — status/branch/search filters only; no date-range filter. **No date filter, no gap.**
- Server endpoints `/api/hr/self-service/*`, `/api/employee-stock/*`: no query date-range parameters. **No gap.**

**Explicit zero gaps for My Workplace.**

## Deferred / out of scope

- Vendor TDS, Customer Credit Limits, Journal Maker-Checker, field capture and subscription billing are explicitly out of scope; no broken existing screen or endpoint was found in this audit.
- Legacy `/api/transaction-logs` and `/api/stock-movements` remain on their legacy contract per `docs/dual-date-reporting-plan.md` §8; the screens using them in this audit have no user date-range filter.
- Single-date form fields and non-range controls (payroll effective-date as-of, voucher/recurring templates, employee profile dates, fixed-asset acquisition modal dates, leave request forms, reconciliation statement dates) are not date-range filters and stay unchanged.
- `ChartOfAccountsRegister` and `PostingRulesRegister` have no date-range reads; their shell period controls are not a date-range filter gap.

## Verification

Filled after implementation:

- [x] `npx tsc --noEmit`
- [x] `npm run build`
- [x] `npm test`
- [x] `check:no-inline-sql`, `check:audit-await`, docs truth/count guards
- [x] `scripts/check_stock_ledger_window.ts`
- [x] Headless browser pass over updated routes in all four modules (seeded + unseeded BS period), 0 console errors, 0 failed API calls, BS/AD pickers render cleanly.

Routes checked:
- Dashboards: `/finance/overview` (Budget vs actual tab), `/dashboard`.
- Finance & Accounting: `/finance/accounting/cash-book`, `/finance/accounting/aging`, `/finance/ledger/customers`, `/finance/ledger/vendors`, `/finance/ledger/employees`, `/finance/accounting/subledgers`, `/finance/accounting/lenders`, `/finance/cash-close`, `/finance/analysis/sales`, `/finance/analysis/purchase`.
- HR: `/people/attendance-register`, `/people/reports`, `/people/employees` (Transfers & approvals dialog).
- My Workplace: `/people/profile`, `/people/stock`, `/people/payslips`, `/people/leave`, `/people/attendance`, `/people/documents`.

Results:
- Typecheck and production build passed. Test shard plan covers 441 test files across 6 shards.
- Full suite passed: 159 exclusive + 3,285 parallel = 3,444 tests, 0 failed. The docs-count gate passed after syncing README, handoff and SESSION_NOTES to 3,444.
- `check:no-inline-sql` and `check:audit-await` passed. Docs truth tests and the docs-count gate passed.
- `scripts/check_stock_ledger_window.ts` passed in headless browser.
- Browser pass: 21/21 routes loaded in BS mode with 0 console errors and 0 failed API calls. Seeded BS 2083-04 returned 200 with `window.calendar = BS` and unseeded BS 2050-01 returned 400 `BS_PERIOD_NOT_SEEDED` for Dashboards budgets variance, Finance cash-book and HR workforce report. My Workplace has no date-range filter (zero gaps); its routes loaded cleanly.
