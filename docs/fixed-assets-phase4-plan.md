# Phase 4 — field custody and staged mobile asset events

**Status: approved (2026-11-29) and implemented.** This is the schema and API plan that was
reviewed and signed off; the rulings are recorded in §11. It builds on Phase 3
([ADR 0001](adr/0001-fixed-asset-phase3-rulings.md)).

Two deliverables:

1. **ISP asset custody and lifecycle tracking** — one readable answer to "where is this unit,
   who holds it, since when, and how long is the vendor warranty good for".
2. **Staged mobile work-order events** — mobile install, swap and return write an
   `asset_lifecycle_events` row into a Pending Capitalization / Asset Review Queue, and a
   store/finance approval is the only thing that changes custody or capitalises a unit.

The hard rule, stated once: **a mobile action never posts to the GL and never capitalises an
asset.** It writes a queue row. Approval applies the change, and only a
`CAPITALIZATION`-kind approval reaches the existing capitalisation and posting services.

## 1. What the tree already provides (inspected)

| Area | Today |
|---|---|
| `serial_log` (schema.sql §17b, partitioned, migration 0060) | One row per unit: `device_serial`, `product_id`, `branch_id`, `customer_id`/`customer_name`, `holder_employee_id`, `status` (`IN_STOCK`, `IN_CUSTODY`, `CUSTOMER_ASSIGNED`, `POP_LOCATION_ASSIGNED`, `LOST`, …), `history_json`, `created_at`. No location id, no installation date, no warranty expiry. |
| `fixed_assets` | `assigned_type` (EMPLOYEE / CUSTOMER / LOCATION), `assigned_customer_id`, `assigned_location_id`, `assigned_employee_id`, `assigned_work_order_id`, `assignment_date_ad`/`_bs`, `status`, and the Phase 1–3 capitalisation/disposal columns. |
| `locations` | `type CHECK (POP_SERVER_ROOM, FIBER_NETWORK_NODE, CUSTOMER_SITE, WAREHOUSE, BRANCH_OFFICE, STORE, OFFICE, DEPOT)`; `active_assets_count` is a stored counter, not derived. There is no `TOWER`. |
| `warranty_coverages` | Per serial, `VENDOR` (supplier owes us) and `SELLER` (we owe the customer) rows with authoritative `start_date_ad`/`end_date_ad`, one current row per type + serial. Vendor expiry is stored here, not on the serial register. |
| `customer_device_records` | One row per installed CPE (`device_serial`, `installation_address`, `issued_date_ad`, `status`), written by the install service. |
| Custody ledgers | `employee_stock_movements` + `holdings` (quantity), `employee_stock_movement_serials` (which units a movement moved), `serial_log.holder_employee_id` (unit custody), `fixed_assets.assigned_employee_id` (asset custody). |
| Mobile completion | `POST /api/v1/workplace/jobs/:id/complete` → `completeWorkOrder` (`server/src/services/mobile.service.ts`) → `installHeldSerialsForWorkOrder` (`server/src/services/custodyInstall.service.ts`), in the completion transaction: `fixed_assets` IN_USE → ASSIGNED_TO_CUSTOMER, `serial_log` IN_CUSTODY → CUSTOMER_ASSIGNED, one `customer_device_records` row, one SELLER warranty period. It posts no journal. |
| Mobile swap/return | No action exists. `field_work_orders.kind` is `INSTALL`, `SERVICE`, `DISCONNECT`; `accounting_outbox` is `EXPENSE_CLAIM`-only. |
| Web dispatch | Assign Fixed Asset dispatches to EMPLOYEE / CUSTOMER / LOCATION under `assets-manage`, with `stock-deploy` required to move stock. |

## 2. Gaps this phase closes

1. **No single custody record.** Current location and custodian are spread over
   `fixed_assets`, `serial_log`, `customer_device_records` and `history_json`; a register row
   cannot say "POP X since 12 Feb, vendor warranty to 11 Feb next year" without three joins
   and a guess about installation date.
2. **No reviewable transition history.** `serial_log.history_json` is free text written by
   whichever path; there is no actor, source document or review state.
3. **The phone is an immediate writer.** Installation changes registers the moment the
   technician closes the visit, and swap and return do not exist at all, so store/finance
   has no queue and no veto.
4. **No TOWER location type**, although the requirement names POP, TOWER, BRANCH and CUSTOMER.

## 3. Schema plan

Three migrations, additive and idempotent, plus `scripts/schema.sql` in the same commit.

### 3.1 `0069_asset_lifecycle_events.sql`

The queue and the custody history in one append-only table. A row is an **intent** until it
is applied, which is what makes the strict rule auditable.

