# HR audit remediation and ERP feature roadmap (2026-12-16)

Status: **Phase 1 complete (H1–M11, L12–L13); Phase 2 in progress (P2-1,
P2-2, P2-3, P2-4, P2-5, P2-6, P2-7, P2-8, P2-9, P2-10, P2-11, P2-12, P2-13 and P2-14 complete)**. Phase 1 items passed code review, focused tests, the
full test suite and the repo gates. Phase 2 slices record their own checks in
the verification notes below.

Source: static audit of the HR module done on 2026-12-16 (13 findings plus the
ERP feature suggestions). Work in WSL clone `~/isp-live`.

## Phase 1 — Audit fixes (13 findings)

| # | Sev | Finding | Plan | Status |
|---|---|---|---|---|
| H1 | High | Shift roster id `.slice(0, 60)` truncates the date; long employee/shift ids collide | Use a UUID-backed roster id; the unique seat upsert still returns the existing row | [x] |
| H2 | High | Self-service profile PUT wipes omitted fields and photo | Only write fields present in the body; preserve omitted values | [x] |
| H3 | High | Payroll counts weekends and holidays inside approved leave | Count only non-weekend, non-holiday, non-attendance leave days | [x] |
| H4 | High | Employee import sets `is_active=false` without suspending the login | Reuse login sync in the import transaction | [x] |
| H5 | High | Offboarding completion leaves employee active and without separation date | Set separation date + inactive and suspend login on OFFBOARDING completion | [x] |
| H6 | High | Salary `DEDUCTION`, `isTaxable`, `isSsfApplicable` ignored by draft | Apply flags in statutory base; add `otherDeduction` snapshot + ledger role | [x] |
| M7 | Medium | No mid-month joining/leaving proration | Include period-employed staff and add not-employed days to LOP | [x] |
| M8 | Medium | Inactive employee or inactive leave type accepted | Refuse on leave/attendance writes | [x] |
| M9 | Medium | Leave request cannot cross calendar year | Allow it; clip yearly usage and approval checks by year | [x] |
| M10 | Medium | Org master update is not one transaction | Wrap master + profile + audit in one transaction | [x] |
| M11 | Medium | Self-service profile and shift roster writes are not atomic with audit | Wrap write + audit in one transaction | [x] |
| L12 | Low | Shift roster accepts a missing branch for global accounts | Verify branch exists before write | [x] |
| L13 | Low | Payroll run hard limit of 190 employees per branch/month | Split the run into balanced journal batches; keep each journal under the line cap | [x] |

Notes:

- L13: a run over 190 employees now posts multiple balanced journals under the
  same source id. Each batch holds up to 190 employees and respects the
  1,500-line journal cap (`1 + 7 × 190 = 1331`), and the run's output summaries
  total all batches. A batch also closes early when many cost centres would push
  it over the line cap.
- M7 second half ("unrecorded days do not reduce pay") is a policy choice. The
  existing payroll tests define no attendance as full pay; it stays documented,
  not changed silently.

## Phase 2 — Closed-period ERP HR feature roadmap backlog (only open section)

Must-have / high-value items, to be split into separate delivery slices:

