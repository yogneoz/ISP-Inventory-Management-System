# Inventory custody audit — HR offboarding clearance

_2026-12-06 · read-only audit of `HEAD 965fa13` plus read-only SQL against the dev database.
**No code was changed.** This pass added this document and corrected the worklist
records that contradicted it (§4.1); no application code, migration, test, seed or
config file was touched._

Scope: the whole stock-custody chain (branch stock → technician → job/customer) and the HR
clearance that depends on it. The open product decision is recorded here so the implementation
plan starts from it:

> **Decided direction (F3): per-technician custody, with department/team rollups as reporting
> only.** Personal accountability stays the holder model, because HR offboarding already relies
> on "this named employee holds N units" being the thing that blocks an exit.

The prior pass produced findings F1–F7 against the inventory process; they are carried forward in
the appendix unchanged. Sections 1–5 are new: they audit the HR offboarding flow and state which
of F1–F7 change it.

## Verdict

The offboarding gate is real and well built — it is derived, locked, transactional and tested. It
is also **incomplete and, on two ordinary HR paths, either bypassed or unsatisfiable**:

1. It reads two of the three custody books. Quantity holdings and whole fixed assets are gated;
   `serial_log.holder_employee_id` is never consulted, so a completed clearance can leave the
   serial register naming the leaver as the holder of a device.
2. `PATCH /api/employees/:id` can set a separation date and deactivate the employee (and the login)
   with no custody check at all. The checklist is one exit; the employee master is a second,
   ungated one.
3. Approving a branch transfer moves `employees.branch_id` and nothing else. Stock issued under the
   old branch then cannot be returned through any endpoint, while the checklist keeps refusing
   completion on it — an unclearable exit.
4. The role that signs completion does not hold the permission that performs the return the gate
   demands, so clearance depends on a third party.

Recommended shape for the plan: keep the per-technician gate as the authority; add serials to it;
add one named clearance operation instead of widening `consumable-issue-reverse`; close the
separation-date and branch-transfer bypasses; keep team rollups strictly read-only.

## 0. Delivered (2026-12-06)

Every finding in this note was implemented in the approved plan
([worklist/2026-12-06-custody-clearance](../worklist/2026-12-06-custody-clearance/README.md)),
one commit per phase, without weakening a gate:

| Finding | What shipped | Commit |
|---|---|---|
| **F1/F2** | Panel issue, return and loss post value through one writer (`custodyPosting.service.ts`): issue expenses, return reverses the exact FIFO issue cost, loss reclassifies `Stock Loss / Stock Expense` via `STOCK_LOSS`; stock operations keep their own journal (`postValue:false`), so nothing double-posts | `7632b11` |
| **F6** | Panel issue on a serial-tracked product requires one serial per unit (`SERIAL_COUNT_MISMATCH`); stock operations keep their lenient count and record `serialsHandled` | `7a6fd9e` |
| **H1** | The derived custody read returns `deviceSerials` from `serial_log IN_CUSTODY`, and completion refuses units **or** serials under the one `EMPLOYEE_STOCK_HELD` code | `f274d9e` |
| **H5** | `PATCH /api/employees/:id` with a separation date reads custody in its own transaction and refuses | `6b05ae6` |
| **H2/H3** | Transfer creation and approval refuse while stock or serials are held; the custody read is branch-scopable and reports `otherBranchUnits`/`otherBranchSerials` instead of hiding them | `7e12cd2` |
| **H4** | `custody-clearance` operation (HR/branch/inventory managers); `/return` and `/consume` accept it, audited `CLEAR_EMPLOYEE_STOCK_CUSTODY` | `09c2043` |
| **F5 + CUST-LOSS + P8** | `/consume` requires a work order or a reason; `/loss` also needs `custody-clearance` (the panel reports); completion refuses a pending `CUSTODY_LOSS` claim (`CUSTODY_LOSS_OPEN`) rather than cancelling it | `402c168` |
| **F3 + F7 remainder** | Read-only `GET /api/employee-stock/departments` rollup, plus `serialInCustodyWithoutHolding` and `holdingAtAbandonedBranch` detectors rendered on the tie-out screen | `26cd294` |
| **F6 (web)** | Work-order completion on the web consumes custody in the same transaction as the close, with the phone's optional serial evidence | `61d2fb5` |