```sql
CREATE TABLE IF NOT EXISTS asset_lifecycle_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type VARCHAR(24) NOT NULL CHECK (event_type IN
    ('CAPITALIZE','INSTALL','SWAP_OUT','SWAP_IN','RETURN','TRANSFER','WRITE_OFF','REINSTALL')),
  review_kind VARCHAR(16) NOT NULL DEFAULT 'LIFECYCLE'
    CHECK (review_kind IN ('CAPITALIZATION','LIFECYCLE')),
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING_REVIEW'
    CHECK (status IN ('PENDING_REVIEW','APPLIED','REJECTED','CANCELLED')),
  asset_id VARCHAR(50) REFERENCES fixed_assets(id) ON DELETE SET NULL,
  device_serial VARCHAR(100),
  product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  work_order_id UUID REFERENCES field_work_orders(id) ON DELETE SET NULL,
  customer_id VARCHAR(50) REFERENCES customer_records(id) ON DELETE SET NULL,
  technician_id VARCHAR(50) REFERENCES employees(id) ON DELETE SET NULL,
  from_location_kind VARCHAR(16),
  from_location_id VARCHAR(50),
  to_location_kind VARCHAR(16) CHECK (to_location_kind IS NULL OR to_location_kind IN
    ('POP','TOWER','BRANCH','CUSTOMER','EMPLOYEE','VENDOR','STORE')),
  to_location_id VARCHAR(50),
  occurred_on_ad DATE NOT NULL,
  occurred_on_bs VARCHAR(20) NOT NULL,
  quantity INT NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_cost NUMERIC(14,2),
  source VARCHAR(16) NOT NULL CHECK (source IN ('MOBILE','WEB','SYSTEM')),
  source_ref VARCHAR(120) NOT NULL,
  idempotency_key VARCHAR(200) NOT NULL,
  requested_by VARCHAR(150) NOT NULL,
  reviewed_by VARCHAR(150),
  reviewed_at TIMESTAMPTZ,
  review_note VARCHAR(500),
  rejection_reason VARCHAR(500),
  applied_at TIMESTAMPTZ,
  journal_id VARCHAR(50),          -- reserved; NULL in Phase 4
  last_error VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT asset_lifecycle_applied_state CHECK (
    (status = 'APPLIED') = (applied_at IS NOT NULL),
    (status = 'REJECTED') <= (rejection_reason IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_lifecycle_idempotency
  ON asset_lifecycle_events (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_queue
  ON asset_lifecycle_events (branch_id, occurred_on_ad DESC)
  WHERE status = 'PENDING_REVIEW';
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_asset
  ON asset_lifecycle_events (asset_id, occurred_on_ad DESC);
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_serial
  ON asset_lifecycle_events (lower(device_serial));
```

Notes for the implementer:

- `status` has no `APPROVED`: Phase 4 applies on approval in one transaction. The value can
  be added later if store verification and finance posting are split into two steps.
- The `CHECK` on `REJECTED` is written as its own constraint in the migration; the sketch
  above shows the intent, not final SQL syntax.
- `journal_id` stays NULL in Phase 4. It exists so a later FD-1-style change can record the
  journal an approval posted without another migration.

### 3.2 `0070_serial_custody_location.sql`

Extend the serial register so the register, not a join, answers the custody question.

```sql
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS location_kind VARCHAR(16)
  CHECK (location_kind IS NULL OR location_kind IN ('POP','TOWER','BRANCH','CUSTOMER','EMPLOYEE','VENDOR','STORE'));
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS location_id VARCHAR(50);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS installed_date_ad DATE;
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS installed_date_bs VARCHAR(20);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS vendor_warranty_expiry_ad DATE;

CREATE INDEX IF NOT EXISTS idx_serial_log_location
  ON serial_log (location_kind, location_id)
  WHERE location_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_serial_log_vendor_warranty_expiry
  ON serial_log (vendor_warranty_expiry_ad)
  WHERE vendor_warranty_expiry_ad IS NOT NULL;
```

`vendor_warranty_expiry_ad` is a **snapshot** written at receipt/capitalisation from the
serial's current `VENDOR` coverage row; `warranty_coverages` stays the source of truth and a
guard test asserts the snapshot equals the current coverage end date. `installed_date_ad`
is the AD half; the BS half is derived on write by the same helper every ledger write uses,
never supplied by a request.

### 3.3 `0071_locations_tower_type.sql`

`locations.type` gains `TOWER` (drop and re-add the CHECK, the pattern migration 0060 used
for `serial_log.status`). `FIBER_NETWORK_NODE` stays for nodes that are not towers.

### 3.4 View for the custody screen

```sql
CREATE OR REPLACE VIEW v_serial_custody AS
SELECT s.device_serial, s.product_id, s.product_name, s.branch_id,
       s.status, s.location_kind, s.location_id,
       s.customer_id, s.customer_name, s.holder_employee_id,
       s.installed_date_ad, s.installed_date_bs,
       s.vendor_warranty_expiry_ad,
       seller.end_date_ad AS seller_warranty_expiry_ad
FROM serial_log s
LEFT JOIN warranty_coverages seller
  ON seller.serial_number = s.device_serial
 AND seller.coverage_type = 'SELLER' AND seller.is_current;
```

