# Parked decisions

Reviewed 2026-10-26 against the code, when Round 3 was planned, and
re-reviewed 2026-10-27 at the Round 3, Round 4, Round 5, Round 6 and Round 7
closes: every trigger below is still unmet. Rounds 3–4's payload work removed
arrays rather than changing an owner, Round 5's index work removed client-side
scans, Rounds 6–7 removed dead server reads (a route, then a bootstrap slice),
and no new root cost was measured. Re-reviewed 2026-11-20 at the app-structure and
employee-stock close, which added the three custody rows below. These are
deliberate “not now”, not forgotten work. Do not reopen one without its trigger;
add the new evidence here first.

Re-reviewed 2026-12-06 against the code, when the custody audit was taken
([inventory-custody-audit-2026-12-06.md](../docs/inventory-custody-audit-2026-12-06.md)):
all three custody rows below had been overtaken by shipped code, so each is corrected
below, and the open findings the audit added are listed under
[Open custody work](#open-custody-work-not-parked). The "do not reopen without its
trigger" rule still applies to every entry that remains a decision.

Permanent detail: [architecture-backlog.md](../docs/architecture-backlog.md),
[SESSION_NOTES.md](../SESSION_NOTES.md), [serial-register-audit.md](../docs/serial-register-audit.md).
The custody findings: [inventory-custody-audit-2026-12-06.md](../docs/inventory-custody-audit-2026-12-06.md).

| ID | Decision | Status | Reopen trigger |
|---|---|---|---|
| **A5** | Data store for the operational arrays (Zustand/Jotai or `useBootstrapData`) | **Deferred** (D4, 2026-10-25) | A real-browser profile shows root commits over the 16 ms frame budget, or A4b's typed deps contract becomes the priority. **Not** because the root is large. |
| **A4b** | Route element factory (move element construction out of App) | **Leave alone; record A4 as complete at A4a** | Only if A5 reopens and provides the typed deps contract. There is no standalone value. |
| **B3** | Read-only item projection tables | **Parked** | An item-level report or join actually needs it. If a future aggregate misses its 10× target, a **single-table** `stock_operation_items` projection is the narrow fallback first. |
| **B4** | Full JSONB normalization | **Parked** | A product decision that item-level joins/writes are required. B1/B2/B3 have not demanded it. |
| **C4** | One hydration entry point (`hydrate()`/`refresh()`) | **Parked** | A second `bootstrap/local` caller appears, or a screen bypasses the slice gate. |
| **SN-1** | Split `SESSION_NOTES.md` by year under `docs/session-notes/` | **Done** (2026-10-27, Round 3 close) — see [docs/session-notes/](../docs/session-notes/README.md) | — executed; the root keeps only the current state and index |
| **CUST-TRANSFER** | Moving employee stock custody between people or branches | **Implemented, and narrower than this row assumed (corrected 2026-12-06).** `POST /api/employee-stock/transfer` (`stock-out`) moves units person-to-person inside one branch as a paired `TRANSFER_OUT`/`TRANSFER_IN`, and `client/src/features/inventory/EquipmentCustody.tsx` calls it. A cross-branch move is a named 409 — return to the source shelf, then issue from the destination — so "no endpoint or UI", as this row said on 2026-11-20, was already false; see [employee stock custody](2026-11-19-app-structure-and-employee-stock/README.md) | Reopen only if custody must cross a branch without a shelf return; that changes what `inventory_stock` means, not just the endpoint. The remaining gap is the **employee** branch transfer (audit H2), tracked under [open custody work](#open-custody-work-not-parked) |
| **CUST-LOSS** | Whether a write-off loss must pass the workflow-approval queue, and who may approve it | **Partly answered by shipped code (corrected 2026-12-06).** A holder reports through `POST /api/employee-stock/loss-report` (`stock-out`), which writes a `PENDING` `CUSTODY_LOSS` request and moves nothing; approving it executes the write-off and requires `custody-writeoff` + `stock-deploy` (`server/src/controllers/misc.controller.ts`). A manager can still post `POST /api/employee-stock/loss` directly, so "the approval gate is not [enforced]" no longer describes the code | One decision left: remove the direct `/loss` route so every write-off passes the queue, or keep it for corrections and say so. The approver is no longer undecided |
| **CUST-SERIAL** | Serial-level custody (a specific device following a person, not a quantity) | **Shipped 2026-11-26 — closed as a decision.** `serial_log.status = 'IN_CUSTODY'` with `holder_employee_id` (migration 0060), `server/src/services/serialCustody.service.ts`, `employee_stock_movement_serials`, and the job-completion install path; documented in [serial-register-audit.md §6f](../docs/serial-register-audit.md). This row was written before that slice landed and no longer describes the code | Closed. What remains is not a rebuild but the audit's **H1** — the HR offboarding gate reads only `employee_stock_holdings`, so clearance can complete while a serial is still in custody ([inventory-custody-audit-2026-12-06.md](../docs/inventory-custody-audit-2026-12-06.md)) |
| **STOCK-2** | A paged `inventory_stock` read (+ a stock overview endpoint for the shell badge and notifications) | **NO-GO today, GO-on-evidence** (2026-10-27, [STOCK-2](done/2026-10-27-round-5/STOCK-2.md)) | A real login's `stock` slice measures **≥ 1 MiB gzip** in the target deployment, or an ALL-scope catalogue well past ~5,000 products makes the client-side filter the bottleneck. Re-measure the row width first — the band is ≈ 143–164 B raw / 15–27 B gzip per row, and the demo DB cannot answer it. |

## Open custody work (not parked)

The 2026-12-06 custody audit
([inventory-custody-audit-2026-12-06.md](../docs/inventory-custody-audit-2026-12-06.md)) found
open work inside the surface the rows above describe. These are not "do not reopen"
decisions: each has a named next step, and leaving them out would let this file read as if
custody were finished.

| ID | Finding | Severity | Next step |
|---|---|---|---|
| **CUST-H1** | HR offboarding never reads `serial_log`, so clearance completes while a device is still in the leaver's custody | High | Make holdings and serials move together (fix F6), then extend the derived custody check to serials |
| **CUST-H2** | Approving an employee branch transfer moves `employees.branch_id` only; a holding left under the old branch cannot be returned through any endpoint, so the checklist blocks for good | High | Refuse the transfer while stock is held, migrate the custody, or allow a cross-branch clearance |
| **CUST-H3** | The offboarding custody read is employee-wide while the permission is branch-scoped | Medium | Scope the read to the checklist branch, or permission the cross-branch read deliberately |
| **CUST-H4** | The role that signs completion does not hold the permission that performs the return the gate demands | High | Add a `custody-clearance` operation (fix F4) instead of widening `consumable-issue-reverse` |
| **CUST-H5** | `PATCH /api/employees/:id` with a separation date deactivates the employee and the login without reading custody | High | Gate the separation write on the same check, or require an audited acknowledgement |
| **CUST-H6** | A pending `CUSTODY_LOSS` claim does not block completion | Low | Treat an open claim as a pending item, or cancel it in the completion transaction |

The inventory-side findings (F1–F7) are in that audit's appendix and are not repeated here.

## Why STOCK-2 is a conditional NO-GO

It is not a size judgement: at the modelled 2,000 products × 20 branches the
global stock read is 0.59–1.03 MiB gzip, which straddles the trigger, and if the
real volumes match that model the round would remove more per login than any
payload item so far (shipments, 300 kB gzip, was the largest). What is missing is
the one fact the repo cannot hold — the deployment's catalogue and branch count —
and [STOCK-1](done/2026-10-27-round-5/STOCK-1.md) already removed the
client-side cost (a 746× improvement in the product × branch derivation), so
there is no pressure to start on a hunch. The migration is also not a payload deletion like Rounds 2–4:
32 screens consume the array, and the shell badge and the notification center
need a company-wide count that only a new aggregate endpoint can serve.

## Why A5 stays deferred

D4 measured the root’s own work at ~2.1 ms for all 67 route elements, and the
production-browser check showed a stock update fetching only the four targeted
slices, zero long tasks and an unchanged frame cadence. A1’s element memo and
A2’s shell split already prevent unrelated screens from re-rendering. A store
would move 23 arrays between owners; it would **not** reduce what the bootstrap
downloads, which is the limit that grows with customers, branches and years.
That is what [Round 2](done/2026-10-26-round-2.md) addressed instead, and it closed
on 2026-10-26.

If a future volume design chooses a store as the vehicle for paged,
selectively-subscribed slices, A5 becomes that design’s implementation detail
and should be re-scoped then — not started as a standalone refactor.

## Why A4b is not “blocked work”

A4’s acceptance (“the route table is the only place a tab is declared”) holds
with A4a. A4b only relocates ~100 prop bindings from `App.tsx` into a factory,
with no behaviour change and no user-visible effect. Keeping it listed as
“blocked on A5” makes A4 read as unfinished when it is not. Mark A4 complete at
A4a in the backlog; keep A4b as an optional consequence of A5, not a pending
slice.

## Why B3/B4 stay parked

B2 removed every `items::text` scan; search is indexed and measured. B1 found no
report that needs item rows in SQL. The one place that still moves raw item
JSON — the financial summary's trading calculation — is better fixed by
aggregating in SQL ([SUM-1](done/2026-10-26-round-2.md)) than by adding seven
projection tables. A projection only earns its write path when a report needs item-level
filters or joins, or when the aggregate itself cannot meet its target.