- [x] P2-1a Leave policy engine API: leave type policy fields (accrual method and monthly rate, carry-forward cap and expiry month, half-day, working-days-only, comp-off, encashable), new balance grant columns (`accrued_days`, `carried_forward_days`, `carry_forward_expiry_date`), half-day request flags, day counting with branch holidays, monthly accrual and year-end carry-forward runs, encashment records, and approval delegation (migration 0091).
- [x] P2-1b Leave policy engine UI and tests: Attendance & Leave policy fields on the leave type form, half-day controls on the request form, new balance columns with expiry display and the Encash action, the Leave Policy tab for accrual, carry-forward and delegations, plus API and screen tests.
- [x] P2-2a Payroll rules engine API: branch payroll policy (`proration_basis` CALENDAR_DAYS/WORKING_DAYS/FIXED_30, overtime enabled, multiplier and monthly cap), working-days denominator minus branch holidays, scheduled bonus/arrears items that join the regular draft and reset on discard, OFF_CYCLE runs that pay only pending adjusted amounts beside the regular run, partial payment installments that allocate across line balances, and migration 0092.
- [x] P2-2b Payroll rules UI and tests: Payroll screen Run type selector, Payroll rules modal, Schedules modal with add/cancel, partial payment amount input and Paid card, plus API, unit, screen and schema replay tests.
- [x] P2-3a Employee loan/advance ledger API: branch-owned loan records (`hr_employee_loans`), immutable disbursement/repayment entries (`hr_employee_loan_entries`), create/list/detail/repayment endpoints, overpayment and closed-loan refusal, and migration 0093.
- [x] P2-3b Payroll recovery and UI: active loan installments feed the regular payroll draft automatically, posting records repayment entries linked to the run (guarded once per loan per run), and the Payroll screen Loans modal creates loans and records repayments, plus API and screen tests.
- [x] P2-4a Final settlement API: preview and draft full-and-final statement (`hr_final_settlements`) with notice recovery, leave encashment, gratuity, other earnings/deductions and net; one live settlement per employee; finalize transition; migration 0094.
- [x] P2-4b Final settlement UI and tests: Payroll screen Final settlement modal with draft form, breakdown table and finalize confirmation, plus API and screen tests.
- [x] P2-5 Attendance policy: late/early/undertime/overtime from shifts and grace; regularization workflow. Attendance rows now return late, early, undertime and overtime minutes derived from the shift start/end and grace. HR can request a corrected day through `hr_attendance_regularizations` (migration 0095); approval updates or creates the attendance day and rejection leaves it unchanged. The Attendance & Leave screen shows policy minutes, a Regularize row action, and a Regularizations tab with Approve and Reject actions.
- [x] P2-6 Statutory reports: SSF export, TDS challan/certificate, bank disbursement files. Posted payroll runs now download SSF contribution, TDS challan and TDS certificate CSVs from the Payroll outputs modal; the bank disbursement CSV was already present. All four exports use the manage-only gate because they carry bank, SSF or PAN data.
- [x] P2-7a HR alerts and compliance reminders API: document expiry, contract expiry, probation end, missing bank/PAN/SSF through `GET /api/hr/alerts`, with session branch scope, strict filters and `probationEndAD` on employee records (migration 0089).
- [x] P2-7b HR alerts UI: HR Reports shows the alert summary, severity badges and reminder list, and refetches with the period controls and Refresh button.
- [x] P2-8a Reporting manager hierarchy API: employee records store `reportingManagerId` with active same-branch manager validation and cycle refusal (migration 0090).
- [x] P2-8b Reporting manager UI: the employee form picks an eligible manager (excluding self), shows the assigned manager while editing, saves `reportingManagerId` and shows API rejection reasons as a field error; Employee Directory and Org Chart show managers and let the user walk one level up or down.
- [x] P2-9 Benefits and insurance records. HR can add per-employee benefit and insurance records (`hr_employee_benefits`, migration 0096) with type, plan, provider, policy number, coverage, employee and employer contributions, start/end dates and notes. A branch-scoped API lists, creates and ends records; ending keeps the history as ENDED. The Employee Directory has a Benefits dialog for listing, adding and ending records, with a view-only mode for roles without the HR manage grant.
- [x] P2-10 Performance linked to pay (increment/promotion from appraisal). A signed-off appraisal cycle can produce one pay outcome per employee (`hr_appraisal_pay_actions`, migration 0097) from the weighted final goal rating: an increment creates an effective-dated salary structure with scaled earning components, a new designation promotes the employee, or both happen together. The Performance screen has an Apply pay action on signed-off goal rows with increment percent, new designation, effective date and notes.
- [x] P2-11 Recruitment-to-onboarding handoff. Hiring an accepted candidate now creates the employee and a DRAFT ONBOARDING lifecycle checklist with the signed offer/document and workspace/access items in the same transaction. The hire response returns the checklist id and number, and the Recruitment screen confirms it.
- [x] P2-12 Expense claims in the HR web module. HR can create and submit expense claims from the People & HR Expense Claims screen (`/people/expense-claims`, existing `hr_expense_claims` table) with employee, category, amount, currency, optional ticket code, description and receipt flag. The branch-scoped `/api/hr/expense-claims` API lists claims with filters and decides submitted claims: approve queues an accounting outbox posting, reject cancels it, self-approval is refused, and approval accepts an active `approve.expense` delegation. The screen also shows claim status, decision note and posting state, with a view-only mode for roles without the HR manage grant.
- [x] P2-13 HR dashboard with headcount, attendance, leave, payroll and compliance cards. HR Reports now shows an Attendance card with present, absent and leave days plus recorded attendance overtime hours, aggregated from `hr_attendance` in the selected period and branch scope.
- [x] P2-14 Privacy controls: sensitive-field access log, self-service export. Sensitive employee reads (employee detail and bulk list, F1 profile, own self-service profile, mobile sensitive view and self-service export) append a row to `hr_sensitive_access_logs` (migration 0098, append-only) with the signed-in user, employee, branch, field names, scope and source. HR Reports shows the branch-scoped Sensitive access log. My Profile has a Download my data action that exports the caller's own profile, payslips, leave, attendance, document metadata, benefits, expense claims and loans as a JSON download, with an audit row and access-log entry; employee/user/branch selectors are refused.