A view, not a table: it cannot drift, and the register is already the row of record.

## 4. Staged-event rule (the boundary Phase 4 must not cross)

**Mobile paths** (`POST /api/v1/workplace/jobs/:id/complete` and the offline queue's
`WORK_ORDER_COMPLETE`) may write only:

- the work order's own completion fields (status, notes, completion date, evidence links);
- `asset_lifecycle_events` rows with `status = 'PENDING_REVIEW'` and `source = 'MOBILE'`;
- the existing custody-consumption movement for cable and quantity-only stock (that is
  stock, not an asset, and it already has its own ledger).

They may not `UPDATE fixed_assets`, `serial_log` custody columns, `customer_device_records`
or `warranty_coverages`, and may not import or call a posting service. A source guard test
grep-asserts the mobile completion module and its imports.

**Approval** (`POST /api/assets/review-queue/:id/apply`) is the only writer. In one
transaction it locks the event, re-validates the transition, calls the existing single-writer
service (`custodyInstall.service.ts` for INSTALL, new appliers for SWAP_OUT / SWAP_IN /
RETURN), writes the serial custody columns, records `reviewed_by`/`applied_at`, and — only
for `review_kind = 'CAPITALIZATION'` — calls the Phase 1 capitalisation service, which posts
through the existing path. A rejection writes only `status`, `rejection_reason`,
`reviewed_by`, `reviewed_at`.

**Operational consequence to accept explicitly:** an installation no longer shows at the
customer the moment the technician closes the visit. The unit stays `IN_CUSTODY` until
store/finance applies the event, while the customer-device row and SELLER warranty are
written on approval with the install date captured on the event (so the warranty start stays
correct, not approval-late). The queue should be worked same-day; the phone shows the event
as `PENDING_REVIEW`.

## 5. API plan