The two rules the plan set are now enforced in code and tests: a department is
never a holder (the rollup is read-only and gates nothing), and the offboarding
refusal keeps naming the individual, the product and the unit count.

## 1. What "HR offboarding" is in this codebase

One entity pair — `hr_lifecycle_checklists` + `hr_lifecycle_checklist_items` — with a derived
custody summary that is never stored. There is no separate offboarding service, queue or job: the
checklist *is* the offboarding.

| Step | Endpoint | Gate | What it touches |
|---|---|---|---|
| List / read | `GET /api/hr/lifecycle-checklists[/:id]` | `hr-employee-view` \| `gl-payroll-manage` | header, items, `fixed_assets`, live custody summary |
| Create | `POST /api/hr/lifecycle-checklists` | `hr-employee-manage` \| `gl-payroll-manage` | inserts header + generated items |
| Open / edit | `PATCH /api/hr/lifecycle-checklists/:id` | same write gate | status `DRAFT → OPEN`, dates, notes |
| Add item | `POST …/:id/items` | same write gate | an ASSET item pins a `fixed_assets` row |
| Complete item | `POST …/:id/items/:itemId/complete` | same write gate | returns the asset, deactivates/activates the account |
| **Complete checklist** | `POST …/:id/complete` | same write gate | **the custody gate**, then the completion stamp |

Routes and gates: `server/src/routes/hr.routes.ts:140-144, 742-793`. Controller:
`server/src/controllers/hrLifecycle.controller.ts`. SQL: `server/src/models/hrLifecycle.repo.ts`.

Call graph of the gate:

```
POST …/:id/complete
  └─ HR_LIFECYCLE_LOCK_SQL                     (header FOR UPDATE)
  └─ HR_LIFECYCLE_PENDING_REQUIRED_SQL         (409 while a required item is PENDING)
  └─ readEmployeeStockCustody(employeeId, {client, forUpdate:true})
       └─ SELECT … FROM employee_stock_holdings h JOIN products p …
          WHERE h.employee_id = $1 AND h.quantity > 0  FOR UPDATE OF h
  └─ custody.units > 0 → ApiError(409, code:'EMPLOYEE_STOCK_HELD')  → whole transaction rolls back
  └─ HR_LIFECYCLE_COMPLETE_SQL + audit row
```

`readEmployeeStockCustody` (`server/src/models/employeeStock.repo.ts:213-241`) is the single
function both the detail read and the completion check call, so the banner and the refusal can
never disagree. The completion read runs in the completion transaction under `FOR UPDATE OF h`,
which is the correct construction: a concurrent return either lands before the check or waits.

## 2. What the gate actually covers

| Custody book | Authoritative table | Read by offboarding? | Cleared by offboarding? |
|---|---|---|---|
| Issued quantities | `employee_stock_holdings.quantity` | **Yes** — banner and hard 409 | No; it must be returned from My Stock / the employee profile first |
| Whole assets (CPE, test gear) | `fixed_assets.assigned_employee_id` | **Yes** — one generated `RETURN_ASSET` item per asset, plus a branch check at creation | **Yes** — item completion calls `collectCpeFixedAsset` |
| Device serials | `serial_log.holder_employee_id` (`status = 'IN_CUSTODY'`) | **No — never read** | Only if a movement happens to name the serial |
| Linked login | `users.status` | **Yes** — `DEACTIVATE_ACCOUNT` item | **Yes** |
| Pending loss claims | `approval_requests` (`CUSTODY_LOSS`, `PENDING`) | No | No |
| Van stock implied by work orders | `field_work_orders` | No | No |

A grep for `serial` in `hrLifecycle.controller.ts` returns nothing: the HR module has no concept of
a device identity. That is the structural gap in §3 H1.

Two things the gate does well and the plan should not regress:

- The custody "item" is **derived on every read** (`hrLifecycle.controller.ts:247-252`) and cannot be
  ticked by hand; the UI says so (`client/src/features/hr/Lifecycle.tsx:707-740`).
