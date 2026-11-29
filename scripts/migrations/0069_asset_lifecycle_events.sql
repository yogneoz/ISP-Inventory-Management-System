-- 0069 — asset lifecycle events: the review queue and the custody history.
--
-- A field action is an intent, not a write. The phone stages one row here and
-- changes nothing else; a store/finance approver applies it. That boundary is
-- what keeps a technician's tap from moving a register or posting a journal.
--
-- `review_kind` separates custody work (LIFECYCLE: install, swap, return on a
-- unit already on the books) from work that would create an asset and post its
-- acquisition journal (CAPITALIZATION). The apply endpoint requires the finance
-- grant for the second kind, so a store approver can never post to the ledger.
--
-- `idempotency_key` is the offline-retry guarantee: a replayed completion
-- returns the row it already staged, exactly like the GRN key in Phase 3.
--
-- Idempotent: safe to re-run.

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
    -- A swap keeps the customer's original window: the replacement inherits the
    -- installation date and expiry the customer already had. SWAP_IN links the
    -- SWAP_OUT it replaces and carries both boundary dates.
    prior_event_id UUID REFERENCES asset_lifecycle_events(id) ON DELETE SET NULL,
    original_install_date_ad DATE,
    warranty_end_date_ad DATE,
    source VARCHAR(16) NOT NULL CHECK (source IN ('MOBILE','WEB','SYSTEM')),
    source_ref VARCHAR(120) NOT NULL,
    idempotency_key VARCHAR(200) NOT NULL,
    requested_by VARCHAR(150) NOT NULL,
    reviewed_by VARCHAR(150),
    reviewed_at TIMESTAMP WITH TIME ZONE,
    review_note VARCHAR(500),
    rejection_reason VARCHAR(500),
    applied_at TIMESTAMP WITH TIME ZONE,
    -- Reserved: Phase 4 posts no journal for a custody event. A capitalisation
    -- approval in a later phase records the journal it posted here.
    journal_id VARCHAR(50),
    last_error VARCHAR(500),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    CONSTRAINT asset_lifecycle_applied_state
      CHECK ((status = 'APPLIED') = (applied_at IS NOT NULL)),
    CONSTRAINT asset_lifecycle_rejected_reason
      CHECK (status <> 'REJECTED' OR rejection_reason IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_lifecycle_idempotency
    ON asset_lifecycle_events (idempotency_key);

-- The queue screen reads pending work for one branch, newest visit first.
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_queue
    ON asset_lifecycle_events (branch_id, occurred_on_ad DESC)
    WHERE status = 'PENDING_REVIEW';

CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_asset
    ON asset_lifecycle_events (asset_id, occurred_on_ad DESC);

CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_serial
    ON asset_lifecycle_events (lower(device_serial));

CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_status
    ON asset_lifecycle_events (status, occurred_on_ad DESC);