New permission: `assets-review`, granted to the store and finance roles; `assets-manage`
keeps register maintenance but does not imply review. Queue reads and decisions are
branch-scoped from the session, never from the body.

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/api/assets/custody/:assetId` | `assets-view` | Current custody + event timeline for one asset (serial joined). |
| GET | `/api/assets/custody-by-serial/:serial` | `assets-view` | Same for a unit that is not (yet) a fixed asset. |
| GET | `/api/assets/review-queue?status=&kind=&branchId=&page=` | `assets-review` | Paged Pending Capitalization / Asset Review Queue. |
| GET | `/api/assets/review-queue/:id` | `assets-review` | One event with the unit's current state and the proposed transition. |
| POST | `/api/assets/review-queue/:id/apply` | `assets-review` | Apply; idempotent (`APPLIED` returns 200 with `alreadyApplied: true`). Optional `note`. |
| POST | `/api/assets/review-queue/:id/reject` | `assets-review` | `{ reason }`, minimum length, leaves every register untouched. |

Mobile payload additions (additive, so an older app keeps working):

```json
{
  "baseVersion": 4,
  "serialUsed": "ONU-0001",
  "swappedSerials": [{ "out": "ONU-0001", "in": "ONU-0009" }],
  "returnedSerials": ["ONU-0003"],
  "idempotencyKey": "…"
}
```

Response gains `stagedEvents: [{ id, type, serial, status: "PENDING_REVIEW" }]`. The
existing `installedAssets` array is kept for one app version and mirrors the staged INSTALL
events, with `warrantyStartDateAD` reporting the **intended** start (the install date), not
an applied one. `docs/contracts/mobile-v1.md` is updated in the same change.

Idempotency: `MOBILE_WO:<workOrderId>:<EVENT_TYPE>:<serial>` (and
`WEB:<sourceRef>:<EVENT_TYPE>:<serial>`), unique-indexed. An offline replay of the same
completion returns the existing rows, exactly like `capitalize-grn`.

## 6. Apply, concurrency and refusals

- `SELECT … FOR UPDATE` the event; only `PENDING_REVIEW` applies. A second apply returns
  `alreadyApplied`.
- Take `pg_advisory_xact_lock(hashtext('asset_serial:' || device_serial))` for the unit, so
  two events for one serial (an install and a return queued the same day) apply in order.
- Refuse with 409 and leave the event `PENDING_REVIEW` (recording `last_error`) when the
  unit is not in the state the event assumed — an INSTALL for a serial no longer
  `IN_CUSTODY`, a SWAP_OUT for a serial not at that customer, a RETURN for a unit already
  back. The queue is then corrected or rejected, never half-applied.
- Apply is one transaction: event + asset + serial + customer-device + warranty, or nothing.

## 7. Reporting

- Serial register columns: current location (POP / TOWER / BRANCH / CUSTOMER), custodian
  (technician or customer), installed on (AD/BS), vendor warranty expiry, seller warranty
  expiry. Served from `v_serial_custody`.
- Warranty expiry report filters `vendor_warranty_expiry_ad` without touching the coverage
  table; the coverage register stays the authoritative list.
- POP/TOWER occupancy: derive from `serial_log.location_kind` + `location_id`; do not trust
  `locations.active_assets_count` (it is a stored counter with no writer discipline).

## 8. Backfill

For existing installations, in a resumable script (not a migration):

1. One `APPLIED` `INSTALL` event per fixed asset with `status = 'ASSIGNED_TO_CUSTOMER'` and a
   non-null `assignment_date_ad`, `source = 'SYSTEM'`, idempotency `BACKFILL:<assetId>`.
2. `serial_log.location_kind`/`location_id`/`installed_date_ad` from that asset's
   `assigned_type` and `assignment_date_ad`; `vendor_warranty_expiry_ad` from the serial's
   current `VENDOR` coverage.
3. No invented events for EMPLOYEE dispatch (no install happened), and none for
   DISPOSED/VOIDED rows.

The backfill runs once before the mobile flip, so the queue starts empty rather than
replaying history.

## 9. Test plan (focused, database-backed)

- `assetsReviewQueue.api.test.ts`: mobile completion writes a PENDING_REVIEW event and
  **no** asset/serial/warranty change and **no** journal (assert `gl_journals` count);
  apply installs it (asset customer, serial CUSTOMER_ASSIGNED, CDR row, SELLER warranty from
  the install date); replay of the same completion creates no second event; reject leaves
  state untouched; apply twice returns `alreadyApplied`; foreign-branch queue reads are
  empty; `assets-review` required for decisions.
- `assetCustody.api.test.ts`: swap out + in on one visit produces two events applied in
  order; a stale return is refused with `last_error` and stays pending; custody-by-serial
  shows location, custodian, install date and both warranty expiries.
- `fixedAssetStagedPosting.guard.test.ts`: the mobile completion module and its transitive
  imports contain no posting-service import and no direct asset/coverage UPDATE.
- Sync with existing guards: `schema.drift`, `schemaSource.parity`, AD/BS pairing,
  `check:no-inline-sql`, `check:audit-await`, docs counts.

## 10. Delivery order

1. Migrations 0069–0071 + `schema.sql` + the guards (one commit).
2. Backfill script + `v_serial_custody`.
3. Queue reads, apply/reject, permissions and the web review screen.
4. Mobile INSTALL staging (the flip), then SWAP and RETURN actions with their contract
   update.
5. Phase 4 session note; only then consider FD-1.

## 11. Sign-off (2026-11-29) and how the implementation follows it

The four open questions were ruled on by product/accounting and the implementation
encodes each one:

1. **Approver split.** One `assets-review` grant opens the queue and applies
   LIFECYCLE events (store or finance). A CAPITALIZATION apply additionally needs
   `assets-capitalize-approve`, which only finance/admin roles hold, so a store
   approver cannot post a journal. The apply endpoint returns 403 for that case
   and the event stays pending.
2. **Web/POP sharing the queue.** A web completion by a caller holding
   `assets-review` applies the install directly (the office's one-step flow); a
   field/ops caller stages a `WEB` event into the same queue and audit trail.
   Mobile always stages.
3. **Returns keep seller coverage.** A RETURN (and a SWAP_OUT) moves the unit to
   branch stock and writes no coverage change: the SELLER period stays current
   because warranty follows the physical serial. Only damage/RMA or an explicit
   scrap retires it.
4. **Swap warranty continuity.** VENDOR coverage stays on each unit's own serial
   and is never copied. The replacement's SELLER period is written with the
   customer's original `original_install_date_ad` and `warranty_end_date_ad`,
   captured at staging from the swapped-out unit, so a defective unit neither
   resets nor shortens the customer's window.

Implementation notes that differ from this document's earlier draft:

- Migration **0072** adds `ON DELETE CASCADE` to the events' branch FK. 0069 had
  RESTRICT, which broke branch deletion once a fixture staged an event; the
  serial register already cascades with its branch.
- Migration **0073** adds `original_install_date_bs` and `warranty_end_date_bs`
  beside the event's preserved AD dates, because the finance dual-date guard
  requires every AD business date to carry its BS half in the same INSERT.
- A CAPITALIZATION event can be staged and its finance gate is enforced, but the
  apply path deliberately answers 409: Phase 4 has no mobile/GRN-less
  capitalisation source to post from. The queue and the permission split are
  ready for the phase that adds one.
- The queue is addressed at `/api/assets/review-queue`; the branch-scope
  registry gained a longest-prefix rule so an event id is not looked up as a
  fixed-asset id.