- The refusal is typed (`EMPLOYEE_STOCK_HELD`) and writes nothing — status, stamp and audit row all
  roll back, proven by `tests/hrOffboardingCustody.api.test.ts` (4 cases) and
  `tests/hrLifecycle.api.test.ts:543`.

## 3. Findings

### H1 — The gate cannot see serial-level custody (High)

**Evidence.** `readEmployeeStockCustody` reads only `employee_stock_holdings`
(`employeeStock.repo.ts:219-227`); the fixed-asset query reads only `fixed_assets`
(`hrLifecycle.repo.ts:207-218`). Serial custody lives in a third table — `serial_log.status`,
`serial_log.holder_employee_id`, written by `server/src/models/inventory.repo.ts:1602-1657` and
documented in `docs/serial-register-audit.md` §6f — and no HR code path mentions it.

**Why it is reachable, not theoretical.** The release helper returns immediately when no serials are
named:

```
serialCustody.service.ts:243-248   releaseCustodySerialsInDb(…) { const serials = …; if (serials.length === 0) return []; }
serialCustody.service.ts:196-201   issueCustodySerialsInDb(…)   { const serials = …; if (serials.length === 0) return []; }
```

A return of one unit that omits `deviceSerials` therefore zeroes the holding (the projection is
rebuilt from the movement sum, `employeeStock.repo.ts` `appendMovement`) while the device stays
`IN_CUSTODY` under that employee. The panel requires serials on **issue** for a serial-tracked
product (`client/src/features/inventory/EmployeeStockPanel.tsx:190-198`) but sends them only
"if any" on return/consume/loss (`:207, :220`), and the server enforces neither direction
(`employeeStock.controller.ts:164-177` checks only that *if* serials are sent, the count matches the
quantity). The phone's completion is deliberately lenient (`strictSerials: false`,
`mobile.service.ts:1017-1040`) and skips units it does not hold.

**Consequence at clearance.** `POST …/:id/complete` succeeds with `serial_log` still saying the
leaver holds a device. The account is then deactivated, so the register shows an ex-employee as
holder; the "return it from My Stock" remedy in the 409 no longer has an owner. The opposite drift
(issued without serials) leaves the unit `IN_STOCK` while the technician physically has it, which
lets the branch sell or deploy a device that is on a van — that direction still blocks offboarding
on the holding, but the register is already wrong at the moment of clearance.

**Remedy direction.** This is F6 plus a small HR change: make holdings and `serial_log` move
together (one serial per unit on issue for serial-tracked products; a return/consume/loss without
serials either refuses or is capped to units that have no serial), then add serials to the derived
custody summary so the same 409 covers them. Do not build a second gate: extend
`readEmployeeStockCustody` with an optional serial branch, keeping one refusal code.

**Dev database today.** Latent: 0 rows with a holder (`serial_log`: 60 `IN_STOCK`,
24 `SOLD`, 8 `POP_LOCATION_ASSIGNED`, 4 `CUSTOMER_ASSIGNED`), and the demo custody fixtures do not
post serials.

### H2 — A branch transfer makes custody unclearable (High, latent)

**Evidence.** `POST /api/employees/:id/transfer` only *requests* a move (`payroll.controller.ts:935-1006`);
approval sets the branch and stamps the request (`payroll.controller.ts:1013-1120`) via
`EMPLOYEE_SET_BRANCH_SQL` (`payroll.repo.ts:406`). Nothing in either transaction touches
`employee_stock_holdings`, `employee_stock_movements`, `fixed_assets` or `serial_log`.

Every custody write derives its branch from the employee (`employeeBranchId`) and rebuilds the
projection for the `(employee, product, branch)` triple. After a transfer:

- the holding row still exists under the **old** branch;
- `readEmployeeStockCustody` is employee-wide, so the checklist still counts it and refuses
  completion;
- `POST /api/employee-stock/return` now resolves the **new** branch, computes
  `0 - quantity < 0` and refuses `INSUFFICIENT_HOLDING` (409). Consume, loss and audit resolve the
  same branch and fail the same way;
