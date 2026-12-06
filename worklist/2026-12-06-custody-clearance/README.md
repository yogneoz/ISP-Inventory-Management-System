# Custody clearance — unified implementation plan (2026-12-06)

Status: **delivered** (2026-12-06) — approved as D1–D6 plus the Phase 8 refusal rule,
then implemented one commit per phase; see [Delivered](#delivered) at the end. One
commit per phase. Architecture is locked: **per-technician custody, with
department/supervisor rollups as read-only reporting.** A department is never a
holder, and a rollup number is never compared with zero to release a checklist.

Source audit: [docs/inventory-custody-audit-2026-12-06.md](../../docs/inventory-custody-audit-2026-12-06.md)
(findings F1–F7, CUST-H1–H6). Open work is also listed in
[worklist/parked.md](../parked.md#open-custody-work-not-parked).

## Approved decisions

| # | Decision | Outcome |
|---|---|---|
| **D1** | Loss journal model | Reclass `Dr Stock Loss / Cr Stock Expense` through a new `STOCK_LOSS` posting role. A loss is refused with a 400 while that default is unset, exactly as stock postings already behave |
| **D2** | Direct `POST /api/employee-stock/loss` | Keep the route for corrections, but gate it on `custody-clearance` and move the panel's UI to `/loss-report` |
| **D3** | Serial strictness on release | Panel routes strict; the phone stays lenient (`strictSerials:false`) because it also records the visit's ONT tag. Orphans are caught by the H1 gate and the new tie-out detectors |
| **D4** | Serial blocking offboarding | One gate, one `EMPLOYEE_STOCK_HELD` code; the message distinguishes units from serialised devices |
| **D5** | Department source | `employees.department` free text for now; no departments table |
| **D6** | Branch-transfer remedy | Refuse transfer creation and approval while stock or serials are held, naming the return-first remedy |
| **P8** | Open loss claims at exit | HR offboarding completion is **refused** while the employee has an open/pending `CUSTODY_LOSS` claim, so the claim is resolved before exit. It is never auto-cancelled |

## Value model (Phases 1–2)

Value follows the **issue document**, and one writer posts it:

- Panel issue (`POST /api/employee-stock/issue`) records the unit cost and posts
  `Dr Stock Expense / Cr Inventory` (`CUSTODY_ISSUE`).
- A stock operation (`CONSUMABLE_ISSUE` with an employee) already posts
  `STOCK_OPERATION` itself; the custody writer records the same unit cost but
  posts nothing (`postValue:false`), so the operation journal stays the only one.
  The operation reversal likewise returns custody with `postValue:false` and
  reverses its own journal by source.
- Return reverses the exact FIFO issue cost of the units coming back
  (`CUSTODY_RETURN`), so a partial return credits only what returned.
- Consume posts nothing: the value was expensed at issue.
- Loss posts the D1 reclass (`CUSTODY_LOSS`) at the FIFO issue cost.
- Transfer posts nothing: the units never leave the branch.

## Phases and commits

1. **Plan** — this file.
2. **Phases 1–2, atomic GL foundation + single writer** — migration
   `0081_custody_value_and_clearance.sql` (+ `scripts/schema.sql`),
   `stockPosting.service.ts`, `custodyPosting.service.ts`,
   `inventoryPostingRegistry.ts`, `employeeStock.repo.ts`,
   `employeeStock.controller.ts`, `inventory.controller.ts`, `misc.controller.ts`,
   posting-default seeds. Tests: `tests/custodyPosting.api.test.ts` plus extended
   `employeeStock`/`stockOperationCustody` coverage. Gate: exactly one journal per
   physical movement.
3. **Phase 3, F6** — one serial per unit on panel issue for serial-tracked
   products (`employeeStock.repo.ts`, `employeeStock.controller.ts`,
   `EquipmentCustody.tsx`).
4. **Phase 4, CUST-H1** — `readEmployeeStockCustody` also reads
   `serial_log` `IN_CUSTODY`; completion refuses when units or serials are held;
   `Lifecycle.tsx` shows the devices.
5. **Phase 5, CUST-H5** — the separation-date deactivation in
   `payroll.controller.ts` reads custody in the same transaction and refuses.
6. **Phase 6, CUST-H2/H3** — transfer creation and approval refuse while stock or
   serials are held; the custody read becomes branch-scopable and reports units
   held at another branch.
7. **Phase 7, F4** — `custody-clearance` operation, granted to HR, branch and
   inventory managers; `/return` and `/consume` accept it as an alternative to
   `consumable-issue-reverse`, audited with actor and holder.
8. **Phase 8, F5 + CUST-LOSS** — `/consume` requires `workOrderId` or a reason;
   `/loss` also needs `custody-clearance`; the panel's loss action becomes a
   report; completion refuses an open `CUSTODY_LOSS` (P8).
9. **Phase 9, F3 + F7 remainder** — read-only department rollup endpoint,
   `serialInCustodyWithoutHolding` and `holdingAtAbandonedBranch` drift rows, both
   rendered on `EquipmentCustody.tsx`.
10. **Phase 10** — web work-order completion consumes custody like the phone.
11. **Phase 11** — audit note, parked rows, this file and the session note; full
    gate run; file modes and artifacts checked.

## Boundaries

- No new holder dimension, no nullable or crew `employee_id`.
- SQL lives in `server/src/models/*` (the repository's `check:no-inline-sql` rule).
- Every new branch-scoped read is registered with `check:branch-predicates`.
- Each phase lands with its tests; the next phase starts only after the previous
  one is green and committed.

## Delivered

Every phase landed with its tests and a clean tree. Commits, in order:

| Phase | Commit | Subject |
|---|---|---|
| plan | `622abe2` | Approval of the custody-clearance plan |
| 1–2 | `7632b11` | Custody value: one writer, `STOCK_LOSS`, FIFO cost |
| 3 | `7a6fd9e` | Panel issue requires one serial per unit |
| 4 | `f274d9e` | Offboarding sees serials, one `EMPLOYEE_STOCK_HELD` gate |
| 5 | `6b05ae6` | Separation write reads custody |
| 6 | `7e12cd2` | Transfers refuse held custody; branch-scoped read |
| 7 | `09c2043` | `custody-clearance` operation and audit |
| 8 | `402c168` | Consume evidence, gated `/loss`, open claim blocks exit |
| 9 | `26cd294` | Department rollup, drift detectors |
| 10 | `61d2fb5` | Web completion consumes custody |
| 11 | this commit | Audit note, parked rows, this file, session note, gates |

Rules the plan set and the code now holds: a department is never a holder, a rollup
never releases a checklist, and every refusal names the individual, the product and
the unit count.