## Verification (2026-12-17 — P2-14)

- Focused tests passed: `tests/hrPrivacy.api.test.ts` (sensitive detail, bulk list, F1 profile and own profile reads append scoped access rows while masked or cross-branch reads do not; access-log listing is branch-scoped and refuses selectors, repeated filters and missing permission; self-service export returns only own data with download headers, audit row and access row, and refuses selectors and branch widening; the access log is append-only), `tests/hrReports.ui.test.ts` (Sensitive access log panel renders and refetches with the reports), `tests/hrSelfService.ui.test.ts` (Download my data calls the export helper and shows its note), `tests/hrSelfService.api.test.ts` (existing self-service contract still passes).
- Guard tests passed: `tests/registerRefreshDomains.test.ts` (updated HrReports and EmployeeSelfService surface pins), `tests/branchScopeRegistry.test.ts` (`hr_sensitive_access_logs` exemption), `tests/schemaSource.parity.test.ts`, `tests/schema.drift.guard.test.ts`, `tests/docsTruth.guard.test.ts`, `tests/auditModuleVocabulary.guard.test.ts`, `tests/auditAwait.guard.test.ts`.
- `npx tsc --noEmit` and `npm run lint` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- Schema counts synced to 173 top-level tables and 181 CREATE TABLE blocks; docs test counts synced to 3533; shard plan rebuilt for the new test file.

## Verification (2026-12-17 — P2-12)

- Focused tests passed: `tests/hrExpenseClaims.api.test.ts` (submit validation, permission and branch scope, list filters with outbox state, approve/reject decisions, no self-approval, `approve.expense` delegation, outbox queue/cancel and audit rows), `tests/hrExpenseClaims.ui.test.ts` (route/nav/path/permission/preload wiring, submitting a claim, approving a pending claim with confirmation, rejecting a claim with a required reason).
- Guard tests passed: `tests/registerRefreshDomains.test.ts` (new screen pin, activation tab and screen counts), `tests/sidebarGrouping.test.ts` (Expense Claims in the People group), `tests/branchScopeRegistry.test.ts` (`hr_expense_claims` moved from exemption to branch-scoped resources), `tests/appPaths.test.ts`, `tests/appRouteRegistry.test.ts`, `tests/screenElementMemo.test.ts`, `tests/docsCounts.guard.test.ts`, `tests/docsTruth.guard.test.ts`.
- `npx tsc --noEmit` and `npm run lint` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- Screen counts synced to 132 feature screens and 120 routes; docs test counts synced to 3529; shard plan rebuilt for the two new test files.

## Verification (2026-12-17 — P2-10)

- Focused tests passed: `tests/hrPerformance.api.test.ts` (signed-off cycle increment and promotion update salary and designation, validation, duplicate and cross-branch refusal, open-cycle refusal, promotion without a pay change and audit rows), `tests/hrPerformance.ui.test.ts` (signed-off goal row opens the pay outcome modal and submits the payload).
- Guard tests passed: `tests/registerRefreshDomains.test.ts` (Performance API pin), `tests/branchScopeRegistry.test.ts`, `tests/schemaSource.parity.test.ts`, `tests/schema.drift.guard.test.ts`, `tests/docsTruth.guard.test.ts`.
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- Schema counts synced to 172 top-level tables and 180 CREATE TABLE blocks.
- Docs test counts synced to 3524.

## Verification (2026-12-17 — P2-9)

- Focused tests passed: `tests/hrEmployeeBenefits.api.test.ts` (create validation, permission and branch scope, list filters, ending a record, duplicate-end refusal and audit rows), `tests/hrEmployeeBenefits.ui.test.ts` (directory dialog lists records, adds a record and ends an active one).
- Guard tests passed: `tests/registerRefreshDomains.test.ts` (new dialog pin and screen counts), `tests/branchScopeRegistry.test.ts`, `tests/schemaSource.parity.test.ts`, `tests/schema.drift.guard.test.ts`, `tests/docsTruth.guard.test.ts`.
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- Schema counts synced to 171 top-level tables and 179 CREATE TABLE blocks; screen counts synced to 131 feature screens.
- Docs test counts synced to 3521; shard plan rebuilt for the two new test files.