- `POST /api/employee-stock/transfer` refuses to move custody across branches by design;
- nothing in the UI can re-key the row.

Remedies left to an operator: transfer the employee back, run SQL, or a `CUSTODY_LOSS` approval
whose request row still carries the old `branchId` (`misc.controller.ts:395, 430-470`) — available
only for stock actually lost, and only as an accident of the stored branch.

**Consequence.** A leaver who was transferred while holding stock has an offboarding that can never
be completed through the product. It is latent in the dev database (0 holdings whose `branch_id`
differs from the employee's branch), so no demo data proves or disproves it.

**Remedy direction.** Pick one and state it in the plan: (a) refuse transfer approval while the
employee holds stock, with the return-first remedy named — cheapest, matches the fixed-asset
precedent that already refuses checklist *creation* when an assigned asset sits in another branch
(`hrLifecycle.controller.ts:424-430`); (b) move the holdings and issue a paired
`TRANSFER_OUT`/`TRANSFER_IN` in the transfer transaction, which requires deciding what the ledger
means when the branch shelf never received the units; or (c) allow a return against the holding's
own branch with an explicit cross-branch clearance permission. (a) is the smallest correct change
and keeps the "custody does not cross branches directly" rule already written into
`transferEmployeeStock`.

### H3 — The gate is employee-wide while the permission is branch-scoped (Medium)

`readEmployeeStockCustody(employeeId)` has no branch parameter, and `assertBranch` only checks the
*checklist header* (`hrLifecycle.controller.ts:398, 545`). So an HR account in branch B, holding a
checklist for an employee who moved out of A, sees A's product names and quantities in the banner
and in the 409 text — while the inventory screen would not show them, because
`GET /api/employee-stock?employeeId=` is scoped by `readableBranchIds`.

Same-rooted as H2 (person-scoped custody vs branch-scoped permissions), different consequence: a
small cross-branch disclosure inside one company plus an inconsistency between two screens. Resolve
together with H2: either scope the read to the checklist branch and add an explicit "also held at
another branch" line, or keep the read cross-branch and permission it deliberately.

### H4 — The signer cannot perform the return the gate demands (High)

Completion needs `hr-employee-manage` or `gl-payroll-manage`
(`hr.routes.ts:144`, `hrLifecycle.controller.ts:99-119`). The return it insists on needs
`consumable-issue-reverse`. Defaults (`client/src/utils/permissionMatrixData.ts`):

| Operation | HR_MANAGER | BRANCH_MANAGER | FIELD_TECHNICIAN | INVENTORY_MANAGER | HEAD_OFFICE_ADMIN |
|---|---|---|---|---|---|
| `hr-employee-manage` (:166) | **true** | false | false | false | true |
| `employee-stock-view` (:65) | false | true | true | true | true |
| `stock-deploy` (:78) | false | true | **false** | true | true |
| `consumable-issue-reverse` (:61) | false | **false** | **false** | true | true |
| `custody-writeoff` (:68) | false | true | false | true | true |

HR roles are denied everywhere and then granted only HR-master keys (`:161-169`), so an HR Manager
can read the block, cannot clear it, and cannot let the leaver clear it (a technician never holds
`consumable-issue-reverse`). A Branch Manager can *see* custody and write off a loss, and can issue
(`stock-deploy`), but cannot execute a return or a consume. Only inventory/head-office roles can.

**Why the tests do not catch it.** `tests/hrOffboardingCustody.api.test.ts:113-120` installs its own
matrix that grants a `BRANCH_MANAGER` both `hr-employee-manage` and `consumable-issue-reverse`. The
real matrix grants that combination to nobody except head office. The suite proves the gate works
for a privileged super-user, not for the role the product expects to run offboarding.

**Remedy direction (F4, decided here).** Add one operating permission — call it
`custody-clearance` — meaning "may return/consume stock on behalf of a named holder". Grant it to
`HR_MANAGER`, `INVENTORY_MANAGER`, `BRANCH_MANAGER`, `HEAD_OFFICE_ADMIN`, `SUPER_ADMIN`; keep it
false for `FIELD_TECHNICIAN` (a leaver clearing their own exit defeats the check) and for
`AUDITOR`. Wire it on the return/consume routes as an alternative to `consumable-issue-reverse`,
keeping the same branch pinning and the same ledger writes — a permission, not a second code path.
Do **not** simply widen `consumable-issue-reverse` to technicians: that also unlocks branch-stock
reversal on stock operations.

### H5 — The employee master is a second exit that ignores custody (High)

`PATCH /api/employees/:id` accepts `separationDateAD`; when the date is today or earlier the record
is deactivated in the same statement and "the linked login below" is suspended
(`payroll.controller.ts:791-808`). Gate: `hr-employee-manage` | `gl-payroll-manage` — the same
permission that signs the checklist, but with **no custody read, no checklist and no refusal**.
There is no employee delete endpoint, so this is the only hard exit besides the checklist.

**Consequence.** HR can end an employment, lock the login and leave the van stock in the leaver's
name, with no record that a clearance was skipped. Everything the checklist guarantees (derived
custody, one refusal code, audit row) is bypassed by a single PATCH.

**Remedy direction.** On a separation write, call `readEmployeeStockCustody` in the same
transaction (same `FOR UPDATE OF h`) and refuse with `EMPLOYEE_STOCK_HELD` — or, if a hard block is
unacceptable for payroll corrections, require an explicit acknowledgement flag and write an audit
row that names the stock left behind. Either way the gate must be reachable from both exits, or the
plan should state that the employee master is not an offboarding path and remove the separation
field from ordinary edits.

### H6 — Pending custody claims do not block completion (Low)

A loss report writes an `approval_requests` row (`type = 'CUSTODY_LOSS'`, `PENDING`) and changes no
holding (`employeeStock.repo.ts` `reportEmployeeStockLoss`); approving it later executes the
write-off against the holder and the branch stored on the request
(`misc.controller.ts:430-470`). Offboarding never looks at those rows, so a leaver can be cleared
while their claim is unresolved; the approval then executes against a deactivated employee, or
refuses because the holding is already gone, and can only be rejected to clear the queue.

No stock leaks, but the exit record and the approval record disagree. Cheap fix inside the F5 work:
either treat an open `CUSTODY_LOSS` for the employee as a pending item, or cancel such claims in the
completion transaction with an audit row.

## 4. What the planned fixes change in HR offboarding

| Fix | Effect on the offboarding flow | Required change |
|---|---|---|
| **F1** two issue paths / no journal from the panel | None directly; a unified writer must keep `employee_stock_holdings` as the projection the gate reads | Keep the gate on the projection; do not introduce a second custody table |
| **F2** returns/loss never reverse the expense | None on the gate, but at clearance the GL still carries the expense of returned units, so final settlement overstates stock expense | No HR code change; worth stating in the plan as an accounting consequence |
| **F3** team rollups (decided: per-technician custody) | **Must not change the gate's subject** | Rollups are a read-only aggregate; no nullable/crew `employee_id`, no team holder. Offboarding keeps reading `employee_stock_holdings.employee_id` and `fixed_assets.assigned_employee_id`. Show a department rollup on the checklist as context only, never as the pass condition |
| **F4** clearance permission | **Directly required** — see H4 | Add `custody-clearance`; keep completion on the HR grants; let the signer clear on the holder's behalf with an audit row naming actor and holder |
| **F5** consume evidence requirement | No gate impact; forward-only (a leaver's past consumption cannot be re-evidenced) | None in HR; do not backfill history into refusals |
| **F6** serials on custody movements | **Required for H1** | One serial per unit on issue for serial-tracked products; return/consume/loss must not silently orphan a serial; then extend the derived custody summary to serials |
| **F7** tie-out screen unused | Best detector for H1 and H2 drift | Surface it, and add two rows to it: "serial IN_CUSTODY with no holding" and "holding at a branch the employee has left". Link it from the offboarding block |

Binding rules for the F3 decision (write them into the plan so a later rollup cannot weaken the
exit check):

1. The holder is always one employee id; a department is never a holder.
2. Any "team" number is an aggregate over holders and is never compared with zero to release a
   checklist.
3. The offboarding refusal keeps naming the individual, the product and the unit count.

### 4.1 Worklist reconciliation (2026-12-06)

The worklist was corrected in the same pass, so the plan is built on one set of
facts. No entry was deleted: each one the code or this audit contradicts was
rewritten to say what shipped and what remains.

| Record | What it said | What the code says | Action |
|---|---|---|---|
| `worklist/parked.md` **CUST-SERIAL** | parked; "the ledger is quantity-based by design" | serial custody shipped 2026-11-26 (`serial_log.holder_employee_id`, `serialCustody.service.ts`, `serial-register-audit.md` §6f) | **Closed** as a decision, pointing at the shipped implementation and at H1 |
| `worklist/parked.md` **CUST-TRANSFER** | parked; "no endpoint or UI" | `POST /api/employee-stock/transfer` (`stock-out`), a paired OUT/IN movement, a stated cross-branch 409, and `EquipmentCustody.tsx` calling it | **Corrected**: implemented person-to-person in one branch; the open item is H2 (the *employee* branch transfer), not the custody transfer |
| `worklist/parked.md` **CUST-LOSS** | parked; "the approval gate is not [enforced]" | `/loss-report` writes a pending `CUSTODY_LOSS`; approval executes it and needs `custody-writeoff` + `stock-deploy` (`misc.controller.ts`) | **Corrected**: queue and approver exist; the open rule is whether direct `/loss` may bypass the queue |
| `worklist/2026-11-19-app-structure-and-employee-stock/README.md` | slice 2 "offboarding cannot be left dangling"; transfer, loss approval and serial custody listed as undecided in their 2026-11-20 wording | H1, H2, H4, H5 above | **Corrected and flagged**: the slice closed the holdings book only; a "superseded in part" note and corrected follow-up statuses were added |
| `worklist/README.md` | three undecided Part B items, all parked | two delivered, one decision open | **Corrected** to point at the above |
| `worklist/parked.md` (new section) | — | H1–H6 had no record in the worklist | **Added** "Open custody work (not parked)" so the file cannot be read as "custody is finished" |

Rows checked and left alone because they do not conflict: the cash-custody material in
`2026-11-12-accounting-core` is GL account custody, not employee stock;
`2026-11-20-subscription-billing` item 6 refers to `CUST-LOSS`, which is still an open
decision and is now described accurately in `parked.md`;
`2026-11-17-advisory-hardening` only links to the employee-stock note.

Still stale and **outside this pass's write scope**: `SESSION_NOTES.md:61` says "Transfer
semantics, loss approval and serial-level custody are parked", which §4.1 contradicts. It
should be amended when the plan is locked; it was left untouched because this pass was
restricted to `worklist/` and this note. `docs/session-notes/2026.md` carries the same
2026-11-20 sentence, but that file is the historical session log whose preamble says the
code wins, so it stands as written.

## 5. Acceptance tests to attach to the plan

1. **Serials block clearance (H1).** Issue a serial-tracked unit to the leaver with its serial, then
   complete every item and attempt completion — refused while `serial_log.holder_employee_id` is
   still that employee. Then attempt a return that names no serial: either refused, or the serial is
   released; in both cases the register and the checklist agree afterwards.
2. **Transfer cannot strand stock (H2).** With a holding in place, attempt the branch transfer:
   refused with a named remedy (option a), or custody is migrated and the checklist can then be
   completed without SQL.
3. **Real matrix, no test-only grants (H4).** Run the offboarding test with the default matrix: an
   `HR_MANAGER` must be able to clear (with `custody-clearance`) or must receive a 403 that names
   who can. Pin whichever is decided.
4. **Separation PATCH is gated (H5).** `PATCH /api/employees/:id` with a separation date for an
   employee holding stock is refused `EMPLOYEE_STOCK_HELD` (or writes the acknowledgement audit row),
   and writes no separation date on refusal.
5. **Rollups do not release (F3).** With stock in the leaver's department held by a colleague,
   completion of the leaver's checklist behaves exactly as if the colleague's stock did not exist.

## 6. Verification status and limits

- Read-only. `HEAD = 965fa13c91a832fb9bc2eceeb08d6a80c42646e5`, worktree clean before this pass.
  Only this note and markdown under `worklist/` were written; no application code, migration,
  seed, test or configuration file was modified, no server was started and no screen was opened.
- Code paths above were read in the repository, not inferred. Line references are to this commit.
- Database facts were read with `psql` (read-only `SELECT`s) against the dev database:
  `serial_log` 60 `IN_STOCK` / 24 `SOLD` / 8 `POP_LOCATION_ASSIGNED` / 4 `CUSTOMER_ASSIGNED`, 0 rows
  with a holder; 0 holdings whose branch differs from the employee's current branch; 9 holdings rows
  in total; 0 fixed assets assigned to an employee; 0 `CUSTODY_LOSS` approval rows; one demo
  offboarding checklist (`OFF-2083-DEMO-001`, `DRAFT`) for Rajan Rai (Field Fiber Operations)
  showing 1 held unit.
- Not verified by execution: H1, H2 and H5 are proven by reading the write paths and the schema, not
  by reproducing a failure end to end. The dev database has no serial in custody and no
  post-transfer holding, so the data cannot demonstrate them; tests 1, 2 and 4 above are the first
  things to run when the fix is authorised.
- Worklist drift, reconciled in this pass (§4.1): `worklist/parked.md` listed **CUST-SERIAL**
  as parked and described the ledger as quantity-only, and listed **CUST-TRANSFER** as having
  "no endpoint or UI" — all against the code. Those rows are now closed or corrected there, and
  the open findings H1–H6 are recorded beside them. One stale sentence remains outside this
  pass's write scope: `SESSION_NOTES.md:61` still calls transfer, loss approval and serial-level
  custody "parked".

## Appendix — the inventory findings this note continues (F1–F7)

Recorded from the 2026-12-06 pass over the stock chain (route → controller → repo/SQL → journal).
The findings are quoted as written; their delivery is in §0 above.

- **F1 — Two issue paths, one of them invisible to the books.** Stock reaches a technician either as
  a `CONSUMABLE_ISSUE` stock operation (with a journal) or through the custody panel
  (`POST /api/employee-stock/issue`, `stock-deploy`), which writes the movement, the projection and
  `inventory_stock` but posts no journal. The same physical event therefore costs the P&L in one path
  and not in the other.
- **F2 — Returns and losses never reverse the expense.** `returnEmployeeStock`, `consumeEmployeeStock`
  and `recordEmployeeStockLoss` move quantities and (for loss) leave the ledger's stock expense where
  the issue put it. Value returned to the shelf stays expensed.
- **F3 — No team dimension, and the tie-out endpoint has no caller.** Custody is keyed
  `(employee_id, product_id, branch_id)` with no department or crew rollup, and
  `GET /api/employee-stock/tieout` is implemented and unrendered. Decided here: per-technician
  custody, department rollups read-only.
- **F4 — The people holding the stock cannot return or consume it.** `/return` and `/consume` are gated on
  `consumable-issue-reverse`, which is false for `FIELD_TECHNICIAN` and `BRANCH_MANAGER`; the web
  work-order completion installs a held asset but consumes no custody quantity, while the phone does
  (`mobile.service.ts:1017-1040`).
- **F5 — Consumption needs no evidence.** `/consume` requires employee, product and quantity; work
  order, customer and reason are optional, and serials are checked only when supplied.
- **F6 — A serial-tracked unit can leave stock without its serial.** `issueCustodySerialsInDb`
  returns `[]` for an empty serial list, so the quantity and the register can diverge in either
  direction; this is the mechanism behind H1.
- **F7 — The reconciliation exists but is not surfaced.** `custodyTieOut` compares the projection,
  the signed movement log and the branch shelf per `(employee, product, branch)`; no screen calls it.
  **Delivered 2026-12-06:** `EquipmentCustody.tsx` renders the tie-out, and the response now carries
  two detectors the arithmetic cannot see — a serial `IN_CUSTODY` with no holding, and a holding in a
  branch its holder has left.
