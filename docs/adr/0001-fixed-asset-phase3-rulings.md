# ADR 0001 — Fixed-asset Phase 3: branch transfers, GRN idempotency and the posting path

- **Status:** Accepted (owner ruling, 2026-11-29)
- **Scope:** Phase 3 (bulk GRN capitalisation, disposal lifecycle, branch transfer) and the Phase 2 monthly run
- **Decision owner:** finance/product; recorded by engineering
- **Related:** [session notes](../session-notes/2026.md), [fixedAssetLifecycle.api.test.ts](../../tests/fixedAssetLifecycle.api.test.ts), [architecture backlog](../architecture-backlog.md#fd-1--fixed-asset-postings-bypass-accounting_outbox-tracked-2026-11-29)

## Context

Phase 3 closed with three behaviours that each had a defensible alternative. The owner
reviewed them and ruled. They are recorded here so a later reader does not reopen an
intended design as a defect, and so the next phase can build on them without a second
debate.

## Decision 1 — An inter-branch transfer moves the branch dimension, not the ledger

**Ruling: approved as-is. There is no inter-branch GL reclassification journal.**

Fixed-asset control accounts are tracked at the company level; branch is a reporting
dimension, not a subledger. `POST /api/fixed-assets/:id/transfer` therefore updates
`fixed_assets.branch_id` only. It deliberately leaves untouched:

- `accumulated_depreciation` and `net_book_value` (a transfer is not a disposal);
- `fixed_asset_depreciation_postings` rows already written;
- the journals already posted, which keep the branch that earned them.

Later depreciation and any later disposal post under the new branch.

### Consequences

- Branch-level fixed-asset reports are dimension reports. Cost may appear under the
  acquiring branch while later depreciation appears under the receiving branch. That
  split is the intended presentation, not a missing entry.
- Company-level control accounts, the trial balance and every company-wide statement are
  unaffected, because no account balance moves.
- No gain or loss arises on transfer.
- An auditor who wants "cost + depreciation by current branch" must read the asset row for
  the dimension and the journals for the history; the two are not restated to agree.

### Guard

`tests/fixedAssetLifecycle.api.test.ts` (transfer case) pins the behaviour: 3,100
accumulated and one posting survive the move, and the next period posts in the new branch.

## Decision 2 — Bulk GRN idempotency is keyed on (receipt, line, serial | unit)

**Ruling: approved as-is.**

This system has no separate GRN header entity, so the goods receipt is the source
document. `POST /api/fixed-assets/capitalize-grn` derives

```
GRN:<grnId>:<lineNo>:<serial>      -- a serialised unit
GRN:<grnId>:<lineNo>:<unit>        -- a non-serialised unit of that line
```

stores it in `fixed_assets.capitalization_idempotency_key` (partial unique index) and takes
`GRN_CAPITALIZATION_LOCK_SQL` for the receipt, so two concurrent retries serialise instead
of racing to insert the same unit.

### Consequences

- A retried receipt returns the assets it already created and creates only the missing
  units; no line is capitalised twice.
- The key is stable because both halves come from the receipt the operator re-submits.
  A future GRN header can be added without invalidating existing keys: the header id would
  replace `grnId` only if the stored receipt ids were migrated with it.
- A non-serialised line is positional. Two units of the same line are distinguished by
  their ordinal in the receipt's line order, so a replay must be built from the same stored
  receipt; a hand-assembled payload with a different split is a different document.
- The key carries no monetary amount. A corrected cost is a corrected asset (void and
  re-capitalise), not a new key.

### Guard

`tests/fixedAssetLifecycle.api.test.ts` capitalises a two-line receipt into three assets,
replays it, and asserts the second call creates nothing while returning the same FAR tags.

## Decision 3 — Phase 2 keeps posting journals directly; unification is tracked debt

**Ruling: accepted for now. Do not refactor the Phase 2 posting path to
`accounting_outbox` in this programme.**

The monthly depreciation run, the disposal/reversal journals and bulk capitalisation post
through `server/src/services/cpePosting.service.ts` inside the caller's transaction. The
asset's `fixed_asset_depreciation_postings` row (unique on asset + period) is the
idempotency claim, and the period lock makes a second run a no-op.

`accounting_outbox` currently exists for one producer: expense claims
(`source_type CHECK (source_type IN ('EXPENSE_CLAIM'))`). Extending it to asset postings is
a pipeline change, not a Phase 3 fix, and doing it mid-programme would stop Phase 4.

### Consequence

The debt is logged as **FD-1** in [docs/architecture-backlog.md](../architecture-backlog.md#fd-1--fixed-asset-postings-bypass-accounting_outbox-tracked-2026-11-29),
with its risk, its trigger and its done-when. It is not to be paid down as part of Phase 4.

## Consequences for Phase 4

Phase 4 stages mobile install, swap and return events for store/finance review. That rule
is compatible with Decision 3: the phone writes queue rows, approval applies custody, and
only a capitalisation-type approval reaches the existing posting path. Nothing in this ADR
changes Phase 3 behaviour.

## Superseding this ADR

A later decision supersedes one section at a time: a branch subledger supersedes
Decision 1, a GRN header supersedes Decision 2, and FD-1's completion supersedes
Decision 3. Leave the other sections in force and record the new ADR number here.