## Verification (2026-12-17 — P2-13)

- Focused tests passed: `tests/hrReports.api.test.ts` (attendance summary counts presence, absence, leave, half-day, holiday and weekend days, distinct employees and overtime hours in the selected period; branch scope limits the counts; the report still does not mutate source tables), `tests/hrReports.ui.test.ts` (Attendance card renders present, absent and leave figures, and the empty scope renders zero counts).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- No test count or schema count change.

## Verification (2026-12-17 — P2-11)

- Focused tests passed: `tests/hrRecruitment.api.test.ts` (hire returns the onboarding checklist id/number, creates one DRAFT ONBOARDING checklist for the employee with two required PENDING items, and the refused hire creates no checklist), `tests/hrRecruitment.ui.test.ts` (hire confirmation names the onboarding checklist).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- No test count or schema count change.

## Verification (2026-12-17 — P2-5)

- Focused tests passed: `tests/hrAttendancePolicy.api.test.ts` (late/early/undertime/overtime minutes from shift and grace; regularization validation, permission and branch scope; one pending request per employee/date; approval creates and updates attendance; rejection leaves attendance unchanged), `tests/hrAttendancePolicy.ui.test.ts` (policy minutes, Regularize payload, Regularizations tab approve/reject).
- Guard tests passed: `registerRefreshDomains.test.ts`, `uiUxSweep20261030.test.ts`, `schemaSource.parity.test.ts`, `schema.drift.guard.test.ts`, `docsTruth.guard.test.ts`, `branchScopeRegistry.test.ts`, `schemaMigrations.test.ts` (migration 0095 replay), `hrSelfServiceAttendance.api.test.ts`.
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- Docs test counts synced to 3518; shard plan rebuilt for the two new test files.

## Verification (2026-12-17 — P2-6)

