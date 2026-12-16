# HR audit remediation and ERP feature roadmap (2026-12-16)

Status: **Phase 1 complete (H1–M11, L12)**; L13 deferred to Phase 3. Phase 2 is
the ERP feature roadmap from the 2026-12-16 HR audit and stays as backlog. Each
item is checked off only after code + focused test pass.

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
| L13 | Low | Payroll run hard limit of 190 employees per branch/month | Keep documented ledger line limit; see note below | [ ] |

Notes:

- L13: the 190-employee cap comes from the 1,500-line journal cap
  (`1 + 7 × 190 = 1331` after the fixed-deduction credit). A higher cap needs
  journal splitting, not a bigger constant. Tracked as Phase 3 item P3-2.
- M7 second half ("unrecorded days do not reduce pay") is a policy choice. The
  existing payroll tests define no attendance as full pay; it stays documented,
  not changed silently.

## Phase 2 — ERP HR feature roadmap (suggested)

Must-have / high-value items, to be split into separate delivery slices:

- P2-1 Leave policy engine: accrual, carry-forward, expiry, half-day, working-day count, comp-off, encashment, delegation.
- P2-2 Payroll rules engine: proration policy, overtime policy, bonus/arrears scheduling, off-cycle runs, partial payments.
- P2-3 Employee loan/advance ledger with installments and balance tracking.
- P2-4 Exit and final settlement: notice pay, leave encashment, gratuity, full-and-final statement.
- P2-5 Attendance policy: late/early/undertime/overtime from shifts and grace; regularization workflow.
- P2-6 Statutory reports: SSF export, TDS challan/certificate, bank disbursement files.
- P2-7 HR alerts and compliance reminders (document expiry, contract expiry, probation end, missing bank/PAN/SSF).
- P2-8 Reporting manager hierarchy on employee records.
- P2-9 Benefits and insurance records.
- P2-10 Performance linked to pay (increment/promotion from appraisal).
- P2-11 Recruitment-to-onboarding handoff.
- P2-12 Expense claims in the HR web module.
- P2-13 HR dashboard with headcount, attendance, leave, payroll and compliance cards.
- P2-14 Privacy controls: sensitive-field access log, self-service export.

## Phase 3 — Follow-ups (not started)

- P3-1 M7 policy: unrecorded attendance days do not reduce pay today. Confirm
  the policy before changing it.
- P3-2 L13: journal splitting so a payroll run can exceed 190 employees.

## Verification (2026-12-16)

- Focused suites passed: `payrollDraftComponents` (2), `hrShiftRoster`,
  `hrSelfService`, `hrLifecycle`, `hrSelfServiceLeaveWrite`, `hrReports`,
  `payrollAccounting`, `schemaMigrations`, `journalLineCap`.
- `npx tsc --noEmit`, `npm run check:no-inline-sql`, `check:audit-await`,
  `check:imports-declared`, `check:test-fixtures`, `check:shard-drift`,
  `check:branch-predicates` passed.
- Test count synced with `scripts/syncTestCounts.ts` (3476).
- Full CI on the PR pending.