- Focused tests passed: `tests/payrollRules.api.test.ts` (SSF export excludes non-SSF staff; TDS challan summary; TDS certificate rows match taxed lines; auditor gets 403), `tests/payrollOutputs.ui.test.ts` (modal pins the three new export buttons and API calls), `tests/registerRefreshDomains.test.ts` (updated Payroll outputs modal API pins).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:no-raw-dialogs`, `check:branch-predicates`, `check:audit-await`, `check:contract-parity`, `check:shard-plan`, `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`, `check:overrides`.
- Docs test counts synced to 3514.

## Verification (2026-12-17 — P2-4)

- Focused tests passed: `tests/hrFinalSettlements.api.test.ts` (preview math
  for notice recovery, leave encashment, gratuity and net; validation,
  permission and branch scope; one live statement per employee; finalize lock
  and audit), `tests/hrFinalSettlements.ui.test.ts` (Final settlement modal
  draft payload and finalize confirmation), `tests/registerRefreshDomains.test.ts`
  (updated Payroll screen API pins), `tests/schemaMigrations.test.ts`
  (migration 0094 replay), `tests/schema.drift.guard.test.ts` and
  `tests/docsTruth.guard.test.ts` (new table count).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Test count docs synced to 3513; shard plan rebuilt for the two new test files.

## Verification (2026-12-17 — P2-3)

- Focused tests passed: `tests/hrEmployeeLoans.api.test.ts` (loan validation,
  permission and branch scope; repayment balance reduction, overpayment and
  closed-loan refusal; auto installment in the regular payroll draft and
  one-time recovery on posting), `tests/hrEmployeeLoans.ui.test.ts` (Loans
  modal create payload and repayment action), `tests/registerRefreshDomains.test.ts`
  (updated Payroll screen API pins), `tests/schemaMigrations.test.ts`
  (migration 0093 replay), `tests/schema.drift.guard.test.ts` and
  `tests/docsTruth.guard.test.ts` (new table counts).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Test count docs synced to 3509; shard plan rebuilt for the two new test files.

## Verification (2026-12-17 — P2-2)

- Focused tests passed: `tests/payrollRules.api.test.ts` (policy defaults,
  validation, permissions and branch scope; scheduled bonus/arrears join the
  regular draft and reset on discard; off-cycle run pays only pending schedules
  and coexists with the regular run; partial payments clear salary payable in
  installments with audit rows), `tests/payrollRules.ui.test.ts` (policy modal
  payload, schedules modal list/create/cancel, off-cycle draft and partial
  payment payload), `tests/payrollDraftComponents.test.ts` (FIXED_30 and
  WORKING_DAYS proration, overtime multiplier/cap/disable and off-cycle draft
  math), `tests/hrPayrollRun.api.test.ts` (21 tests),
  `tests/payrollAccounting.api.test.ts` (21 tests),
  `tests/schemaMigrations.test.ts` (migration 0092 replay),
  `tests/registerRefreshDomains.test.ts`, `tests/financeMicroPermissions.test.ts`
  and `tests/payrollOutputs.ui.test.ts`.
- P2-1 CI follow-up commit `cde4a92` adds BS companion columns for leave
  policy dates and updates the schema/docs table counts; guarded by
  `tests/schema.drift.guard.test.ts`, `tests/financeBsDateWriteGuard.test.ts`
  and `tests/docsTruth.guard.test.ts`.
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Test count docs synced to 3505; shard plan rebuilt for the two new test files.

## Verification (2026-12-17 — P2-1)

- Focused tests passed: `tests/hrLeavePolicy.api.test.ts` (leave type policy
  fields and validation, half-day and working-day day counting with a branch
  holiday, idempotent branch-scoped monthly accrual, capped carry-forward with
  expiry, comp-off earned from weekend and holiday attendance, encashment
  balance deduction and scope checks, and delegation approval),
  `tests/hrLeavePolicy.ui.test.ts` (leave type policy form payload, half-day
  request controls, Leave Policy tab actions, balance columns and the
  encashment modal), `tests/hrSelfServiceLeave.api.test.ts` (updated key
  surfaces), `tests/financeMicroPermissions.test.ts` (updated approval route
  gates), `tests/registerRefreshDomains.test.ts` (updated screen API pins) and
  `tests/hrSelfServiceLeaveWrite.api.test.ts`.
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Test count docs synced to 3496.
- Full test suite not rerun for P2-1; run it before push/PR.

## Verification (2026-12-17 — P2-8b)

- Focused UI and API tests passed: `tests/hrEmployeeProfile.ui.test.ts`
  (manager picker, assigned manager, save payload, four readable field errors,
  Employee Directory hierarchy walk and Org Chart hierarchy walk),
  `tests/registerRefreshDomains.test.ts` (updated screen API pins) and
  `tests/payrollAccounting.api.test.ts` (manager API validation).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Test count docs synced to 3484.
- Full test suite not rerun for P2-8b; run it before push/PR.

## Verification (2026-12-17 — P2-8a)

- Focused tests passed: `tests/payrollAccounting.api.test.ts` (reporting
  manager create, self/cycle/missing manager refusal and clear) and
  `tests/schemaMigrations.test.ts` (replay with migration 0090).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Full test suite not rerun for P2-8a; run it before push/PR.

## Verification (2026-12-17 — P2-7)

- Focused tests passed: `tests/hrReports.api.test.ts` (including new alert
  coverage), `tests/hrReports.ui.test.ts` (alert card render, empty state and
  refetch), `tests/registerRefreshDomains.test.ts` (screen API pin),
  `tests/payrollAccounting.api.test.ts` (employee probation date and import
  coverage), `tests/schemaMigrations.test.ts` (replay with migration 0089).
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- Test count docs synced to 3480.
- Full test suite not rerun for P2-7; run it before push/PR.

## Verification (2026-12-16)

- Full test suite passed: `node scripts/run_tests.mjs` exited 0 with 3,478 tests
  (161 exclusive + 3,317 parallel), 0 failures; the docs-count gate matched 3478.
- `npx tsc --noEmit` passed.
- Repo gates passed: `check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates`, `check:shard-plan`.
- L13 tests: `journalLineCap.test.ts` proves the batch cap and line-cap
  splitting; `payrollAccounting.api.test.ts` posts a 195-employee run as two
  balanced journals, checks both journals stay under 1,500 lines, total
  195,000 debit/credit, 195 salary-payable credits, and that payslips and the
  Finance postings register sum both batches.
- Test count docs synced to 3478; shard plan rebuilt for the new test file
  (445 files).
- Changes committed on `feat/hr-audit-remediation`; no push or PR opened.
