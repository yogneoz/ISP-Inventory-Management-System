-- ============================================================================
-- Inventory & ERP System - Full PostgreSQL Database Schema
-- Version: 3.0 (Enterprise-Ready, Production Hardened)
-- Multi-branch Fiber ISP Operations
--
-- v3.0 changes (fully idempotent - safe to re-apply on an existing database):
--   * is_demo tracking column on every operational table. Dummy data seeded by
--     `npm run setup:pg` is marked is_demo = TRUE and the demo-clear action only
--     ever removes rows where is_demo = TRUE, so real data is never touched.
--   * created_by / updated_by audit columns and updated_at on operational tables
--   * fiscal_year_id foreign key on all transactional tables, tying every
--     document to the fiscal_years master table
--   * bs_day_records.fiscal_year_id FK alongside the fiscal_year code column
--   * Partial indexes for is_demo = TRUE rows and fiscal_year_id scoping
--   * v3.2: serial_log register (17b) - one row per unique device serial with
--     lifecycle history, enforced by uq_serial_log_device_serial. Demo rows are
--     seeded by `npm run setup:pg` (scripts/setup_db.js -> scripts/demo_dataset.js).
--
-- AD (Gregorian) dates remain the source of truth for every date column,
-- BS dates and fiscal years are derived server-side from bs_day_records.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- B2: trigram indexes back the item/header free-text search. pg_trgm is a
-- trusted extension, so the application's database role can install it
-- without superuser rights. See docs/architecture-backlog.md §B2.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ==========================================
-- 0. Schema Migration Ledger
-- ==========================================
-- Boot records the baseline here and applies only numbered files from
-- scripts/migrations/ afterwards. It is infrastructure metadata, not business
-- data, and exists in schema.sql so a fresh reference install and a booted
-- database have the same shape.
CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(100) PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    checksum VARCHAR(64) NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    source VARCHAR(20) NOT NULL CHECK (source IN ('BASELINE', 'ADOPTED', 'MIGRATION')),
    applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 1. Branches Table
-- ==========================================
CREATE TABLE IF NOT EXISTS branches (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(20) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    location VARCHAR(255) NOT NULL,
    phone VARCHAR(50),
    is_headquarters BOOLEAN DEFAULT FALSE,
    active BOOLEAN DEFAULT TRUE,
    allow_procurement BOOLEAN DEFAULT TRUE,
    allow_warehouse_transfer BOOLEAN DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    default_cost_center_id VARCHAR(50),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 2. Users Table
-- ==========================================
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(50) PRIMARY KEY,
    email VARCHAR(150) UNIQUE NOT NULL,
    password VARCHAR(255) NOT NULL,
    name VARCHAR(150) NOT NULL,
    role VARCHAR(50) NOT NULL CHECK (role IN ('SUPER_ADMIN', 'INVENTORY_MANAGER', 'BRANCH_MANAGER', 'FRONT_DESK', 'ACCOUNTANT', 'HEAD_OFFICE_ADMIN', 'HR_SELF_SERVICE', 'HR_MANAGER', 'HR_OFFICER', 'PROCUREMENT_OFFICER', 'FIELD_TECHNICIAN', 'AUDITOR')),
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    allowed_branch_ids TEXT[],
    status VARCHAR(30) DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended', 'locked')),
    can_switch_user BOOLEAN DEFAULT FALSE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
    session_epoch INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Existing tenants keep their users table; replace the role whitelist so the
-- two HR roles can be assigned without a manual migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'users_role_check'
      AND conrelid = 'users'::regclass
  ) THEN
    ALTER TABLE users DROP CONSTRAINT users_role_check;
  END IF;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN (
    'SUPER_ADMIN', 'INVENTORY_MANAGER', 'BRANCH_MANAGER', 'FRONT_DESK',
    'ACCOUNTANT', 'HEAD_OFFICE_ADMIN', 'HR_SELF_SERVICE', 'HR_MANAGER', 'HR_OFFICER',
    'PROCUREMENT_OFFICER', 'FIELD_TECHNICIAN', 'AUDITOR'
  ));
END $$;

-- ==========================================
-- 3. Fiscal Years Table (declared early: many
--    transactional tables hold an FK to it)
-- ==========================================
CREATE TABLE IF NOT EXISTS fiscal_years (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(20) UNIQUE NOT NULL,
    start_date_ad DATE NOT NULL,
    end_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20) NOT NULL,
    end_date_bs VARCHAR(20) NOT NULL,
    is_current BOOLEAN DEFAULT FALSE,
    is_closed BOOLEAN DEFAULT FALSE,
    -- Row count written with the closed-year statement snapshot; the resolver
    -- checks it before trusting the snapshot and falls back to the ledger when
    -- rows are missing.
    snapshot_row_count INTEGER,
    -- TRUE while this row's BS boundary labels were derived from a PROVISIONAL
    -- calendar year (one the published patro does not cover yet, seeded by hand
    -- from the operator's own source) rather than from patro-verified data. The
    -- year stays usable — every screen works, the BS labels are the ones the
    -- stored calendar implies — but the app says out loud that the label is not
    -- yet confirmed. The BS calendar integrity audit clears the flag once the
    -- published patro covers the day and agrees with the stored label.
    is_provisional BOOLEAN NOT NULL DEFAULT FALSE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE
);

-- Exactly one fiscal year may be flagged current (prevents the
-- ambiguous-default bug where two rows had is_current = TRUE).
DROP INDEX IF EXISTS uq_fiscal_years_single_current;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fiscal_years_single_current ON fiscal_years ((is_current)) WHERE is_current = TRUE;
CREATE INDEX IF NOT EXISTS idx_fiscal_years_start_date ON fiscal_years(start_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_fiscal_years_demo ON fiscal_years(id) WHERE is_demo = TRUE;

-- Existing databases pick the provisional flag up on the next boot.
ALTER TABLE fiscal_years ADD COLUMN IF NOT EXISTS is_provisional BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE fiscal_years ADD COLUMN IF NOT EXISTS snapshot_row_count INTEGER;

-- ==========================================
-- 3b. Bill Terms Table (credit days / early-payment discount)
-- ==========================================
-- A bill term is a reusable credit policy: due_days is counted from the
-- invoice date (0 = due on receipt). Parties and invoices point at it; the
-- invoice stores the resolved due date, so changing a term later never
-- rewrites posted history.
CREATE TABLE IF NOT EXISTS bill_terms (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    due_days INT NOT NULL DEFAULT 0 CHECK (due_days >= 0 AND due_days <= 3650),
    discount_days INT CHECK (discount_days IS NULL OR (discount_days >= 0 AND discount_days <= 3650)),
    discount_percent NUMERIC(5, 2) CHECK (discount_percent IS NULL OR (discount_percent >= 0 AND discount_percent <= 100)),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bill_terms_active ON bill_terms(active);

-- Seed the common terms once. ON CONFLICT keeps an operator's edited row.
INSERT INTO bill_terms (id, code, name, due_days, discount_days, discount_percent, active, is_demo)
VALUES
  ('bt-due-on-receipt', 'DUE_ON_RECEIPT', 'Due on Receipt', 0, NULL, NULL, TRUE, FALSE),
  ('bt-net-7', 'NET_7', 'Net 7 Days', 7, NULL, NULL, TRUE, FALSE),
  ('bt-net-15', 'NET_15', 'Net 15 Days', 15, NULL, NULL, TRUE, FALSE),
  ('bt-net-30', 'NET_30', 'Net 30 Days', 30, NULL, NULL, TRUE, FALSE),
  ('bt-net-45', 'NET_45', 'Net 45 Days', 45, NULL, NULL, TRUE, FALSE),
  ('bt-net-60', 'NET_60', 'Net 60 Days', 60, NULL, NULL, TRUE, FALSE)
ON CONFLICT (id) DO NOTHING;

-- ==========================================
-- 4. Suppliers Table
-- ==========================================
CREATE TABLE IF NOT EXISTS suppliers (
    id VARCHAR(50) PRIMARY KEY,
    supplier_code VARCHAR(50) UNIQUE,
    name VARCHAR(200) NOT NULL,
    contact_person VARCHAR(150),
    phone VARCHAR(50),
    email VARCHAR(150),
    address TEXT,
    pan_vat_number VARCHAR(50),
    bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL,
    rating NUMERIC(3, 1) DEFAULT 5.0,
    status VARCHAR(20) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'SUSPENDED')),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Existing databases pick the supplier default up on the next boot.
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_suppliers_bill_terms ON suppliers(bill_terms_id);

-- ==========================================
-- 5. Categories Table
-- ==========================================
CREATE TABLE IF NOT EXISTS categories (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(150) UNIQUE NOT NULL,
    code VARCHAR(30) UNIQUE NOT NULL,
    description TEXT,
    is_special_tracked BOOLEAN NOT NULL DEFAULT FALSE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 5b. Product Groups Table (customer-defined catalog buckets)
-- ==========================================
-- A product group is an operator-named bucket of catalog rows plus ONE fixed
-- behaviour. The behaviour -- not the name -- is what sales eligibility,
-- consumable issuing and depreciation key off, so a business can rename or add
-- groups ("Vehicles", "Network Equipment") without touching any business rule.
-- `is_system` protects the three built-ins from deletion; the supported way to
-- stop offering a group is retiring it (active = FALSE).
CREATE TABLE IF NOT EXISTS product_groups (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(50) UNIQUE NOT NULL,
    name VARCHAR(100) UNIQUE NOT NULL,
    behavior VARCHAR(30) NOT NULL CHECK (behavior IN ('STOCK_ITEM', 'CONSUMABLE', 'FIXED_ASSET')),
    sort_order INT NOT NULL DEFAULT 100,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_system BOOLEAN NOT NULL DEFAULT FALSE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- The three groups the application shipped with. Seeded HERE (not in dbBoot) so
-- a fresh install, an upgraded database and every test database agree. The
-- untargeted ON CONFLICT keeps the seed a no-op after an operator renames a
-- group: a renamed row still owns its code, so no built-in is resurrected.
INSERT INTO product_groups (id, code, name, behavior, sort_order, active, is_system)
VALUES
  ('pg-product-item', 'PRODUCT_ITEM', 'Product Item', 'STOCK_ITEM', 10, TRUE, TRUE),
  ('pg-consumable-item', 'CONSUMABLE_ITEM', 'Consumable Item', 'CONSUMABLE', 20, TRUE, TRUE),
  ('pg-fixed-asset', 'FIXED_ASSET', 'Fixed Asset', 'FIXED_ASSET', 30, TRUE, TRUE)
ON CONFLICT DO NOTHING;

-- ==========================================
-- 6. Products Table
-- ==========================================
CREATE TABLE IF NOT EXISTS products (
    id VARCHAR(50) PRIMARY KEY,
    sku VARCHAR(100) UNIQUE NOT NULL,
    barcode VARCHAR(100),
    name VARCHAR(255) NOT NULL,
    category VARCHAR(100) NOT NULL,
    -- The group NAME is stored (not its id) so every existing payload, CSV
    -- export and report keeps reading a human-readable value. The foreign key
    -- makes a rename cascade to every product and refuses deleting a group
    -- that is still in use.
    product_group VARCHAR(50) NOT NULL REFERENCES product_groups(name) ON UPDATE CASCADE ON DELETE RESTRICT,
    unit VARCHAR(30) DEFAULT 'Pcs',
    cost_price NUMERIC(12, 2) DEFAULT 0.00,
    selling_price NUMERIC(12, 2) DEFAULT 0.00,
    tax_rate NUMERIC(5, 2) DEFAULT 13.00,
    min_reorder_level INT DEFAULT 5,
    requires_serial_tracking BOOLEAN DEFAULT FALSE,
    tracking_type VARCHAR(50) DEFAULT 'QUANTITY_ONLY' CHECK (tracking_type IN ('QUANTITY_ONLY', 'SERIAL_MAC_PON', 'SERIAL_ONLY')),
    description TEXT,
    depreciation_method VARCHAR(50),
    depreciation_rate NUMERIC(5, 2),
    useful_life_years INT,
    -- The SKU form already collected a salvage percentage; the column is what
    -- makes that field a stored value instead of a value the save discarded.
    -- Nullable like the three columns above it: a product whose group is not
    -- FIXED_ASSET stores NULL so a reclassified stock item keeps no asset data.
    salvage_value_percent NUMERIC(5, 2) DEFAULT 10.00
        CONSTRAINT products_salvage_value_percent_check CHECK (salvage_value_percent BETWEEN 0 AND 100),
    -- WTY-1: term defaults only. A coverage row snapshots the term and its exact
    -- expiry; changing these never rewrites coverage already captured.
    vendor_warranty_months INT NOT NULL DEFAULT 12 CHECK (vendor_warranty_months BETWEEN 0 AND 120),
    seller_warranty_months INT NOT NULL DEFAULT 12 CHECK (seller_warranty_months BETWEEN 0 AND 120),
    status VARCHAR(20) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'DISCONTINUED')),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- Phase 1 tax applicability: TELECOM_SERVICE (10% TSC + 13% VAT on net + TSC),
    -- STANDARD_VAT (13% VAT only, routers and other goods) or EXEMPT.
    tax_category VARCHAR(20) NOT NULL DEFAULT 'STANDARD_VAT'
);

-- 0082: item codes are allocated from one sequence. A blank code on create is
-- never invented from a clock or a random number: the product group's prefix
-- plus this number is the only auto-assigned form.
CREATE SEQUENCE IF NOT EXISTS item_code_seq;

-- ==========================================
-- 7. Inventory Stock Table
-- ==========================================
CREATE TABLE IF NOT EXISTS inventory_stock (
    id VARCHAR(100) PRIMARY KEY,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    quantity_on_hand INT DEFAULT 0,
    -- Moving weighted-average unit cost used by the GL (COGS/inventory).
    -- Standard/product cost remains the operational price; this column is the
    -- financial valuation the ledger posts against.
    average_cost NUMERIC(14, 4) NOT NULL DEFAULT 0,
    damaged_qty INT DEFAULT 0,
    reserved_qty INT DEFAULT 0,
    incoming_qty INT DEFAULT 0,
    min_reorder_level INT DEFAULT 5,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    last_updated TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT unique_product_branch UNIQUE (product_id, branch_id)
);

-- H6 (audit 2026-11-28): stock can never be negative. The write paths all
-- carry `WHERE quantity_on_hand >= qty`, but nothing guarded the table against
-- a manual UPDATE, a restore or a future writer. Same two blocks as
-- scripts/migrations/0063_inventory_stock_nonnegative.sql, so a fresh install
-- and an upgraded one converge on one constraint (validated on the fresh path,
-- where the table is empty).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'inventory_stock_qoh_nonnegative'
       AND conrelid = 'inventory_stock'::regclass
  ) THEN
    ALTER TABLE inventory_stock
      ADD CONSTRAINT inventory_stock_qoh_nonnegative CHECK (quantity_on_hand >= 0) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE inventory_stock VALIDATE CONSTRAINT inventory_stock_qoh_nonnegative;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'inventory_stock_qoh_nonnegative stays NOT VALID: existing rows hold a negative quantity_on_hand.';
END $$;

-- ==========================================
-- 7b. Damage Records Table (tracks damage lifecycle: identified -> disposed/written-off)
-- ==========================================
CREATE TABLE IF NOT EXISTS damage_records (
    id VARCHAR(50) PRIMARY KEY,
    damage_reference VARCHAR(100) UNIQUE NOT NULL,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    quantity_damaged INT NOT NULL CHECK (quantity_damaged > 0),
    unit_cost NUMERIC(12, 2) NOT NULL DEFAULT 0,
    total_cost NUMERIC(15, 2) NOT NULL DEFAULT 0,
    damage_date_ad DATE NOT NULL,
    damage_date_bs VARCHAR(20) NOT NULL,
    damage_reason VARCHAR(100) NOT NULL CHECK (damage_reason IN ('PHYSICAL_DAMAGE', 'TRANSIT_DAMAGE', 'STORAGE_DAMAGE', 'EXPIRED', 'RETURN_DAMAGE', 'QUALITY_DEFECT', 'OTHER')),
    status VARCHAR(30) NOT NULL DEFAULT 'IDENTIFIED' CHECK (status IN ('IDENTIFIED', 'UNDER_REVIEW', 'DISPOSED', 'WRITTEN_OFF', 'RETURNED_TO_SUPPLIER', 'CANCELLED')),
    disposal_date_ad DATE,
    disposal_date_bs VARCHAR(20),
    disposal_method VARCHAR(50) CHECK (disposal_method IN ('SCRAP_DESTRUCTION', 'SALVAGE_E_WASTE', 'VENDOR_RMA', 'INSURANCE_CLAIM', 'WRITE_OFF', 'RETURN_TO_SUPPLIER', 'AUCTION')),
    salvage_value NUMERIC(15, 2) DEFAULT 0,
    gl_account_code VARCHAR(100),
    write_off_loss NUMERIC(15, 2) DEFAULT 0,
    approved_by VARCHAR(150),
    notes TEXT,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_damage_records_product ON damage_records(product_id);
CREATE INDEX IF NOT EXISTS idx_damage_records_branch ON damage_records(branch_id);
CREATE INDEX IF NOT EXISTS idx_damage_records_status ON damage_records(status);
CREATE INDEX IF NOT EXISTS idx_damage_records_fiscal_year ON damage_records(fiscal_year_id);
CREATE INDEX IF NOT EXISTS idx_damage_records_demo ON damage_records(id) WHERE is_demo = TRUE;

-- ==========================================
-- 8. Fixed Assets Table
-- ==========================================
CREATE TABLE IF NOT EXISTS fixed_assets (
    id VARCHAR(50) PRIMARY KEY,
    tag_number VARCHAR(100) UNIQUE NOT NULL,
    name VARCHAR(255) NOT NULL,
    category VARCHAR(50) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    acquisition_date_ad DATE NOT NULL,
    acquisition_date_bs VARCHAR(20) NOT NULL,
    purchase_invoice_date_ad DATE,
    purchase_invoice_date_bs VARCHAR(20),
    capitalization_date_ad DATE,
    capitalization_date_bs VARCHAR(20),
    placed_in_service_date_ad DATE,
    placed_in_service_date_bs VARCHAR(20),
    acquisition_cost NUMERIC(12, 2) NOT NULL,
    depreciation_method VARCHAR(50) DEFAULT 'STRAIGHT_LINE',
    depreciation_rate_percent NUMERIC(5, 2) DEFAULT 15.00,
    -- Copied from the product master at capitalisation (SKU depreciation form).
    -- NULL means "not configured": the rate remains the effective rule.
    useful_life_years INT CONSTRAINT fixed_assets_useful_life_years_check CHECK (useful_life_years BETWEEN 1 AND 100),
    salvage_value_percent NUMERIC(5, 2) CONSTRAINT fixed_assets_salvage_value_percent_check CHECK (salvage_value_percent BETWEEN 0 AND 100),
    capitalization_source_type VARCHAR(40),
    capitalization_source_id VARCHAR(120),
    capitalization_idempotency_key VARCHAR(120),
    voided_at TIMESTAMP WITH TIME ZONE,
    voided_by VARCHAR(150),
    void_reason TEXT,
    disposed_date_ad DATE,
    disposed_date_bs VARCHAR(20),
    accumulated_depreciation NUMERIC(12, 2) DEFAULT 0.00,
    net_book_value NUMERIC(12, 2) NOT NULL,
    status VARCHAR(30) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISPOSED', 'WRITTEN_OFF', 'MAINTENANCE', 'IN_USE', 'ASSIGNED_TO_CUSTOMER', 'ASSIGNED_TO_LOCATION', 'VOIDED')),
    supplier_name VARCHAR(200),
    invoice_no VARCHAR(100),
    purchase_invoice_id VARCHAR(50),
    product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
    assigned_type VARCHAR(10),
    assigned_customer_id VARCHAR(50),
    assigned_customer_name VARCHAR(200),
    assigned_location_id VARCHAR(50),
    assigned_location_name VARCHAR(200),
    assigned_employee_id VARCHAR(50),
    assigned_employee_name VARCHAR(200),
    -- The visit an asset was dispatched to a technician for. Nullable: an asset
    -- issued through an onboarding checklist belongs to a person, not a job.
    assigned_work_order_id VARCHAR(50),
    assignment_date_ad DATE,
    assignment_date_bs VARCHAR(20),
    assignment_notes TEXT,
    device_serial VARCHAR(100),
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS capitalization_date_bs VARCHAR(20);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS placed_in_service_date_bs VARCHAR(20);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS assigned_employee_id VARCHAR(50);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS assigned_employee_name VARCHAR(200);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS assigned_work_order_id VARCHAR(50);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS useful_life_years INT;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS salvage_value_percent NUMERIC(5, 2);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS capitalization_source_type VARCHAR(40);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS capitalization_source_id VARCHAR(120);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS capitalization_idempotency_key VARCHAR(120);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS voided_by VARCHAR(150);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS disposed_date_ad DATE;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS disposed_date_bs VARCHAR(20);
CREATE UNIQUE INDEX IF NOT EXISTS fixed_assets_capitalization_source_unique
  ON fixed_assets (capitalization_source_type, capitalization_source_id)
  WHERE capitalization_source_type IS NOT NULL
    AND capitalization_source_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS fixed_assets_capitalization_idempotency_key_unique
  ON fixed_assets (capitalization_idempotency_key)
  WHERE capitalization_idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fixed_assets_assigned_employee
  ON fixed_assets(assigned_employee_id);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_assigned_work_order
  ON fixed_assets(assigned_work_order_id)
  WHERE assigned_work_order_id IS NOT NULL;

-- ==========================================
-- Fixed asset depreciation postings (Phase 2 lock; Phase 1 void guard)
-- ==========================================
CREATE TABLE IF NOT EXISTS fixed_asset_depreciation_postings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_id VARCHAR(50) NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
    gl_period_key VARCHAR(20) NOT NULL,
    posted_amount NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    journal_id VARCHAR(50),
    journal_no VARCHAR(50),
    posted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (asset_id, gl_period_key)
);
CREATE INDEX IF NOT EXISTS idx_fixed_asset_depreciation_postings_asset
  ON fixed_asset_depreciation_postings(asset_id);
CREATE INDEX IF NOT EXISTS idx_fixed_asset_depreciation_postings_period
  ON fixed_asset_depreciation_postings(gl_period_key);

-- ==========================================
-- 9. Purchase Orders Table (with items JSONB)
-- ==========================================
CREATE TABLE IF NOT EXISTS purchase_orders (
    id VARCHAR(50) PRIMARY KEY,
    po_number VARCHAR(100) UNIQUE NOT NULL,
    supplier_id VARCHAR(50) REFERENCES suppliers(id) ON DELETE SET NULL,
    supplier_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    order_date_ad DATE NOT NULL,
    order_date_bs VARCHAR(20) NOT NULL,
    expected_delivery_date_ad DATE,
    expected_delivery_date_bs VARCHAR(20),
    status VARCHAR(30) DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'SENT', 'IN_PROGRESS', 'PURCHASED', 'RECEIVED', 'CANCELLED')),
    status_override VARCHAR(30),
    subtotal_amount NUMERIC(14, 2) DEFAULT 0.00,
    tax_amount NUMERIC(14, 2) DEFAULT 0.00,
    total_amount NUMERIC(14, 2) DEFAULT 0.00,
    notes TEXT,
    items JSONB DEFAULT '[]'::jsonb,
    -- B2: one lower-cased search projection so a single trigram index serves
    -- the whole `header OR items` predicate (docs/architecture-backlog.md §B2).
    search_text TEXT GENERATED ALWAYS AS (
        lower(
            COALESCE(po_number, '') || ' ' ||
            COALESCE(supplier_name, '') || ' ' ||
            COALESCE(items::text, '')
        )
    ) STORED,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 10. Purchase Invoices Table (with items JSONB)
-- ==========================================
CREATE TABLE IF NOT EXISTS purchase_invoices (
    id VARCHAR(50) PRIMARY KEY,
    invoice_number VARCHAR(100) UNIQUE NOT NULL,
    po_reference_id VARCHAR(50),
    vendor_bill_number VARCHAR(100),
    vendor_bill_date_ad DATE,
    vendor_bill_date_bs VARCHAR(20),
    supplier_id VARCHAR(50) REFERENCES suppliers(id) ON DELETE SET NULL,
    supplier_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    invoice_date_ad DATE NOT NULL,
    invoice_date_bs VARCHAR(20) NOT NULL,
    bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL,
    due_date_ad DATE,
    due_date_bs VARCHAR(20),
    taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    vat_amount NUMERIC(14, 2) DEFAULT 0.00,
    non_taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    grand_total NUMERIC(14, 2) DEFAULT 0.00,
    payment_status VARCHAR(30) DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PARTIAL', 'PAID')),
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'CANCELLED')),
    payment_method VARCHAR(30) DEFAULT 'CREDIT' CHECK (payment_method IN ('CASH', 'CREDIT', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'CARD', 'OTHER')),
    amount_paid NUMERIC(14, 2) DEFAULT 0.00,
    notes TEXT,
    items JSONB DEFAULT '[]'::jsonb,
    -- B2: invoice #, vendor bill #, supplier and line items in one trigram-
    -- indexed expression (docs/architecture-backlog.md §B2).
    search_text TEXT GENERATED ALWAYS AS (
        lower(
            COALESCE(invoice_number, '') || ' ' ||
            COALESCE(vendor_bill_number, '') || ' ' ||
            COALESCE(supplier_name, '') || ' ' ||
            COALESCE(items::text, '')
        )
    ) STORED,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS vendor_bill_date_ad DATE;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS vendor_bill_date_bs VARCHAR(20);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_bill_terms ON purchase_invoices(bill_terms_id);

-- ==========================================
-- 10b. Vendor Payments Sub-ledger Table
-- ==========================================
CREATE TABLE IF NOT EXISTS vendor_payments (
    id VARCHAR(50) PRIMARY KEY,
    payment_number VARCHAR(100) UNIQUE NOT NULL,
    supplier_id VARCHAR(50) REFERENCES suppliers(id) ON DELETE SET NULL,
    supplier_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    invoice_id VARCHAR(50) REFERENCES purchase_invoices(id) ON DELETE SET NULL,
    invoice_number VARCHAR(100),
    payment_date_ad DATE NOT NULL,
    payment_date_bs VARCHAR(20),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    payment_method VARCHAR(30) DEFAULT 'CASH' CHECK (payment_method IN ('CASH', 'CREDIT', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'CARD', 'OTHER')),
    bank_name VARCHAR(150),
    bank_branch VARCHAR(150),
    account_number VARCHAR(100),
    cheque_number VARCHAR(100),
    cheque_date_ad DATE,
    cheque_date_bs VARCHAR(20),
    transaction_reference VARCHAR(200),
    settlement_account_id VARCHAR(50),
    notes TEXT,
    status VARCHAR(30) DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'VOIDED')),
    reversal_reason TEXT,
    reversed_by VARCHAR(150),
    reversed_at_ad TIMESTAMP WITH TIME ZONE,
    original_payment_id VARCHAR(50) REFERENCES vendor_payments(id) ON DELETE SET NULL,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_vendor_payments_supplier ON vendor_payments(supplier_id);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_branch ON vendor_payments(branch_id);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_invoice ON vendor_payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_date ON vendor_payments(payment_date_ad);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_status ON vendor_payments(status);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_fiscal_year ON vendor_payments(fiscal_year_id);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_demo ON vendor_payments(id) WHERE is_demo = TRUE;

-- ==========================================
-- 11. Shipments Table (with all required columns)
-- ==========================================
CREATE TABLE IF NOT EXISTS shipments (
    id VARCHAR(50) PRIMARY KEY,
    tracking_code VARCHAR(100) UNIQUE NOT NULL,
    type VARCHAR(50) DEFAULT 'INTER_BRANCH',
    source_branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    source_branch_name VARCHAR(150),
    destination_branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    destination_branch_name VARCHAR(150),
    dispatch_date_ad DATE NOT NULL,
    dispatch_date_bs VARCHAR(20) NOT NULL,
    estimated_arrival_ad DATE,
    status VARCHAR(30) DEFAULT 'IN_TRANSIT' CHECK (status IN ('DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'RECEIVED', 'DISCREPANCY', 'CANCELLED')),
    notes TEXT,
    items JSONB DEFAULT '[]'::jsonb,
    -- B2: the serial-rename pre-select searches this projection. Shipments
    -- have no header search today, so only the line items contribute.
    search_text TEXT GENERATED ALWAYS AS (lower(COALESCE(items::text, ''))) STORED,
    received_by_notes TEXT,
    received_date_ad DATE,
    received_date_bs VARCHAR(20),
    has_discrepancy BOOLEAN DEFAULT FALSE,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 12. Stock Operations Table (with items JSONB)
-- ==========================================
/*
 * SCALE-3 — document identity registry.
 *
 * A partitioned table cannot enforce a globally unique business key: every
 * unique constraint has to contain the partition key, so `reference_number`
 * alone could only be unique within a month. `gl_journals_registry` solved this
 * for the ledger by keeping the document number in a small unpartitioned table;
 * this is the same registry generalised, so every converted document table
 * (stock_operations today, serial_log and sales_invoices next) keeps ONE
 * mechanism instead of a copy each. `enforce_document_identity()` below is the
 * whole protocol.
 */
CREATE TABLE IF NOT EXISTS document_identity_registry (
    document_type VARCHAR(40) NOT NULL,
    key_role VARCHAR(20) NOT NULL DEFAULT 'PRIMARY',
    id VARCHAR(60) NOT NULL,
    business_key VARCHAR(160) NOT NULL,
    document_date DATE NOT NULL,
    PRIMARY KEY (document_type, key_role, id),
    UNIQUE (document_type, key_role, business_key)
);

CREATE TABLE IF NOT EXISTS stock_operations (
    id VARCHAR(50) NOT NULL,
    reference_number VARCHAR(100) NOT NULL,
    type VARCHAR(50) NOT NULL CHECK (type IN ('PULLOUT', 'DAMAGE', 'DISPOSAL', 'STOCK_OUT', 'MANUAL_ADJUSTMENT', 'CONSUMABLE_ISSUE')),
    technician_name VARCHAR(150),
    work_order_ref VARCHAR(100),
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    branch_name VARCHAR(150),
    destination_warehouse_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    destination_warehouse_name VARCHAR(150),
    product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
    quantity_changed INT DEFAULT 0,
    cost_per_unit NUMERIC(12, 2) DEFAULT 0.00,
    total_value NUMERIC(12, 2) DEFAULT 0.00,
    reason TEXT NOT NULL,
    inspector_name VARCHAR(150),
    date_ad DATE NOT NULL,
    date_bs VARCHAR(20) NOT NULL,
    fiscal_year VARCHAR(20),
    status VARCHAR(30) DEFAULT 'LOGGED' CHECK (status IN ('LOGGED', 'DISPATCHED', 'RECEIVED', 'CANCELLED')),
    items JSONB DEFAULT '[]'::jsonb,
    -- B2: reference, technician, work order, reason and line items in one
    -- trigram-indexed expression (docs/architecture-backlog.md §B2).
    search_text TEXT GENERATED ALWAYS AS (
        lower(
            COALESCE(reference_number, '') || ' ' ||
            COALESCE(technician_name, '') || ' ' ||
            COALESCE(work_order_ref, '') || ' ' ||
            COALESCE(reason, '') || ' ' ||
            COALESCE(items::text, '')
        )
    ) STORED,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- Person-directed issue (CONSUMABLE_ISSUE): the employee the units are in
    -- custody of, and the group its custody movements share so a reversal
    -- returns exactly this document's units. Mirrors
    -- scripts/migrations/0059_stock_operation_custody.sql.
    employee_id VARCHAR(50),
    custody_group_id UUID,
    -- SCALE-3: partitioned by the operation date, so a month or a fiscal year
    -- prunes to the months it names. The partition key must be in the primary
    -- key; `reference_number` stays globally unique through
    -- `document_identity_registry`, because a unique constraint on a partitioned
    -- table cannot be enforced without the partition key.
    PRIMARY KEY (id, date_ad)
) PARTITION BY RANGE (date_ad);

-- Safety net: a backdated or out-of-window write must not fail. Rows that land
-- here defeat pruning and `npm run check:partitions` fails while they exist.
CREATE TABLE IF NOT EXISTS stock_operations_default PARTITION OF stock_operations DEFAULT;

-- ==========================================
-- 13. Fiscal-Year Opening Stock Balances
-- ==========================================
CREATE TABLE IF NOT EXISTS fiscal_year_opening_stock (
    id VARCHAR(100) PRIMARY KEY,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE CASCADE,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    quantity_on_hand INT NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
    damaged_qty INT NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0),
    unit_cost NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
    source_type VARCHAR(30) NOT NULL DEFAULT 'FISCAL_CLOSE',
    source_reference VARCHAR(100),
    posted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    posted_by VARCHAR(150),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    UNIQUE (fiscal_year_id, product_id, branch_id)
);

-- ==========================================
-- 13b. Fiscal-Year Vendor Opening Balances
--      (Vendor Ledger roll-forward: opening
--       account-payable per supplier × branch)
-- ==========================================
CREATE TABLE IF NOT EXISTS vendor_opening_balances (
    id VARCHAR(100) PRIMARY KEY,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE CASCADE,
    supplier_id VARCHAR(50) NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    opening_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
    source_type VARCHAR(30) NOT NULL DEFAULT 'FISCAL_CLOSE',
    source_reference VARCHAR(100),
    posted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    posted_by VARCHAR(150),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    UNIQUE (fiscal_year_id, supplier_id, branch_id)
);

CREATE INDEX IF NOT EXISTS idx_vendor_opening_fy ON vendor_opening_balances(fiscal_year_id);
CREATE INDEX IF NOT EXISTS idx_vendor_opening_supplier ON vendor_opening_balances(supplier_id);
CREATE INDEX IF NOT EXISTS idx_vendor_opening_branch ON vendor_opening_balances(branch_id);
CREATE INDEX IF NOT EXISTS idx_vendor_opening_demo ON vendor_opening_balances(id) WHERE is_demo = TRUE;

-- ==========================================
-- 14. Audit Trail Table
-- ==========================================
CREATE TABLE IF NOT EXISTS audit_logs (
    id VARCHAR(50) NOT NULL,
    user_email VARCHAR(150) NOT NULL,
    user_name VARCHAR(150) NOT NULL,
    action VARCHAR(100) NOT NULL,
    module VARCHAR(50) NOT NULL CHECK (module IN ('AUTH', 'MASTER_DATA', 'PRODUCTS', 'CATEGORIES', 'PROCUREMENT', 'LOGISTICS', 'STOCK_OPERATIONS', 'FIXED_ASSETS', 'CPE_MANAGEMENT', 'INVENTORY', 'INVENTORY_AUDIT', 'OPERATIONS', 'BRANCH_OPERATIONS', 'FISCAL_YEAR', 'APPROVAL_WORKFLOW', 'SYSTEM')),
    details TEXT,
    timestamp_ad TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    timestamp_bs VARCHAR(20),
    -- No foreign keys here on purpose: the trail must survive the deletion of the
    -- master row it mentions. `ON DELETE SET NULL` would rewrite history through
    -- a cascading UPDATE, which the append-only guard (rightly) refuses.
    branch_id VARCHAR(50),
    fiscal_year_id VARCHAR(50),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (id, timestamp_ad)
) PARTITION BY RANGE (timestamp_ad);

-- P2-14 privacy controls: sensitive-field access log. Append-only, no foreign keys so
-- the log survives deletion of the employee or branch it names.
CREATE TABLE IF NOT EXISTS hr_sensitive_access_logs (
  id VARCHAR(60) PRIMARY KEY,
  user_id VARCHAR(50),
  user_email VARCHAR(150) NOT NULL,
  user_name VARCHAR(150) NOT NULL,
  user_role VARCHAR(50),
  employee_id VARCHAR(50),
  employee_code VARCHAR(50),
  employee_name VARCHAR(200),
  branch_id VARCHAR(50),
  access_scope VARCHAR(10) NOT NULL DEFAULT 'HR'
    CHECK (access_scope IN ('HR', 'SELF')),
  fields_accessed TEXT[] NOT NULL,
  source VARCHAR(120) NOT NULL,
  accessed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_hr_sensitive_access_logs_branch
  ON hr_sensitive_access_logs(branch_id, accessed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_hr_sensitive_access_logs_employee
  ON hr_sensitive_access_logs(employee_id, accessed_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_sensitive_access_logs_time
  ON hr_sensitive_access_logs(accessed_at DESC, id DESC);

-- Scheduled HR jobs (migration 0103): append-only attempt log with one SUCCESS
-- per job/scope/period so retries are safe and failures stay visible.
CREATE TABLE IF NOT EXISTS hr_job_runs (
  id VARCHAR(60) PRIMARY KEY,
  job_key VARCHAR(60) NOT NULL,
  scope_key VARCHAR(60) NOT NULL,
  period_key VARCHAR(20) NOT NULL,
  status VARCHAR(10) NOT NULL CHECK (status IN ('SUCCESS', 'FAILED')),
  summary TEXT,
  error_message TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  triggered_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_job_runs_success
  ON hr_job_runs(job_key, scope_key, period_key)
  WHERE status = 'SUCCESS';
CREATE INDEX IF NOT EXISTS idx_hr_job_runs_recent
  ON hr_job_runs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_hr_job_runs_job
  ON hr_job_runs(job_key, created_at DESC);

-- ==========================================
-- 14a. Accounting deletion archive
-- ==========================================
-- A permitted gl-delete removes a posted journal and its lines/subledger rows.
-- This archive keeps the full JSON copy and the typed reason before the delete
-- runs; the audit row names the archive id. No foreign keys: the archived rows
-- must outlive the rows they describe.
CREATE TABLE IF NOT EXISTS accounting_deletion_archives (
    id VARCHAR(50) NOT NULL PRIMARY KEY,
    journal_id VARCHAR(50) NOT NULL,
    journal_no VARCHAR(50) NOT NULL,
    branch_id VARCHAR(50) NOT NULL,
    journal_date_ad DATE NOT NULL,
    journal_date_bs VARCHAR(30) NOT NULL,
    reason TEXT NOT NULL CHECK (char_length(btrim(reason)) >= 3),
    deleted_by_email VARCHAR(150) NOT NULL,
    deleted_by_name VARCHAR(150) NOT NULL,
    journal_snapshot JSONB NOT NULL,
    lines_snapshot JSONB NOT NULL,
    subledger_snapshot JSONB NOT NULL,
    deleted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_accounting_deletion_archives_journal
    ON accounting_deletion_archives(journal_id);
CREATE INDEX IF NOT EXISTS idx_accounting_deletion_archives_deleted_at
    ON accounting_deletion_archives(deleted_at DESC);

-- ==========================================
-- 15. Transaction Logs Table
-- ==========================================
CREATE TABLE IF NOT EXISTS transaction_logs (
    id VARCHAR(100) NOT NULL,
    transaction_number VARCHAR(100) NOT NULL,
    product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
    product_sku VARCHAR(100),
    product_name VARCHAR(255),
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    change_type VARCHAR(50) NOT NULL CHECK (change_type IN ('INBOUND_PO', 'PURCHASE_INVOICE', 'SALES_INVOICE', 'PURCHASE_RETURN', 'SALES_RETURN', 'STOCK_ADJUSTMENT', 'MANUAL_ADJUSTMENT', 'DAMAGE', 'DAMAGE_REVERSED', 'DISPOSAL', 'PHYSICAL_AUDIT_EXCESS', 'PHYSICAL_AUDIT_SHORTAGE', 'PULLOUT', 'CONSUMABLE_ISSUE', 'CUSTODY_ISSUE', 'CUSTODY_RETURN', 'STOCK_OUT', 'TRANSFER_OUT', 'TRANSFER_IN', 'SALE', 'RETURN', 'TRANSFER_CANCELLED', 'TRANSFER_RECEIPT_CANCELLED', 'SALES_INVOICE_CANCELLED', 'PURCHASE_INVOICE_CANCELLED', 'PURCHASE_RETURN_CANCELLED', 'SALES_RETURN_CANCELLED')),
    quantity_before INT NOT NULL,
    quantity_changed INT NOT NULL,
    quantity_after INT NOT NULL,
    unit_cost NUMERIC(12, 2) DEFAULT 0.00,
    reference_doc_id VARCHAR(100),
    timestamp_ad TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Wall-clock insert timestamp. timestamp_ad is the Nepal business date
    -- (stock operations stamp midnight UTC), so ordering history and latest-row
    -- reads use recorded_at instead.
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    timestamp_bs VARCHAR(20),
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    PRIMARY KEY (id, timestamp_ad)
) PARTITION BY RANGE (timestamp_ad);

-- ==========================================
-- 15b. Sales Areas and Agents (Step 5)
-- ==========================================
-- Areas are the geographic/sales territory dimension; agents are the people
-- responsible for a territory. Both are sales masters, not ledger accounts.
-- An area may be global (NULL branch_id) or owned by one branch. Customers
-- default to an area/agent, and a posted invoice snapshots both.
CREATE TABLE IF NOT EXISTS areas (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    parent_id VARCHAR(50) REFERENCES areas(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE RESTRICT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT areas_parent_self CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE INDEX IF NOT EXISTS idx_areas_parent ON areas(parent_id);
CREATE INDEX IF NOT EXISTS idx_areas_branch ON areas(branch_id);

CREATE TABLE IF NOT EXISTS sales_agents (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    phone VARCHAR(50),
    email VARCHAR(150),
    area_id VARCHAR(50) REFERENCES areas(id) ON DELETE SET NULL,
    commission_rate NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (commission_rate >= 0 AND commission_rate <= 100),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sales_agents_area ON sales_agents(area_id);

-- ==========================================
-- 16. Customer Records Table
-- ==========================================
CREATE TABLE IF NOT EXISTS customer_records (
    id VARCHAR(50) PRIMARY KEY,
    customer_id VARCHAR(50) UNIQUE NOT NULL,
    customer_name VARCHAR(200) NOT NULL,
    username VARCHAR(100),
    contact_number VARCHAR(50) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    address TEXT,
    email VARCHAR(150),
    status VARCHAR(30) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'SUSPENDED')),
    credit_limit NUMERIC(12, 2) DEFAULT 0.00,
    bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL,
    area_id VARCHAR(50) REFERENCES areas(id) ON DELETE SET NULL,
    agent_id VARCHAR(50) REFERENCES sales_agents(id) ON DELETE SET NULL,
    assigned_devices_count INT DEFAULT 0,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL;
ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS area_id VARCHAR(50) REFERENCES areas(id) ON DELETE SET NULL;
ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS agent_id VARCHAR(50) REFERENCES sales_agents(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_customer_records_bill_terms ON customer_records(bill_terms_id);
CREATE INDEX IF NOT EXISTS idx_customer_records_area ON customer_records(area_id);
CREATE INDEX IF NOT EXISTS idx_customer_records_agent ON customer_records(agent_id);

-- ==========================================
-- 10a-1. Sales Invoices Table (with items JSONB)
-- ==========================================
-- Lean sales module (prerequisite for Sales Returns): mirrors
-- purchase_invoices with customer fields instead of supplier fields.
-- Posting a sales invoice DECREMENTS branch stock (guard: quantity_on_hand).
CREATE TABLE IF NOT EXISTS sales_invoices (
    id VARCHAR(50) NOT NULL,
    invoice_number VARCHAR(100) NOT NULL,
    customer_id VARCHAR(50) REFERENCES customer_records(id) ON DELETE SET NULL,
    customer_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    invoice_date_ad DATE NOT NULL,
    invoice_date_bs VARCHAR(20) NOT NULL,
    bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL,
    due_date_ad DATE,
    due_date_bs VARCHAR(20),
    area_id VARCHAR(50) REFERENCES areas(id) ON DELETE SET NULL,
    area_name VARCHAR(150),
    agent_id VARCHAR(50) REFERENCES sales_agents(id) ON DELETE SET NULL,
    agent_name VARCHAR(150),
    taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    vat_amount NUMERIC(14, 2) DEFAULT 0.00,
    -- Phase 1: the 10% Telecommunication Service Charge, kept apart from VAT so
    -- a VAT return never reads it. 0 on every row written before this column.
    tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    non_taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    grand_total NUMERIC(14, 2) DEFAULT 0.00,
    payment_status VARCHAR(30) DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PARTIAL', 'PAID')),
    -- Document lifecycle (payment_status tracks the money, this tracks the
    -- document): POSTED -> CANCELLED by the void path, which restores stock,
    -- releases the claimed serials and appends a compensating
    -- SALES_INVOICE_CANCELLED ledger row.
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'CANCELLED')),
    payment_method VARCHAR(30) DEFAULT 'CREDIT' CHECK (payment_method IN ('CASH', 'CREDIT', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'CARD', 'OTHER')),
    amount_paid NUMERIC(14, 2) DEFAULT 0.00,
    notes TEXT,
    items JSONB DEFAULT '[]'::jsonb,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- SCALE-3: partitioned by the invoice date. The partition key joins the
    -- primary key (a partitioned unique constraint must contain it), and
    -- invoice_number stays globally unique through document_identity_registry
    -- (role PRIMARY), because the UNIQUE column it used to be cannot exist here.
    PRIMARY KEY (id, invoice_date_ad)
) PARTITION BY RANGE (invoice_date_ad);

-- Safety net: an invoice dated outside the provisioned window must not fail.
-- Rows here defeat pruning and `npm run check:partitions` fails while they exist.
CREATE TABLE IF NOT EXISTS sales_invoices_default PARTITION OF sales_invoices DEFAULT;

CREATE INDEX IF NOT EXISTS idx_sales_invoices_customer ON sales_invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_branch ON sales_invoices(branch_id);
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS bill_terms_id VARCHAR(50) REFERENCES bill_terms(id) ON DELETE SET NULL;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS area_id VARCHAR(50) REFERENCES areas(id) ON DELETE SET NULL;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS area_name VARCHAR(150);
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS agent_id VARCHAR(50) REFERENCES sales_agents(id) ON DELETE SET NULL;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS agent_name VARCHAR(150);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_bill_terms ON sales_invoices(bill_terms_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_area ON sales_invoices(area_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_agent ON sales_invoices(agent_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_date ON sales_invoices(invoice_date_ad);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_demo ON sales_invoices(id) WHERE is_demo = TRUE;

-- ==========================================
-- 10a-2. Purchase Returns Table (Debit Notes, items JSONB)
-- ==========================================
-- Returning goods to a vendor against a purchase invoice. Status lifecycle:
-- DRAFT (editable) -> POSTED (stock deducted + payable reduced) -> CANCELLED.
-- original_invoice_id is SET NULL on invoice delete; supplier snapshot
-- columns preserve history.
CREATE TABLE IF NOT EXISTS purchase_returns (
    id VARCHAR(50) PRIMARY KEY,
    return_number VARCHAR(100) UNIQUE NOT NULL,
    original_invoice_id VARCHAR(50) REFERENCES purchase_invoices(id) ON DELETE SET NULL,
    original_invoice_number VARCHAR(100),
    supplier_id VARCHAR(50) REFERENCES suppliers(id) ON DELETE SET NULL,
    supplier_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    return_date_ad DATE NOT NULL,
    return_date_bs VARCHAR(20) NOT NULL,
    reason VARCHAR(30) NOT NULL DEFAULT 'DEFECTIVE' CHECK (reason IN ('DEFECTIVE', 'WRONG_ITEM', 'SHORT_SUPPLY', 'OTHER')),
    notes TEXT,
    taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    vat_amount NUMERIC(14, 2) DEFAULT 0.00,
    non_taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    grand_total NUMERIC(14, 2) DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'POSTED', 'CANCELLED')),
    items JSONB DEFAULT '[]'::jsonb,
    -- B2: return #, original invoice, supplier and line items in one trigram-
    -- indexed expression (docs/architecture-backlog.md §B2).
    search_text TEXT GENERATED ALWAYS AS (
        lower(
            COALESCE(return_number, '') || ' ' ||
            COALESCE(original_invoice_number, '') || ' ' ||
            COALESCE(supplier_name, '') || ' ' ||
            COALESCE(items::text, '')
        )
    ) STORED,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_purchase_returns_supplier ON purchase_returns(supplier_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_invoice ON purchase_returns(original_invoice_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_branch ON purchase_returns(branch_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_date ON purchase_returns(return_date_ad);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_demo ON purchase_returns(id) WHERE is_demo = TRUE;

-- ==========================================
-- 10a-3. Sales Returns Table (Credit Notes, items JSONB)
-- ==========================================
-- Customer returning goods against a sales invoice. Same lifecycle as
-- purchase_returns: DRAFT -> POSTED (stock restored + receivable reduced).
CREATE TABLE IF NOT EXISTS sales_returns (
    id VARCHAR(50) PRIMARY KEY,
    return_number VARCHAR(100) UNIQUE NOT NULL,
    original_invoice_id VARCHAR(50),
    original_invoice_number VARCHAR(100),
    customer_id VARCHAR(50) REFERENCES customer_records(id) ON DELETE SET NULL,
    customer_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    return_date_ad DATE NOT NULL,
    return_date_bs VARCHAR(20) NOT NULL,
    reason VARCHAR(30) NOT NULL DEFAULT 'DEFECTIVE' CHECK (reason IN ('DEFECTIVE', 'WRONG_ITEM', 'OTHER')),
    restockable BOOLEAN NOT NULL DEFAULT TRUE,
    notes TEXT,
    taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    vat_amount NUMERIC(14, 2) DEFAULT 0.00,
    non_taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
    grand_total NUMERIC(14, 2) DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'POSTED', 'CANCELLED')),
    items JSONB DEFAULT '[]'::jsonb,
    -- B2: return #, original invoice, customer and line items in one trigram-
    -- indexed expression (docs/architecture-backlog.md §B2).
    search_text TEXT GENERATED ALWAYS AS (
        lower(
            COALESCE(return_number, '') || ' ' ||
            COALESCE(original_invoice_number, '') || ' ' ||
            COALESCE(customer_name, '') || ' ' ||
            COALESCE(items::text, '')
        )
    ) STORED,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- SCALE-3: the invoice is partitioned, so a foreign key can no longer target
    -- sales_invoices(id) alone. The identity registry is the referential anchor
    -- (one PRIMARY row per invoice, exactly like gl_journals_registry is for the
    -- ledger), and these two columns name the document type/role it holds. They
    -- default, so every existing insert keeps working untouched. Declared last so
    -- an upgraded table (ADD COLUMN) and a fresh one have the same column order.
    original_invoice_document_type VARCHAR(40) NOT NULL DEFAULT 'SALES_INVOICE',
    original_invoice_key_role VARCHAR(20) NOT NULL DEFAULT 'PRIMARY',
    CONSTRAINT sales_returns_original_invoice_fk FOREIGN KEY (original_invoice_document_type, original_invoice_key_role, original_invoice_id) REFERENCES document_identity_registry (document_type, key_role, id) ON DELETE SET NULL (original_invoice_id),
    -- 0086: TSC reversed by a credit note. Declared last so a fresh table and an
    -- upgraded one (ADD COLUMN) have the same column order.
    tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sales_returns_customer ON sales_returns(customer_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_invoice ON sales_returns(original_invoice_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_branch ON sales_returns(branch_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_date ON sales_returns(return_date_ad);
CREATE INDEX IF NOT EXISTS idx_sales_returns_demo ON sales_returns(id) WHERE is_demo = TRUE;

-- ==========================================
-- 16b. Customer Payments Sub-ledger Table
-- ==========================================
-- Mirrors vendor_payments for the sales side: dated customer receipts
-- against sales invoices (CR-… cash receipt / BR-… bank receipt numbering).
-- The Customer Ledger's PAYMENT lines come from these rows, not from
-- sales_invoices.amount_paid.
CREATE TABLE IF NOT EXISTS customer_payments (
    id VARCHAR(50) PRIMARY KEY,
    payment_number VARCHAR(100) UNIQUE NOT NULL,
    customer_id VARCHAR(50) REFERENCES customer_records(id) ON DELETE SET NULL,
    customer_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    invoice_id VARCHAR(50),
    invoice_number VARCHAR(100),
    payment_date_ad DATE NOT NULL,
    payment_date_bs VARCHAR(20),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    payment_method VARCHAR(30) DEFAULT 'CASH' CHECK (payment_method IN ('CASH', 'CREDIT', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'CARD', 'OTHER')),
    bank_name VARCHAR(150),
    bank_branch VARCHAR(150),
    account_number VARCHAR(100),
    cheque_number VARCHAR(100),
    cheque_date_ad DATE,
    cheque_date_bs VARCHAR(20),
    transaction_reference VARCHAR(200),
    settlement_account_id VARCHAR(50),
    -- ACC-3 wallet receipts: the provider names the clearing ledger, the
    -- provider transaction id is the external idempotency key, and gross is
    -- what the customer paid. Fee is recognised only when the provider settles;
    -- net = gross - fee is the expected bank credit.
    provider_code VARCHAR(30) CHECK (provider_code IS NULL OR provider_code IN ('ESEWA', 'KHALTI', 'NEPAL_PAY')),
    provider_transaction_id VARCHAR(200),
    gross_amount NUMERIC(14, 2),
    fee_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
    net_amount NUMERIC(14, 2),
    notes TEXT,
    status VARCHAR(30) DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'VOIDED', 'REFUNDED', 'CHARGEBACK')),
    reversal_reason TEXT,
    reversed_by VARCHAR(150),
    reversed_at_ad TIMESTAMP WITH TIME ZONE,
    original_payment_id VARCHAR(50) REFERENCES customer_payments(id) ON DELETE SET NULL,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- SCALE-3: same registry anchor as sales_returns (see the note there).
    invoice_document_type VARCHAR(40) NOT NULL DEFAULT 'SALES_INVOICE',
    invoice_key_role VARCHAR(20) NOT NULL DEFAULT 'PRIMARY',
    CONSTRAINT customer_payments_invoice_fk FOREIGN KEY (invoice_document_type, invoice_key_role, invoice_id) REFERENCES document_identity_registry (document_type, key_role, id) ON DELETE SET NULL (invoice_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_payments_customer ON customer_payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_payments_branch ON customer_payments(branch_id);
CREATE INDEX IF NOT EXISTS idx_customer_payments_invoice ON customer_payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_customer_payments_date ON customer_payments(payment_date_ad);
CREATE INDEX IF NOT EXISTS idx_customer_payments_status ON customer_payments(status);
CREATE INDEX IF NOT EXISTS idx_customer_payments_fiscal_year ON customer_payments(fiscal_year_id);
CREATE INDEX IF NOT EXISTS idx_customer_payments_demo ON customer_payments(id) WHERE is_demo = TRUE;

-- REC-2: a receipt header can settle several invoices. The header keeps the
-- cash document; this table is the allocation authority. Reversal marks the
-- allocation reversed instead of deleting it.
CREATE TABLE IF NOT EXISTS customer_payment_allocations (
    id VARCHAR(60) PRIMARY KEY,
    payment_id VARCHAR(50) NOT NULL REFERENCES customer_payments(id) ON DELETE CASCADE,
    invoice_id VARCHAR(50) NOT NULL,
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    status VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
    reversed_at TIMESTAMP WITH TIME ZONE,
    reversed_by VARCHAR(150),
    reversal_reason TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- SCALE-3: the registry is the referential anchor; RESTRICT keeps the
    -- "an allocated invoice cannot be deleted" rule intact.
    invoice_document_type VARCHAR(40) NOT NULL DEFAULT 'SALES_INVOICE',
    invoice_key_role VARCHAR(20) NOT NULL DEFAULT 'PRIMARY',
    UNIQUE (payment_id, invoice_id),
    CONSTRAINT customer_payment_allocations_invoice_fk FOREIGN KEY (invoice_document_type, invoice_key_role, invoice_id) REFERENCES document_identity_registry (document_type, key_role, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_customer_payment_allocations_payment
    ON customer_payment_allocations(payment_id);
CREATE INDEX IF NOT EXISTS idx_customer_payment_allocations_invoice
    ON customer_payment_allocations(invoice_id);
CREATE INDEX IF NOT EXISTS idx_customer_payment_allocations_status
    ON customer_payment_allocations(status);

-- Existing installs need the ACC-3 provider columns and the two refund states.
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS provider_code VARCHAR(30);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS provider_transaction_id VARCHAR(200);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS gross_amount NUMERIC(14, 2);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS net_amount NUMERIC(14, 2);
ALTER TABLE customer_payments DROP CONSTRAINT IF EXISTS customer_payments_status_check;
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_status_check
    CHECK (status IN ('POSTED', 'REVERSED', 'VOIDED', 'REFUNDED', 'CHARGEBACK'));
ALTER TABLE customer_payments DROP CONSTRAINT IF EXISTS customer_payments_provider_code_check;
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_provider_code_check
    CHECK (provider_code IS NULL OR provider_code IN ('ESEWA', 'KHALTI', 'NEPAL_PAY'));
ALTER TABLE customer_payments DROP CONSTRAINT IF EXISTS customer_payments_provider_amounts_check;
ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_provider_amounts_check CHECK (
    (gross_amount IS NULL AND net_amount IS NULL)
    OR (
        gross_amount > 0
        AND net_amount > 0
        AND fee_amount >= 0
        AND fee_amount <= gross_amount
        AND net_amount = gross_amount - fee_amount
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_payments_provider_transaction
    ON customer_payments(provider_code, provider_transaction_id)
    WHERE provider_transaction_id IS NOT NULL;

-- ==========================================
-- 17. Customer Device Records Table
-- ==========================================
CREATE TABLE IF NOT EXISTS customer_device_records (
    id VARCHAR(50) PRIMARY KEY,
    customer_id VARCHAR(50),
    customer_name VARCHAR(200) NOT NULL,
    customer_code VARCHAR(50) NOT NULL,
    contact_phone VARCHAR(50),
    installation_address TEXT,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    product_name VARCHAR(255) NOT NULL,
    device_serial VARCHAR(100) NOT NULL,
    pon_serial VARCHAR(100) NOT NULL,
    mac_address VARCHAR(100),
    status VARCHAR(30) DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DISCONNECTED', 'RETURNED', 'REFUND', 'EXCHANGED', 'RENTAL', 'ROUTER_COLLECTED','IN_STOCK')),
    issued_date_ad DATE,
    issued_date_bs VARCHAR(20),
    purchase_bill_ref VARCHAR(100),
    notes TEXT,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 17a. Warranty Coverages (WTY-1)
-- ==========================================
-- One row per coverage period. VENDOR rows are what a supplier owes us;
-- SELLER rows are what we give a customer. `end_date_ad` is authoritative and
-- `term_months` keeps the term snapshot that produced it (NULL when an exact
-- date was entered freehand). The partial unique index allows one CURRENT row
-- per type + serial; a reissue/receipt supersedes the old row instead of
-- overwriting history.
CREATE TABLE IF NOT EXISTS warranty_coverages (
    id VARCHAR(60) PRIMARY KEY,
    coverage_type VARCHAR(10) NOT NULL CHECK (coverage_type IN ('VENDOR', 'SELLER')),
    item_category VARCHAR(20) NOT NULL CHECK (item_category IN ('CPE', 'FIXED_ASSET', 'SOLD_PRODUCT')),
    product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
    product_name VARCHAR(255) NOT NULL,
    serial_number VARCHAR(100) NOT NULL,
    asset_id VARCHAR(50) REFERENCES fixed_assets(id) ON DELETE CASCADE,
    device_record_id VARCHAR(50) REFERENCES customer_device_records(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    party_id VARCHAR(50),
    party_name VARCHAR(200),
    source_type VARCHAR(30) NOT NULL,
    source_id VARCHAR(60),
    source_number VARCHAR(120),
    start_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20),
    end_date_ad DATE NOT NULL,
    end_date_bs VARCHAR(20),
    term_months INT CHECK (term_months IS NULL OR term_months BETWEEN 0 AND 120),
    start_basis VARCHAR(30) NOT NULL DEFAULT 'MANUAL'
      CHECK (start_basis IN ('INVOICE_DATE', 'ACQUISITION_DATE', 'ISSUE_DATE', 'SALE_DATE', 'LEGACY_12_MONTH', 'MANUAL')),
    notes TEXT,
    is_current BOOLEAN NOT NULL DEFAULT TRUE,
    superseded_at TIMESTAMP WITH TIME ZONE,
    -- Why a row left the active register, and the document that did it.
    -- Returned units keep their row (audit trail + the serial's coverage
    -- history); the registers show them as RETURNED instead of deleting them.
    retired_reason VARCHAR(40),
    retired_ref VARCHAR(120),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (end_date_ad >= start_date_ad)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_warranty_current_unit
  ON warranty_coverages (coverage_type, serial_number) WHERE is_current = TRUE;
CREATE INDEX IF NOT EXISTS idx_warranty_type_end
  ON warranty_coverages (coverage_type, is_current, end_date_ad);
CREATE INDEX IF NOT EXISTS idx_warranty_branch_type_end
  ON warranty_coverages (branch_id, coverage_type, is_current, end_date_ad);
CREATE INDEX IF NOT EXISTS idx_warranty_source
  ON warranty_coverages (source_type, source_id);

-- Existing databases: the retirement columns arrived with the returns rework
-- (2026-10-30). A bare table declaration does not add columns to an existing
-- database.
ALTER TABLE warranty_coverages ADD COLUMN IF NOT EXISTS retired_reason VARCHAR(40);
ALTER TABLE warranty_coverages ADD COLUMN IF NOT EXISTS retired_ref VARCHAR(120);

-- ==========================================
-- 17a-1. Warranty Claims / RMA Lifecycle
-- ==========================================
-- A claim is opened against one current coverage period and owns its status
-- history. The partial unique index is the business rule: one unit cannot be
-- in two open claims for the same side of the warranty. REPLACED/REPAIRED/
-- CREDITED remain open until CLOSED, so a second claim cannot be opened while
-- the replacement or vendor credit is still in flight.
CREATE TABLE IF NOT EXISTS warranty_claims (
    id VARCHAR(60) PRIMARY KEY,
    claim_no VARCHAR(50) UNIQUE NOT NULL,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    coverage_id VARCHAR(60) REFERENCES warranty_coverages(id) ON DELETE SET NULL,
    coverage_type VARCHAR(10) NOT NULL CHECK (coverage_type IN ('VENDOR', 'SELLER')),
    customer_id VARCHAR(50),
    customer_name VARCHAR(200),
    serial_number VARCHAR(100) NOT NULL,
    product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
    product_name VARCHAR(255) NOT NULL,
    reported_date_ad DATE NOT NULL,
    reported_date_bs VARCHAR(20),
    symptom TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'REPORTED' CHECK (status IN (
        'REPORTED', 'APPROVED', 'REJECTED', 'SENT_TO_VENDOR',
        'REPLACED', 'REPAIRED', 'CREDITED', 'CLOSED'
    )),
    resolution VARCHAR(20) CHECK (resolution IS NULL OR resolution IN ('REPLACED', 'REPAIRED', 'CREDITED')),
    vendor_id VARCHAR(50),
    vendor_name VARCHAR(200),
    vendor_claim_ref VARCHAR(120),
    expected_credit NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (expected_credit >= 0),
    received_credit NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (received_credit >= 0),
    credit_note_no VARCHAR(120),
    journal_id VARCHAR(60),
    replacement_serial VARCHAR(100),
    rma_reference VARCHAR(120),
    sent_to_vendor_date_ad DATE,
    sent_to_vendor_date_bs VARCHAR(20),
    resolved_date_ad DATE,
    resolved_date_bs VARCHAR(20),
    closed_date_ad DATE,
    closed_date_bs VARCHAR(20),
    notes TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_warranty_claim_open_unit
  ON warranty_claims (coverage_type, serial_number)
  WHERE status NOT IN ('CLOSED', 'REJECTED');
CREATE INDEX IF NOT EXISTS idx_warranty_claim_branch_status
  ON warranty_claims (branch_id, status, reported_date_ad);
CREATE INDEX IF NOT EXISTS idx_warranty_claim_serial
  ON warranty_claims ((lower(trim(serial_number))));
CREATE INDEX IF NOT EXISTS idx_warranty_claim_recovery_rma
  ON warranty_claims (branch_id, sent_to_vendor_date_ad)
  WHERE status = 'SENT_TO_VENDOR';
CREATE INDEX IF NOT EXISTS idx_warranty_claim_recovery_credit
  ON warranty_claims (branch_id, coverage_type, expected_credit, received_credit);

CREATE TABLE IF NOT EXISTS warranty_claim_events (
    id VARCHAR(60) PRIMARY KEY,
    claim_id VARCHAR(60) NOT NULL REFERENCES warranty_claims(id) ON DELETE CASCADE,
    from_status VARCHAR(20),
    status VARCHAR(20) NOT NULL CHECK (status IN (
        'REPORTED', 'APPROVED', 'REJECTED', 'SENT_TO_VENDOR',
        'REPLACED', 'REPAIRED', 'CREDITED', 'CLOSED'
    )),
    note TEXT,
    actor VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_warranty_claim_event_claim
  ON warranty_claim_events (claim_id, created_at);

-- ==========================================
-- 17b. Serial Log (one row per unique serial — consolidated register)
-- ==========================================
CREATE TABLE IF NOT EXISTS serial_log (
    id VARCHAR(50) NOT NULL,
    device_serial VARCHAR(100) NOT NULL,
    pon_serial VARCHAR(100),
    mac_address VARCHAR(100),
    product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
    product_name VARCHAR(255),
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    customer_id VARCHAR(50),
    customer_name VARCHAR(200),
    -- The person a serialised unit is in the custody of (its van stock). Set by
    -- an issue (IN_CUSTODY) and cleared by the return, installation or write-off.
    holder_employee_id VARCHAR(50),
    -- Custody (Phase 4): where the unit is, since when, and the vendor-warranty
    -- snapshot. `warranty_coverages` stays the source of truth for the term.
    location_kind VARCHAR(16),
    location_id VARCHAR(50),
    installed_date_ad DATE,
    installed_date_bs VARCHAR(20),
    vendor_warranty_expiry_ad DATE,
    status VARCHAR(30) NOT NULL DEFAULT 'IN_STOCK' CHECK (status IN ('IN_STOCK', 'IN_TRANSIT', 'CUSTOMER_ASSIGNED', 'POP_LOCATION_ASSIGNED', 'DAMAGED', 'RETURNED', 'SOLD', 'RETURNED_TO_VENDOR', 'CONSUMED', 'IN_CUSTODY', 'LOST')),
    source_type VARCHAR(30) NOT NULL DEFAULT 'PURCHASE',
    source_id VARCHAR(50),
    history_json TEXT DEFAULT '[]',
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    -- SCALE-3: the register's document date. Every insert carries it (the
    -- purchase/receive paths use NOW(), the backfill uses the document date),
    -- so it is the partition key. It joins the primary key because a
    -- partitioned unique constraint must contain it; the three globally unique
    -- serial keys live in `document_identity_registry` instead.
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- Safety net: a serial logged with a date outside the provisioned window must
-- not fail. Rows here defeat pruning and `npm run check:partitions` fails while
-- they exist.
CREATE TABLE IF NOT EXISTS serial_log_default PARTITION OF serial_log DEFAULT;

-- ==========================================
-- 18. Approval Requests Table
-- ==========================================
CREATE TABLE IF NOT EXISTS approval_requests (
    id VARCHAR(50) PRIMARY KEY,
    request_number VARCHAR(100) UNIQUE NOT NULL,
    type VARCHAR(50) NOT NULL CHECK (type IN ('CUSTOMER_DEVICE_STATUS', 'CANCEL_TRANSFER', 'CANCEL_IN_TRANSIT_TRANSFER', 'CANCEL_RECEIVE_TRANSFER', 'STOCK_AUDIT_RECONCILIATION', 'BULK_STOCK_ADJUSTMENT', 'CUSTODY_LOSS')),
    target_id VARCHAR(50),
    customer_name VARCHAR(200),
    customer_code VARCHAR(50),
    device_serial VARCHAR(100),
    pon_serial VARCHAR(100),
    product_name VARCHAR(255),
    current_status VARCHAR(30),
    requested_status VARCHAR(30),
    requested_by_role VARCHAR(50),
    requested_by_email VARCHAR(150),
    requested_by_name VARCHAR(150),
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    branch_name VARCHAR(150),
    reason TEXT NOT NULL,
    restock_qty_on_approval BOOLEAN DEFAULT FALSE,
    status VARCHAR(30) DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
    requested_at_ad TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    requested_at_bs VARCHAR(20),
    audit_data JSONB,
    processed_by_email VARCHAR(150),
    processed_by_name VARCHAR(150),
    processed_by_role VARCHAR(50),
    processed_at_ad TIMESTAMP WITH TIME ZONE,
    processed_at_bs VARCHAR(20),
    rejection_reason TEXT,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 19. BS Calendar Years Table
-- ==========================================
CREATE TABLE IF NOT EXISTS bs_calendar_years (
    year_bs INT PRIMARY KEY,
    days_in_months INT[] NOT NULL,
    start_ad DATE NOT NULL,
    -- Where start_ad came from. 'patro': an operator entered Baisakh 1 from the
    -- published patro / the bundled reference data. 'estimated': derived at
    -- seed time (previous seeded year's end + 1, or the year-57 approximation
    -- when there is nothing to continue from). is_provisional marks any year
    -- whose month array the published patro does not verify yet, so consumers
    -- (coverage warning, integrity audit, seeding result) say so out loud
    -- instead of letting a guess pass as the calendar.
    start_ad_source VARCHAR(20) NOT NULL DEFAULT 'patro',
    is_provisional BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Provisional-year tracking for databases created before the columns existed.
-- Idempotent and data-free: no patro year list is repeated here (the bundled
-- shared/bsCalendarYears.json is the only copy), so a legacy row keeps the
-- 'patro' default until the integrity audit re-classifies it.
ALTER TABLE bs_calendar_years ADD COLUMN IF NOT EXISTS start_ad_source VARCHAR(20) NOT NULL DEFAULT 'patro';
ALTER TABLE bs_calendar_years ADD COLUMN IF NOT EXISTS is_provisional BOOLEAN NOT NULL DEFAULT FALSE;

-- ==========================================
-- 20. BS Day Records Table
-- ==========================================
CREATE TABLE IF NOT EXISTS bs_day_records (
    ad_date DATE PRIMARY KEY,
    bs_date VARCHAR(20) NOT NULL,
    bs_year INT NOT NULL,
    bs_month INT NOT NULL,
    bs_month_name VARCHAR(50) NOT NULL,
    bs_month_name_np VARCHAR(50) NOT NULL,
    bs_day INT NOT NULL,
    day_of_week_name VARCHAR(30) NOT NULL,
    day_of_week_name_np VARCHAR(30) NOT NULL,
    fiscal_year VARCHAR(20) NOT NULL,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    quarter VARCHAR(10) NOT NULL,
    is_weekend BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- One row per BS month, derived from the authoritative day records above.
-- Reports group by `quarter` and the Nepali month names without re-deriving
-- either from a screen; `ad_date`/`bs_date` are the first day of the month and
-- `ad_end_date`/`bs_end_date` are its last day. `rebuild_bs_months()` is called
-- after every calendar seed/repair so this cache cannot drift from the days.
CREATE TABLE IF NOT EXISTS bs_months (
    bs_year INT NOT NULL,
    bs_month INT NOT NULL,
    bs_date VARCHAR(20) NOT NULL,
    ad_date DATE NOT NULL,
    ad_end_date DATE NOT NULL,
    bs_end_date VARCHAR(20) NOT NULL,
    bs_month_name VARCHAR(50) NOT NULL,
    bs_month_name_np VARCHAR(50) NOT NULL,
    fiscal_year VARCHAR(20) NOT NULL,
    fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL,
    quarter VARCHAR(10) NOT NULL CHECK (quarter IN ('Q1', 'Q2', 'Q3', 'Q4')),
    PRIMARY KEY (bs_year, bs_month)
);

CREATE OR REPLACE FUNCTION rebuild_bs_months()
RETURNS void AS $$
BEGIN
  DELETE FROM bs_months;
  INSERT INTO bs_months (
    bs_year, bs_month, bs_date, ad_date, ad_end_date, bs_end_date,
    bs_month_name, bs_month_name_np, fiscal_year, fiscal_year_id, quarter
  )
  SELECT
    bs_year, bs_month, MIN(bs_date), MIN(ad_date), MAX(ad_date), MAX(bs_date),
    MIN(bs_month_name), MIN(bs_month_name_np), MIN(fiscal_year),
    MIN(fiscal_year_id), MIN(quarter)
  FROM bs_day_records
  GROUP BY bs_year, bs_month;
END;
$$ LANGUAGE plpgsql;

-- ==========================================
-- 21. UOM (Unit of Measure) Table
-- ==========================================
CREATE TABLE IF NOT EXISTS uom (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(100) UNIQUE NOT NULL,
    symbol VARCHAR(30) NOT NULL,
    type VARCHAR(50) DEFAULT 'Count',
    is_base_unit BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 22. Locations Table
-- ==========================================
CREATE TABLE IF NOT EXISTS locations (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    type VARCHAR(50) NOT NULL CHECK (type IN ('POP_SERVER_ROOM', 'FIBER_NETWORK_NODE', 'CUSTOMER_SITE', 'WAREHOUSE', 'BRANCH_OFFICE', 'STORE', 'OFFICE', 'DEPOT', 'TOWER')),
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    address TEXT,
    coordinates JSONB,
    contact_person VARCHAR(150),
    contact_phone VARCHAR(50),
    notes TEXT,
    active_assets_count INT DEFAULT 0,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 23. Company Profile Table
-- ==========================================
CREATE TABLE IF NOT EXISTS company_profile (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    legal_name VARCHAR(255),
    tagline VARCHAR(255),
    address TEXT NOT NULL,
    city VARCHAR(100),
    country VARCHAR(100),
    postal_code VARCHAR(30),
    phone VARCHAR(100),
    email VARCHAR(100),
    website VARCHAR(100),
    pan_vat_number VARCHAR(100),
    registration_number VARCHAR(100),
    logo_url TEXT,
    logo_preset VARCHAR(50),
    currency_symbol VARCHAR(20),
    currency_code VARCHAR(10) DEFAULT 'NPR',
    currency_locale VARCHAR(20) DEFAULT 'en-IN',
    currency_position VARCHAR(10) DEFAULT 'before',
    currency_decimals INT DEFAULT 2,
    default_tax_rate NUMERIC(5, 2) DEFAULT 13.00,
    -- Reporting calendar contract (migration 0080). `dual_date_enabled = FALSE`
    -- is an international tenant: every BS label, picker and export column is
    -- hidden and a dated write no longer blocks on a missing BS day.
    -- `default_calendar` seeds a new operator's dateMode. `business_time_zone`
    -- is display/export only: business dates stay Asia/Kathmandu, because
    -- bs_day_records maps each AD day to exactly one BS day.
    dual_date_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    default_calendar VARCHAR(2) NOT NULL DEFAULT 'BS' CHECK (default_calendar IN ('BS', 'AD')),
    business_time_zone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kathmandu',
    notes TEXT,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ==========================================
-- 24. Document Number Configurations Table
-- ==========================================
CREATE TABLE IF NOT EXISTS document_number_configs (
    id VARCHAR(50) PRIMARY KEY,
    document_type VARCHAR(150) NOT NULL,
    prefix VARCHAR(50) DEFAULT '',
    suffix VARCHAR(50) DEFAULT '',
    min_digits INT DEFAULT 4,
    starting_number INT DEFAULT 1,
    next_number INT DEFAULT 1,
    reset_every_fiscal_year BOOLEAN DEFAULT TRUE,
    notes TEXT,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 24b. Daily Document Sequence Counters (per branch, per document type, per day)
-- ==============================================================================
-- Strict per-branch audit numbering. Format produced by the server:
--   {DOC_TYPE}-{BRANCH_CODE}-{YYYYMMDD}{NNNN}
-- e.g. PO-BRC01-202609150001
--
-- One row exists per (branch, doc type, calendar day). The counter resets
-- naturally every day because a new date key starts at 1 — there is no
-- fiscal-year reset and never any reuse across days. The number is issued
-- atomically (INSERT ... ON CONFLICT DO UPDATE ... RETURNING next_number)
-- so concurrent users can never receive duplicates even across server
-- restarts (state is durable here, not in memory).
CREATE TABLE IF NOT EXISTS document_sequence_daily (
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
    doc_type VARCHAR(20) NOT NULL,
    date_ad DATE NOT NULL,
    next_number INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (branch_id, doc_type, date_ad)
);

CREATE INDEX IF NOT EXISTS idx_document_sequence_daily_branch ON document_sequence_daily(branch_id);
CREATE INDEX IF NOT EXISTS idx_document_sequence_daily_date ON document_sequence_daily(date_ad);

-- High-update storage: every issued document UPDATEs one row here, so the
-- default 0.20 vacuum scale factor waits far too long on a table that is small
-- but constantly rewritten. `fillfactor = 80` keeps free space on each page so
-- those UPDATEs stay inside the page (HOT) and do not rewrite the primary-key
-- index; the tighter autovacuum thresholds then reclaim the dead tuples before
-- the table bloats. Storage parameters are idempotent and apply to new writes,
-- so this needs no rewrite of existing rows.
ALTER TABLE document_sequence_daily SET (
    fillfactor = 80,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_analyze_scale_factor = 0.05
);

-- 24c. Retired Document Numbers
-- ==============================================================================
-- A cancelled or deleted document retires its number permanently. The target
-- table's UNIQUE constraint catches a duplicate that still exists; this registry
-- also catches reuse after the row is gone (deleted bill) or after a cancel.
CREATE TABLE IF NOT EXISTS document_number_retirements (
    doc_type VARCHAR(20) NOT NULL,
    number VARCHAR(100) NOT NULL,
    branch_id VARCHAR(50),
    document_id VARCHAR(100),
    reason VARCHAR(300),
    retired_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (doc_type, number)
);

CREATE INDEX IF NOT EXISTS idx_document_number_retirements_branch ON document_number_retirements(branch_id);

-- ============================================================================
-- 30. Permission Matrix (server-side authority for role-based operation gating)
-- One row per (operation_id, role). Mirrors the server's permission matrix:
-- the server seeds the actual operation/role rows at startup with
-- INSERT ... ON CONFLICT DO NOTHING, so an empty table on a fresh install is
-- correct. Creating the table here keeps setup_db.js's truncate-and-verify
-- flow consistent with the runtime schema.
-- ============================================================================
CREATE TABLE IF NOT EXISTS permission_matrix (
    operation_id VARCHAR(60) NOT NULL,
    role VARCHAR(40) NOT NULL,
    allowed BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (operation_id, role)
);

CREATE INDEX IF NOT EXISTS idx_permission_matrix_role ON permission_matrix(role);

-- Sub Super Admin (stored as HEAD_OFFICE_ADMIN) manages accounts and roles.
-- Applied once, during the upgrade that introduces HR Self Service, so a tenant
-- that later turns it off for that role keeps its own decision.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM permission_matrix WHERE role = 'HR_SELF_SERVICE') THEN
    UPDATE permission_matrix SET allowed = true
    WHERE operation_id = 'admin-users' AND role = 'HEAD_OFFICE_ADMIN';
  END IF;
END $$;

-- HR Self Service is the one role that reads its own HR record and nothing else.
-- The row set is derived from an existing role so the new role has an explicit
-- decision for every operation, with only the self-service ones open. Existing
-- tenants therefore gain it without an administrator re-saving the matrix.
INSERT INTO permission_matrix (operation_id, role, allowed)
SELECT DISTINCT operation_id, 'HR_SELF_SERVICE', (operation_id LIKE 'hr-self%')
FROM permission_matrix
WHERE role = 'SUPER_ADMIN'
ON CONFLICT (operation_id, role) DO NOTHING;

-- ============================================================================
-- 30b. Per-user Permission Overrides (plan: docs/permission-overrides-plan.md)
-- An exception layer on TOP of permission_matrix: one row changes one
-- operation for one user, without changing what their role means for anyone
-- else. Resolution order (server/src/services/permissionOverrides.service.ts):
--   SUPER_ADMIN -> allowed; user deny -> denied; user grant -> allowed;
--   otherwise the role's permission_matrix row.
-- `reason` is required by the API (audit requirement). `expires_at` is
-- evaluated on read, so a temporary grant needs no follow-up job; the row is
-- kept for the trail after it expires. ON DELETE CASCADE means removing a user
-- removes their exceptions, never leaving orphan grants.
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_permission_overrides (
    user_id VARCHAR(50) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    operation_id VARCHAR(60) NOT NULL,
    effect VARCHAR(10) NOT NULL CHECK (effect IN ('grant', 'deny')),
    reason TEXT NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE,
    created_by VARCHAR(50),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_user_permission_overrides_user ON user_permission_overrides(user_id);

-- ============================================================================
-- 30c. Reusable Permission Sets (phase 2 of docs/permission-overrides-plan.md)
-- A named bundle of GRANTS that several users can share. Resolution is:
--   SUPER_ADMIN -> allowed; this user's explicit override -> its effect;
--   any assigned set granting the operation -> allowed; otherwise the role's
--   permission_matrix row. A per-user deny therefore still wins over a set.
-- Sets carry grants only (no deny), so removing a member can never silently
-- change what a role means. Membership cascades with the user, and deleting a
-- set cascades its grants and memberships, so no orphan grant can survive.
-- ============================================================================
CREATE TABLE IF NOT EXISTS permission_sets (
    id VARCHAR(50) PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_permission_sets_name_lower ON permission_sets (LOWER(name));

CREATE TABLE IF NOT EXISTS permission_set_grants (
    set_id VARCHAR(50) NOT NULL REFERENCES permission_sets(id) ON DELETE CASCADE,
    operation_id VARCHAR(60) NOT NULL,
    PRIMARY KEY (set_id, operation_id)
);

CREATE TABLE IF NOT EXISTS permission_set_members (
    user_id VARCHAR(50) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    set_id VARCHAR(50) NOT NULL REFERENCES permission_sets(id) ON DELETE CASCADE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, set_id)
);

CREATE INDEX IF NOT EXISTS idx_permission_set_members_set ON permission_set_members(set_id);

-- ============================================================================
-- 30d. Permission epoch — the durable "the RBAC answer changed" fact
--
-- C2 made every committed RBAC write announce itself over Redis pub/sub, and a
-- subscriber re-reads the three tables when it hears the message. Pub/sub has no
-- replay: a message published while a worker's subscriber was reconnecting is
-- gone, and nothing else re-read the tables, so that worker enforced the old
-- matrix until it restarted (audit follow-up R2,
-- docs/erp-invariant-review-2026-11-29.md).
--
-- This one row is the answer that survives the gap. Statement-level triggers on
-- the four tables the reload reads bump it inside the writer's own transaction,
-- so it can never count a rolled-back write, and every worker compares its
-- applied epoch against this row on a short poll. A counter, not a timestamp:
-- two writes in one millisecond must both be visible.
--
-- Kept identical to scripts/migrations/0074_permission_epoch.sql.
-- ============================================================================
-- Audit follow-up R2 (docs/erp-invariant-review-2026-11-29.md): a worker that
-- misses one Redis message enforced the previous RBAC answer until it restarted.
--
-- Pub/sub replays nothing, so the invalidation published while a subscriber was
-- reconnecting is gone. `permission_epoch` is the durable fact that survives the
-- gap: statement-level triggers bump it inside the writer's own transaction, and
-- every worker compares its applied epoch against it on a short poll.
--
-- Kept byte-identical in intent to the block in scripts/schema.sql (a fresh
-- install takes schema.sql; an existing one takes this migration), so the two
-- converge on the same objects.

CREATE TABLE IF NOT EXISTS permission_epoch (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    epoch BIGINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO permission_epoch (id, epoch) VALUES (TRUE, 1) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION bump_permission_epoch() RETURNS trigger AS $$
BEGIN
  INSERT INTO permission_epoch (id, epoch, updated_at) VALUES (TRUE, 2, CURRENT_TIMESTAMP)
  ON CONFLICT (id) DO UPDATE
    SET epoch = permission_epoch.epoch + 1, updated_at = CURRENT_TIMESTAMP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_permission_epoch_matrix ON permission_matrix;
CREATE TRIGGER trg_permission_epoch_matrix
    AFTER INSERT OR UPDATE OR DELETE ON permission_matrix
    FOR EACH STATEMENT EXECUTE FUNCTION bump_permission_epoch();

DROP TRIGGER IF EXISTS trg_permission_epoch_overrides ON user_permission_overrides;
CREATE TRIGGER trg_permission_epoch_overrides
    AFTER INSERT OR UPDATE OR DELETE ON user_permission_overrides
    FOR EACH STATEMENT EXECUTE FUNCTION bump_permission_epoch();

DROP TRIGGER IF EXISTS trg_permission_epoch_set_grants ON permission_set_grants;
CREATE TRIGGER trg_permission_epoch_set_grants
    AFTER INSERT OR UPDATE OR DELETE ON permission_set_grants
    FOR EACH STATEMENT EXECUTE FUNCTION bump_permission_epoch();

DROP TRIGGER IF EXISTS trg_permission_epoch_set_members ON permission_set_members;
CREATE TRIGGER trg_permission_epoch_set_members
    AFTER INSERT OR UPDATE OR DELETE ON permission_set_members
    FOR EACH STATEMENT EXECUTE FUNCTION bump_permission_epoch();

-- ============================================================================
-- 31. Application Settings (company-wide configuration, key/value)
-- Server-side authority for settings that used to live ONLY in browser
-- localStorage (e.g. the company-wide blind stock-audit toggle), so clearing
-- browser storage can never change how the application behaves. Clients read
-- these from GET /api/bootstrap (appSettings slice) and write them with
-- PUT /api/settings (SUPER_ADMIN only). Unknown keys are rejected by the
-- settings controller, so the table only ever holds whitelisted settings.
-- ============================================================================
CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(80) PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_by VARCHAR(150),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 32. User Preferences (per-user UI preferences, key/value)
-- Replaces the per-browser localStorage copies of theme / date mode /
-- last active tab, so a preference follows the user to any machine and
-- survives clearing browser history. Scoped to the user row: deleting a user
-- removes their preferences automatically.
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id VARCHAR(50) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pref_key VARCHAR(80) NOT NULL,
    pref_value TEXT NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, pref_key)
);

CREATE INDEX IF NOT EXISTS idx_user_preferences_user ON user_preferences(user_id);

-- ============================================================================
-- 33. Accounting — chart of accounts, periods, journals and subledgers
--
-- The general ledger is the accounting source of truth. Operational tables
-- (invoices, payments, stock moves) remain their own transaction records; a
-- later slice posts them into these tables inside the same transaction. This
-- slice ships the ledger core only: account groups/accounts with statement
-- mapping and posting defaults, monthly periods with close/reopen, balanced
-- journals with a branch dimension, and generic subledger entries that every
-- control account must reconcile to.
--
-- Money is NUMERIC(14,2); a journal line is exactly one-sided (debit XOR
-- credit), and both the header period and every line carry the branch so a
-- branch P&L/BS can be produced without joining back through payload JSON.
-- ============================================================================
CREATE TABLE IF NOT EXISTS gl_account_groups (
    id VARCHAR(50) PRIMARY KEY,
    -- Optional parent: groups may nest to any depth, and a sub-group carries
    -- the same type and statement mapping as its nearest parent. Accounts
    -- attach to any group but remain the only postable nodes.
    parent_id VARCHAR(50) REFERENCES gl_account_groups(id) ON DELETE RESTRICT,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    account_type VARCHAR(20) NOT NULL CHECK (account_type IN ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE')),
    statement_group VARCHAR(30) NOT NULL CHECK (statement_group IN (
        'CURRENT_ASSET', 'NON_CURRENT_ASSET', 'CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY',
        'EQUITY', 'REVENUE', 'COST_OF_SALES', 'OPERATING_EXPENSE', 'OTHER_INCOME', 'OTHER_EXPENSE',
        'BONUS', 'DEPRECIATION_AMORTISATION', 'IMPAIRMENT', 'FINANCE_COST', 'INCOME_TAX',
        'OTHER_COMPREHENSIVE_INCOME'
    )),
    normal_balance VARCHAR(6) NOT NULL CHECK (normal_balance IN ('DEBIT', 'CREDIT')),
    sort_order INT NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT gl_account_groups_parent_self CHECK (parent_id IS NULL OR parent_id <> id)
);

-- Existing installs predate the hierarchy; CREATE TABLE IF NOT EXISTS does
-- not add a column to them.
ALTER TABLE gl_account_groups ADD COLUMN IF NOT EXISTS parent_id VARCHAR(50) REFERENCES gl_account_groups(id) ON DELETE RESTRICT;
ALTER TABLE gl_account_groups DROP CONSTRAINT IF EXISTS gl_account_groups_parent_self;
ALTER TABLE gl_account_groups ADD CONSTRAINT gl_account_groups_parent_self CHECK (parent_id IS NULL OR parent_id <> id);
CREATE INDEX IF NOT EXISTS idx_gl_account_groups_parent ON gl_account_groups(parent_id);

CREATE TABLE IF NOT EXISTS gl_accounts (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    group_id VARCHAR(50) NOT NULL REFERENCES gl_account_groups(id) ON DELETE RESTRICT,
    description TEXT,
    -- The standard's own reference for this account ("NAS 16", "NFRS 15",
    -- "Nepal IRD VAT Act 2052", …), kept verbatim so a trial balance or a note
    -- to the financial statements can be traced back to the source. Notes for
    -- the operator live in `description`; this is the statutory citation.
    statutory_reference VARCHAR(160),
    -- Legacy GL-master fields (short name, category, credit terms, tax type,
    -- currency, guarantee/deposit notes) that do not change posting behaviour.
    -- They live in one jsonb profile so the master form can carry the full
    -- legacy field set without 15 mostly-unused columns on the ledger table.
    master_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_control BOOLEAN NOT NULL DEFAULT FALSE,
    subledger_type VARCHAR(30) NOT NULL DEFAULT 'NONE' CHECK (subledger_type IN (
        'NONE', 'CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'LENDER', 'INVENTORY', 'FIXED_ASSET', 'BANK', 'CASH', 'TAX', 'INTER_BRANCH'
    )),
    -- One account per posting purpose (AR control, cash, etc.). NULL means the
    -- account is not a default. The partial unique index below enforces one.
    posting_role VARCHAR(40) CHECK (posting_role IN (
        'AR_CONTROL', 'AP_CONTROL', 'CASH', 'BANK', 'INVENTORY', 'SALES', 'COGS',
        'TAX_OUTPUT', 'TAX_INPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE', 'INTER_BRANCH_CLEARING',
        'STOCK_EXPENSE', 'STOCK_LOSS', 'CPE_ASSET', 'DUE_FROM_HO', 'DUE_TO_HO',
        'FIXED_ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE',
        'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL',
        'SALARY_EXPENSE', 'TDS_PAYABLE', 'SSF_PAYABLE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_LOAN', 'LOAN_PAYABLE',
        'PAYMENT_FEE_EXPENSE', 'SALES_RETURNS', 'PAYROLL_DEDUCTION_PAYABLE'
    )),
    -- The account's own permanent balance side: D (debit-normal) or C
    -- (credit-normal). The posting engine turns an `increase` leg into a debit
    -- or a credit from this column, never from a posting role, account type or
    -- document context. A group's normal balance is a reporting label and
    -- cannot answer it: accumulated depreciation and sales returns are contra
    -- accounts whose side differs from the group they report under.
    normal_balance CHAR(1) NOT NULL DEFAULT 'D' CHECK (normal_balance IN ('D', 'C')),
    -- CASH/BANK/WALLET classify every custody ledger, including the extra ones
    -- that deliberately have no posting role. OTHER is every non-custody ledger.
    account_kind VARCHAR(10) NOT NULL DEFAULT 'OTHER' CHECK (account_kind IN ('CASH', 'BANK', 'WALLET', 'OTHER')),
    -- A custody ledger belongs to one branch when branch_id is set; NULL means
    -- the account is shared and every branch may post to it.
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE RESTRICT,
    provider_code VARCHAR(30) CHECK (provider_code IS NULL OR provider_code IN ('ESEWA', 'KHALTI', 'NEPAL_PAY')),
    merchant_id VARCHAR(100),
    settlement_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE SET NULL,
    bank_name VARCHAR(150),
    bank_branch VARCHAR(150),
    account_number VARCHAR(100),
    account_holder VARCHAR(150),
    swift_code VARCHAR(50),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    -- A control account always names its subledger; an ordinary account never
    -- pretends to have one. Without this, reconciliation could silently compare
    -- a control balance with an empty subledger.
    CONSTRAINT gl_accounts_control_subledger_check CHECK (
        (is_control = FALSE AND subledger_type = 'NONE') OR
        (is_control = TRUE AND subledger_type <> 'NONE')
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_accounts_posting_role
    ON gl_accounts(posting_role) WHERE posting_role IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_accounts_group ON gl_accounts(group_id);

-- Existing installs created gl_accounts before the stock-expense role existed;
-- CREATE TABLE IF NOT EXISTS does not alter their inline CHECK constraint.
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_posting_role_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_posting_role_check CHECK (posting_role IN (
    'AR_CONTROL', 'AP_CONTROL', 'CASH', 'BANK', 'INVENTORY', 'SALES', 'COGS',
    'TAX_OUTPUT', 'TAX_INPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE', 'INTER_BRANCH_CLEARING',
    'STOCK_EXPENSE', 'STOCK_LOSS', 'CPE_ASSET', 'DUE_FROM_HO', 'DUE_TO_HO',
    'FIXED_ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE',
    'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL',
    'SALARY_EXPENSE', 'TDS_PAYABLE', 'SSF_PAYABLE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_LOAN', 'LOAN_PAYABLE',
    'PAYMENT_FEE_EXPENSE', 'SALES_RETURNS', 'TSC_PAYABLE', 'PAYROLL_DEDUCTION_PAYABLE'
));

-- Existing installs need the permanent balance side. It is added nullable so
-- the backfill below can find the rows that predate it, then made mandatory:
-- a boot after this one has nothing left to backfill and never rewrites an
-- operator's corrected side.
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS normal_balance CHAR(1);
UPDATE gl_accounts a
SET normal_balance = CASE
    -- Credit-normal posting purposes. Sales returns are the contra-income
    -- exception: they sit in revenue but increase with a debit.
    WHEN a.posting_role IN (
        'AP_CONTROL', 'SALES', 'TAX_OUTPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE',
        'DUE_TO_HO', 'ACCUMULATED_DEPRECIATION', 'GAIN_ON_DISPOSAL', 'TDS_PAYABLE',
        'SSF_PAYABLE', 'LOAN_PAYABLE'
    ) THEN 'C'
    -- Any other mapped role is debit-normal (assets, costs, contra-income).
    WHEN a.posting_role IS NOT NULL THEN 'D'
    -- An unmapped account follows the nature of its group.
    WHEN g.account_type IN ('ASSET', 'EXPENSE') THEN 'D'
    ELSE 'C'
  END
FROM gl_account_groups g
WHERE g.id = a.group_id
  AND a.normal_balance IS NULL;
ALTER TABLE gl_accounts ALTER COLUMN normal_balance SET DEFAULT 'D';
ALTER TABLE gl_accounts ALTER COLUMN normal_balance SET NOT NULL;
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_normal_balance_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_normal_balance_check
    CHECK (normal_balance IN ('D', 'C'));

-- Existing installs need the new ledger classification and bank metadata. The
-- default cash/bank ledgers are classified from the posting role they already
-- carry; every other account starts as OTHER and can be corrected in the chart.
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS statutory_reference VARCHAR(160);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS account_kind VARCHAR(10) NOT NULL DEFAULT 'OTHER';
CREATE INDEX IF NOT EXISTS idx_gl_accounts_kind ON gl_accounts(account_kind);
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_account_kind_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_account_kind_check
    CHECK (account_kind IN ('CASH', 'BANK', 'WALLET', 'OTHER'));
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS provider_code VARCHAR(30);
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_provider_code_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_provider_code_check
    CHECK (provider_code IS NULL OR provider_code IN ('ESEWA', 'KHALTI', 'NEPAL_PAY'));
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS merchant_id VARCHAR(100);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS settlement_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_gl_accounts_branch ON gl_accounts(branch_id);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS bank_name VARCHAR(150);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS bank_branch VARCHAR(150);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS account_number VARCHAR(100);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS account_holder VARCHAR(150);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS swift_code VARCHAR(50);
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS master_profile JSONB NOT NULL DEFAULT '{}'::jsonb;
UPDATE gl_accounts SET account_kind = CASE
    WHEN posting_role = 'CASH' THEN 'CASH'
    WHEN posting_role = 'BANK' THEN 'BANK'
    ELSE account_kind
  END
 WHERE posting_role IN ('CASH', 'BANK') AND account_kind = 'OTHER';

-- Subledger master: named books behind a control ledger. A book with no
-- party_id is that account's general book (one per account); a book with a
-- party_id is one party's own book under the same control account (unlimited
-- employees under Salary Payable, customers under AR, suppliers under AP).
-- Posting picks the party's book first, then the general book.
CREATE TABLE IF NOT EXISTS gl_subledgers (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    subledger_type VARCHAR(30) NOT NULL CHECK (subledger_type IN (
        'CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'LENDER', 'INVENTORY', 'FIXED_ASSET', 'BANK', 'CASH', 'TAX', 'INTER_BRANCH'
    )),
    main_account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    -- NULL is the account-wide book; otherwise the id of the party in the
    -- shared master (customer_records.customer_id, suppliers.id, employees.id).
    party_id VARCHAR(100),
    description TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gl_subledgers_type ON gl_subledgers(subledger_type);

-- Existing installs had one book per control account. Uniqueness now applies
-- per party: exactly one general book, and one book per (account, party).
ALTER TABLE gl_subledgers DROP CONSTRAINT IF EXISTS gl_subledgers_main_account_id_key;
ALTER TABLE gl_subledgers ADD COLUMN IF NOT EXISTS party_id VARCHAR(100);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_subledgers_general
    ON gl_subledgers(main_account_id) WHERE party_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_subledgers_party
    ON gl_subledgers(main_account_id, party_id) WHERE party_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_subledgers_party
    ON gl_subledgers(subledger_type, party_id);

-- Cost centres are an analytical dimension on journal lines, deliberately
-- separate from branch (a location) and from the ledger account. A NULL
-- branch_id makes the centre available to every branch; a set branch_id keeps
-- it inside that branch. Parent rows let the master mirror a department tree.
CREATE TABLE IF NOT EXISTS cost_centers (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    parent_id VARCHAR(50) REFERENCES cost_centers(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE RESTRICT,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT cost_centers_parent_self CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE INDEX IF NOT EXISTS idx_cost_centers_parent ON cost_centers(parent_id);
CREATE INDEX IF NOT EXISTS idx_cost_centers_branch ON cost_centers(branch_id);

-- ACC-5: branch master default cost centre. Employees may override it; a
-- posting uses the employee default first, then this branch default.
ALTER TABLE branches ADD COLUMN IF NOT EXISTS default_cost_center_id VARCHAR(50);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'branches_default_cost_center_id_fkey'
  ) THEN
    ALTER TABLE branches
      ADD CONSTRAINT branches_default_cost_center_id_fkey
      FOREIGN KEY (default_cost_center_id) REFERENCES cost_centers(id) ON DELETE RESTRICT;
  END IF;
END $$;

-- Narration templates are quick-pick text only. The journal stores the chosen
-- text, never the template id, so editing a template never rewrites history.
CREATE TABLE IF NOT EXISTS narration_templates (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    text TEXT NOT NULL,
    transaction_type VARCHAR(40) NOT NULL DEFAULT 'ALL',
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    last_used_at TIMESTAMP WITH TIME ZONE,
    last_used_ref VARCHAR(200),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_narration_templates_type ON narration_templates(transaction_type);

-- Payment documents name the till/bank ledger they actually settled through.
-- NULL keeps the posting default for historical rows and older clients.
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS settlement_account_id VARCHAR(50);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS settlement_account_id VARCHAR(50);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_settlement_account
  ON vendor_payments(settlement_account_id);
CREATE INDEX IF NOT EXISTS idx_customer_payments_settlement_account
  ON customer_payments(settlement_account_id);

-- Both payment tables are created before gl_accounts, so their settlement FK
-- is added here once the ledger table exists. The guard keeps re-running the
-- schema idempotent.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'vendor_payments_settlement_account_fkey'
  ) THEN
    ALTER TABLE vendor_payments ADD CONSTRAINT vendor_payments_settlement_account_fkey
      FOREIGN KEY (settlement_account_id) REFERENCES gl_accounts(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customer_payments_settlement_account_fkey'
  ) THEN
    ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_settlement_account_fkey
      FOREIGN KEY (settlement_account_id) REFERENCES gl_accounts(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS gl_periods (
    id VARCHAR(50) PRIMARY KEY,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,
    start_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20),
    end_date_ad DATE NOT NULL,
    end_date_bs VARCHAR(20),
    status VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
    closed_at TIMESTAMP WITH TIME ZONE,
    closed_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT gl_periods_date_order CHECK (end_date_ad >= start_date_ad),
    UNIQUE (fiscal_year_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_gl_periods_dates ON gl_periods(start_date_ad, end_date_ad);

-- The monthly VAT return (migration 0079). One row per period: UNIQUE (period_id)
-- makes a second filing a database error, and the snapshot columns hold exactly
-- what was filed.
CREATE TABLE IF NOT EXISTS vat_returns (
    id VARCHAR(50) PRIMARY KEY,
    return_number VARCHAR(60) UNIQUE NOT NULL,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'FILED')),
    output_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    input_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit_brought_forward NUMERIC(14, 2) NOT NULL DEFAULT 0,
    net_payable NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit_carried_forward NUMERIC(14, 2) NOT NULL DEFAULT 0,
    taxable_sales NUMERIC(14, 2) NOT NULL DEFAULT 0,
    zero_rated_sales NUMERIC(14, 2) NOT NULL DEFAULT 0,
    exempt_sales NUMERIC(14, 2) NOT NULL DEFAULT 0,
    taxable_purchases NUMERIC(14, 2) NOT NULL DEFAULT 0,
    zero_rated_purchases NUMERIC(14, 2) NOT NULL DEFAULT 0,
    exempt_purchases NUMERIC(14, 2) NOT NULL DEFAULT 0,
    gl_output_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    gl_input_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    filed_at TIMESTAMP WITH TIME ZONE,
    filed_on_ad DATE,
    filed_by VARCHAR(150),
    acknowledgement_no VARCHAR(100),
    note TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT vat_returns_period_uq UNIQUE (period_id),
    CONSTRAINT vat_returns_filed_ck CHECK ((status = 'FILED') = (filed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_vat_returns_period ON vat_returns(period_key);
CREATE INDEX IF NOT EXISTS idx_vat_returns_filed
    ON vat_returns(filed_on_ad) WHERE status = 'FILED';
ALTER TABLE gl_periods ADD COLUMN IF NOT EXISTS start_date_bs VARCHAR(20);
ALTER TABLE gl_periods ADD COLUMN IF NOT EXISTS end_date_bs VARCHAR(20);

-- Budgets: one header per fiscal year and branch, with a monthly amount per
-- profit-and-loss account. Cost-centre budgeting is deliberately not modelled
-- yet; the variance read is account-level and reconciles to posted journals.
CREATE TABLE IF NOT EXISTS gl_budgets (
    id VARCHAR(50) PRIMARY KEY,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    locked_at TIMESTAMP WITH TIME ZONE,
    locked_by VARCHAR(150),
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (fiscal_year_id, branch_id)
);

CREATE INDEX IF NOT EXISTS idx_gl_budgets_scope ON gl_budgets(fiscal_year_id, branch_id);

-- An explicit whole-budget lock sits above the per-period CLOSED status. It
-- stops the save, copy and CSV-import paths without hiding the budget or its
-- variance; unlocking is audited and leaves the stored lines untouched.
ALTER TABLE gl_budgets ADD COLUMN IF NOT EXISTS locked_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE gl_budgets ADD COLUMN IF NOT EXISTS locked_by VARCHAR(150);

CREATE TABLE IF NOT EXISTS gl_budget_lines (
    id VARCHAR(60) PRIMARY KEY,
    budget_id VARCHAR(50) NOT NULL REFERENCES gl_budgets(id) ON DELETE CASCADE,
    period_key VARCHAR(7) NOT NULL,
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (budget_id, period_key, account_id)
);

CREATE INDEX IF NOT EXISTS idx_gl_budget_lines_account ON gl_budget_lines(account_id);

-- Immutable budget history. A row is the prior state of a budget, written
-- before the amount lines change; restore writes another row rather than
-- updating an older one. `lines` is the exact stored line snapshot, including
-- the chart code/name at that point in time. The source says which path made
-- the version (manual save, copy, import, replace, restore or the baseline).
CREATE TABLE IF NOT EXISTS gl_budget_versions (
    id VARCHAR(60) PRIMARY KEY,
    budget_id VARCHAR(50) NOT NULL REFERENCES gl_budgets(id) ON DELETE CASCADE,
    version_no INTEGER NOT NULL CHECK (version_no > 0),
    actor VARCHAR(150),
    source VARCHAR(20) NOT NULL CHECK (source IN (
        'BASELINE', 'SAVE', 'COPY', 'COPY_REPLACE',
        'IMPORT', 'IMPORT_REPLACE', 'RESTORE'
    )),
    source_detail VARCHAR(200),
    lines JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (budget_id, version_no)
);

CREATE INDEX IF NOT EXISTS idx_gl_budget_versions_budget
    ON gl_budget_versions(budget_id, version_no DESC);

-- Upgrade path for budgets saved before history existed: one immutable
-- baseline snapshot of their current lines. Guarded so every boot/schema
-- application is a no-op once the budget has any version.
INSERT INTO gl_budget_versions (
    id, budget_id, version_no, actor, source, source_detail, lines
)
SELECT 'glbv-baseline-' || b.id,
    b.id,
    1,
    COALESCE(b.updated_by, b.created_by),
    'BASELINE',
    'Existing budget baseline',
    COALESCE(
        jsonb_agg(jsonb_build_object(
            'periodKey', bl.period_key,
            'accountId', bl.account_id,
            'amount', bl.amount,
            'code', a.code,
            'name', a.name,
            'accountType', g.account_type
        ) ORDER BY bl.period_key, a.code)
        FILTER (WHERE bl.id IS NOT NULL),
        '[]'::jsonb
    )
FROM gl_budgets b
LEFT JOIN gl_budget_lines bl ON bl.budget_id = b.id
LEFT JOIN gl_accounts a ON a.id = bl.account_id
LEFT JOIN gl_account_groups g ON g.id = a.group_id
WHERE NOT EXISTS (
    SELECT 1 FROM gl_budget_versions v WHERE v.budget_id = b.id
)
GROUP BY b.id, b.updated_by, b.created_by
ON CONFLICT DO NOTHING;

-- Cost-centre allocation for operating-expense budgets. A profile belongs to
-- one fiscal year + branch. Its DEFAULT rules apply to every expense statement
-- group; an optional group-specific override (for example OPERATING_EXPENSE)
-- replaces the default for that group. Percentages are stored in basis points
-- so a profile can prove it totals exactly 100.00% without floating-point
-- ambiguity. This is a management-allocation setting; it never posts a journal
-- or changes the account-level budget lines.
CREATE TABLE IF NOT EXISTS gl_budget_allocation_profiles (
    id VARCHAR(60) PRIMARY KEY,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (fiscal_year_id, branch_id)
);

CREATE INDEX IF NOT EXISTS idx_gl_budget_allocation_profiles_branch
    ON gl_budget_allocation_profiles(branch_id, fiscal_year_id);

CREATE TABLE IF NOT EXISTS gl_budget_allocation_lines (
    id VARCHAR(60) PRIMARY KEY,
    profile_id VARCHAR(60) NOT NULL REFERENCES gl_budget_allocation_profiles(id) ON DELETE CASCADE,
    account_group VARCHAR(50) NOT NULL DEFAULT 'DEFAULT',
    cost_center_id VARCHAR(50) NOT NULL REFERENCES cost_centers(id) ON DELETE RESTRICT,
    percentage_bp INTEGER NOT NULL CHECK (percentage_bp >= 0 AND percentage_bp <= 10000),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (btrim(account_group) <> ''),
    UNIQUE (profile_id, account_group, cost_center_id)
);

CREATE INDEX IF NOT EXISTS idx_gl_budget_allocation_lines_profile
    ON gl_budget_allocation_lines(profile_id, account_group);
CREATE INDEX IF NOT EXISTS idx_gl_budget_allocation_lines_cost_center
    ON gl_budget_allocation_lines(cost_center_id);

CREATE SEQUENCE IF NOT EXISTS gl_journal_no_seq AS BIGINT START WITH 1;

-- Journal identity is non-partitioned so every existing foreign key that names
-- only a journal id can keep its current shape while the ledger rows live in
-- monthly partitions. The trigger at the end of this file keeps it in step.
CREATE TABLE IF NOT EXISTS gl_journals_registry (
    id VARCHAR(50) PRIMARY KEY,
    journal_no VARCHAR(50) UNIQUE NOT NULL,
    journal_date_ad DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS gl_journals (
    id VARCHAR(50) NOT NULL,
    journal_no VARCHAR(50) NOT NULL,
    journal_date_ad DATE NOT NULL,
    journal_date_bs VARCHAR(20),
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    source_type VARCHAR(30) NOT NULL DEFAULT 'MANUAL',
    source_id VARCHAR(100),
    -- Voucher-form metadata. Amounts in gl_journal_lines stay in NPR; the
    -- currency/rate record how a foreign-currency voucher was converted.
    voucher_type VARCHAR(30) NOT NULL DEFAULT 'JOURNAL',
    voucher_class VARCHAR(50),
    reference_no VARCHAR(100),
    reference_date_ad DATE,
    reference_date_bs VARCHAR(20),
    cheque_no VARCHAR(100),
    cheque_date_ad DATE,
    cheque_date_bs VARCHAR(20),
    currency VARCHAR(10) NOT NULL DEFAULT 'NPR',
    exchange_rate NUMERIC(14, 6) NOT NULL DEFAULT 1,
    memo TEXT,
    status VARCHAR(10) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
    reversal_of_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE SET NULL,
    posted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    posted_by VARCHAR(150),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, journal_date_ad),
    UNIQUE (journal_no, journal_date_ad)
) PARTITION BY RANGE (journal_date_ad);

CREATE INDEX IF NOT EXISTS idx_gl_journals_date ON gl_journals(journal_date_ad);
CREATE INDEX IF NOT EXISTS idx_gl_journals_branch ON gl_journals(branch_id, journal_date_ad);
CREATE INDEX IF NOT EXISTS idx_gl_journals_period ON gl_journals(period_id, journal_date_ad);
CREATE INDEX IF NOT EXISTS idx_gl_journals_source ON gl_journals(source_type, source_id, journal_date_ad);
CREATE INDEX IF NOT EXISTS idx_gl_journals_reversal_of ON gl_journals(reversal_of_id, journal_date_ad);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS voucher_type VARCHAR(30) NOT NULL DEFAULT 'JOURNAL';
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS voucher_class VARCHAR(50);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS reference_no VARCHAR(100);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS reference_date_ad DATE;
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS reference_date_bs VARCHAR(20);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS cheque_no VARCHAR(100);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS cheque_date_ad DATE;
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS cheque_date_bs VARCHAR(20);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS journal_date_bs VARCHAR(20);
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS currency VARCHAR(10) NOT NULL DEFAULT 'NPR';
ALTER TABLE gl_journals ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(14, 6) NOT NULL DEFAULT 1;

-- The business time zone is a setting only until the ledger has rows. Business
-- dates are anchored to the zone they were posted in (bs_day_records maps one
-- AD day to one BS day), so moving the zone mid-ledger would make the same
-- instant resolve to two different business dates. The service refuses the
-- update with a 409; this trigger is the database's own refusal. It is declared
-- here, after gl_journals exists, so its EXISTS() always resolves.
CREATE OR REPLACE FUNCTION enforce_company_business_time_zone_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.business_time_zone IS DISTINCT FROM OLD.business_time_zone
     AND EXISTS (SELECT 1 FROM gl_journals) THEN
    RAISE EXCEPTION
      'company_profile.business_time_zone cannot change once business transactions exist: business dates are anchored to the zone the ledger was posted in'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_company_business_time_zone_immutable ON company_profile;
CREATE TRIGGER trg_company_business_time_zone_immutable
  BEFORE UPDATE ON company_profile
  FOR EACH ROW
  EXECUTE FUNCTION enforce_company_business_time_zone_immutable();
-- Every Opening Balances register owns one active journal per branch. The
-- original, its reversal and its replacement all remain POSTED for the audit
-- trail, so a unique index on gl_journals itself cannot express "active": a
-- replacement would collide with the original it already reversed. The slot
-- table is that durable guard; the journal index below is lookup-only. A
-- re-save reverses the slot's prior journal and points the same slot at the
-- replacement in one transaction.
CREATE TABLE IF NOT EXISTS gl_opening_balance_slots (
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    source_key VARCHAR(30) NOT NULL CHECK (source_key IN ('gl', 'customer', 'stock', 'vendor')),
    fiscal_year_id VARCHAR(50) NOT NULL,
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE CASCADE,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (branch_id, source_key, fiscal_year_id),
    UNIQUE (journal_id),
    CONSTRAINT gl_opening_balance_slots_fiscal_year_fkey
      FOREIGN KEY (fiscal_year_id) REFERENCES fiscal_years(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_gl_journals_opening_balance
  ON gl_journals(branch_id, journal_date_ad, source_id)
  WHERE source_type = 'OPENING_BALANCE';

CREATE TABLE IF NOT EXISTS gl_journal_line_registry (
    id VARCHAR(60) PRIMARY KEY,
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE CASCADE,
    line_no INT NOT NULL,
    journal_date_ad DATE NOT NULL,
    UNIQUE (journal_id, line_no)
);

CREATE TABLE IF NOT EXISTS gl_journal_lines (
    id VARCHAR(60) NOT NULL,
    journal_id VARCHAR(50) NOT NULL,
    journal_date_ad DATE NOT NULL,
    journal_date_bs VARCHAR(20) NOT NULL,
    line_no INT NOT NULL,
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    cost_center_id VARCHAR(50) REFERENCES cost_centers(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    debit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    memo TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT gl_journal_lines_one_sided CHECK (
        debit >= 0 AND credit >= 0 AND
        ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
    ),
    PRIMARY KEY (id, journal_date_ad),
    UNIQUE (journal_id, line_no, journal_date_ad),
    FOREIGN KEY (journal_id, journal_date_ad)
      REFERENCES gl_journals(id, journal_date_ad) ON DELETE CASCADE
) PARTITION BY RANGE (journal_date_ad);

CREATE INDEX IF NOT EXISTS idx_gl_journal_lines_account ON gl_journal_lines(account_id, branch_id, journal_date_ad);
CREATE INDEX IF NOT EXISTS idx_gl_journal_lines_journal ON gl_journal_lines(journal_id, journal_date_ad);
ALTER TABLE gl_journal_lines ADD COLUMN IF NOT EXISTS cost_center_id VARCHAR(50) REFERENCES cost_centers(id) ON DELETE RESTRICT;
ALTER TABLE gl_journal_lines ADD COLUMN IF NOT EXISTS journal_date_bs VARCHAR(20);
DO $$
BEGIN
  -- Existing installs: inherit the header's already-resolved BS half. The
  -- one-time backfill is allowed through the append-only guard.
  PERFORM set_config('inventory.allow_ledger_purge', 'on', true);
  EXECUTE $backfill$
    UPDATE gl_journal_lines l
       SET journal_date_bs = j.journal_date_bs
      FROM gl_journals j
     WHERE j.id = l.journal_id
       AND l.journal_date_bs IS NULL
  $backfill$;
END $$;
ALTER TABLE gl_journal_lines ALTER COLUMN journal_date_bs SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_gl_journal_lines_cost_center ON gl_journal_lines(cost_center_id);

-- ==========================================
-- 34f. Immutable year-end balance snapshots
-- ==========================================
-- Closing a year zeroes income and expense accounts, so the pre-close result
-- cannot be reconstructed from the ledger afterwards. The close writes this
-- bounded, immutable snapshot in the same transaction: one row per branch and
-- account, with the trial balance through the year end, the closing journal's
-- effect and the resulting balance. Year-end reporting reads these rows rather
-- than rescanning every journal back to the beginning of time.
CREATE TABLE IF NOT EXISTS fiscal_year_balances (
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    account_code VARCHAR(30) NOT NULL,
    account_name VARCHAR(150) NOT NULL,
    account_type VARCHAR(20) NOT NULL,
    opening_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    period_debit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    period_credit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    pre_close_debit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    pre_close_credit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    pre_close_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    close_debit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    close_credit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    post_close_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    closed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (fiscal_year_id, branch_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_fiscal_year_balances_account
    ON fiscal_year_balances(fiscal_year_id, account_code, branch_id);

CREATE TABLE IF NOT EXISTS gl_subledger_entries (
    id VARCHAR(60) NOT NULL,
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE CASCADE,
    journal_line_id VARCHAR(60) NOT NULL REFERENCES gl_journal_line_registry(id) ON DELETE CASCADE,
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    -- The book this row belongs to. Declared here for a fresh install; the
    -- ALTER below adopts rows written before the master existed.
    subledger_id VARCHAR(50) REFERENCES gl_subledgers(id) ON DELETE RESTRICT,
    subledger_type VARCHAR(30) NOT NULL CHECK (subledger_type IN (
        'CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'LENDER', 'INVENTORY', 'FIXED_ASSET', 'BANK', 'CASH', 'TAX', 'INTER_BRANCH'
    )),
    party_id VARCHAR(100),
    party_name VARCHAR(200),
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    entry_date_ad DATE NOT NULL,
    entry_date_bs VARCHAR(20),
    debit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT gl_subledger_entries_one_sided CHECK (
        debit >= 0 AND credit >= 0 AND
        ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
    ),
    -- SCALE-3: the ledger's third table is RANGE-partitioned by its own posting
    -- date, so a one-month or closed-year read prunes to the months it names
    -- instead of scanning every subledger entry ever written. The partition key
    -- has to be part of the primary key; `id` stays unique within its month,
    -- which is all a posted row is ever looked up by (the document is reached
    -- through `journal_id`).
    PRIMARY KEY (id, entry_date_ad)
) PARTITION BY RANGE (entry_date_ad);

-- Safety net, exactly like the two journal parents: an undated or out-of-range
-- insert must never fail the posting. `npm run check:partitions` fails the
-- command while this child holds rows, because pruning cannot help those.
CREATE TABLE IF NOT EXISTS gl_subledger_entries_default PARTITION OF gl_subledger_entries DEFAULT;

CREATE INDEX IF NOT EXISTS idx_gl_subledger_account_branch ON gl_subledger_entries(account_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_gl_subledger_party ON gl_subledger_entries(subledger_type, party_id);
CREATE INDEX IF NOT EXISTS idx_gl_subledger_journal ON gl_subledger_entries(journal_id);

-- The book each subledger row belongs to. The master names the book; the entry
-- points at it, so a report can read one book directly instead of re-deriving
-- it from the control account and type. The column is nullable only for rows
-- written before the master existed: the backfill below adopts those, and the
-- posting path resolves the book for every new row.
ALTER TABLE gl_subledger_entries
    ADD COLUMN IF NOT EXISTS subledger_id VARCHAR(50) REFERENCES gl_subledgers(id) ON DELETE RESTRICT;
ALTER TABLE gl_subledger_entries ADD COLUMN IF NOT EXISTS entry_date_bs VARCHAR(20);

CREATE INDEX IF NOT EXISTS idx_gl_subledger_book ON gl_subledger_entries(subledger_id);
-- The book ledger pages `ORDER BY entry_date_ad DESC, id DESC`; the index carries
-- both columns so a keyset page needs no sort.
CREATE INDEX IF NOT EXISTS idx_gl_subledger_date_page ON gl_subledger_entries(entry_date_ad DESC, id DESC);

DO $$
BEGIN
  -- Schema maintenance may adopt legacy rows into their general book. This
  -- local flag is the only bypass the append-only trigger accepts; it resets
  -- at the end of this block, so no application session inherits it.
  PERFORM set_config('inventory.allow_ledger_purge', 'on', true);
  UPDATE gl_subledger_entries e
  SET subledger_id = s.id
  FROM gl_subledgers s
  WHERE e.subledger_id IS NULL
    AND s.main_account_id = e.account_id
    AND s.subledger_type = e.subledger_type
    AND s.party_id IS NULL;
  PERFORM set_config('inventory.allow_ledger_purge', 'off', true);
END $$;

-- ============================================================================
-- 34. Daily cash close — one counted close per branch and business day
-- ============================================================================
-- The close is a snapshot of the posted cash/bank lines: opening carries the
-- signed balance before the day, cash-in and cash-out are that day's gross
-- debits and credits, and expected closing is opening + in - out (which is
-- also the cash book's closing and the balance sheet's cash-and-bank total for
-- the same branch and date). The variance is the only entered figure.
-- Reopening keeps the row and its last count for the audit trail; closing it
-- again updates that same row rather than creating a second close.
CREATE TABLE IF NOT EXISTS daily_cash_closes (
    id VARCHAR(50) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    business_date_ad DATE NOT NULL,
    business_date_bs VARCHAR(20),
    opening_cash NUMERIC(14, 2) NOT NULL DEFAULT 0,
    cash_in NUMERIC(14, 2) NOT NULL DEFAULT 0,
    cash_out NUMERIC(14, 2) NOT NULL DEFAULT 0,
    expected_closing NUMERIC(14, 2) NOT NULL DEFAULT 0,
    counted_closing NUMERIC(14, 2) NOT NULL DEFAULT 0,
    variance NUMERIC(14, 2) NOT NULL DEFAULT 0,
    narration TEXT,
    status VARCHAR(10) NOT NULL DEFAULT 'CLOSED' CHECK (status IN ('CLOSED', 'OPEN')),
    closed_by VARCHAR(150),
    closed_at TIMESTAMP WITH TIME ZONE,
    reopened_by VARCHAR(150),
    reopened_at TIMESTAMP WITH TIME ZONE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT daily_cash_closes_variance_check CHECK (
        variance = counted_closing - expected_closing
    ),
    UNIQUE (branch_id, business_date_ad)
);

CREATE INDEX IF NOT EXISTS idx_daily_cash_closes_date ON daily_cash_closes(business_date_ad, branch_id);
ALTER TABLE daily_cash_closes ADD COLUMN IF NOT EXISTS business_date_bs VARCHAR(20);
ALTER TABLE daily_cash_closes ADD COLUMN IF NOT EXISTS narration TEXT;

-- ============================================================================
-- 34b. Cash, bank and wallet custody reconciliation
-- `bank_statement_lines` stores imported statement facts for a bank account or
-- a wallet clearing account. Bank lines match one posted bank-ledger line;
-- provider lines match the settlement row they paid. `amount` is signed from
-- the statement's perspective (positive = money in), and fingerprint
-- uniqueness makes re-importing the same statement idempotent. Reconciliation
-- is company-wide: branch remains a posting dimension on journal lines.
-- ============================================================================
-- ACC-3: one row per settlement allocation from a wallet receipt to a bank
-- deposit. A receipt can settle partially over several rows; gross_amount is
-- the portion of the receipt cleared now, and net_amount must equal gross-fee.
CREATE TABLE IF NOT EXISTS payment_settlements (
    id VARCHAR(60) PRIMARY KEY,
    settlement_number VARCHAR(100) UNIQUE NOT NULL,
    customer_payment_id VARCHAR(50) NOT NULL REFERENCES customer_payments(id) ON DELETE RESTRICT,
    wallet_account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    bank_account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    settlement_date_ad DATE NOT NULL,
    settlement_date_bs VARCHAR(20) NOT NULL,
    gross_amount NUMERIC(14, 2) NOT NULL CHECK (gross_amount > 0),
    fee_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
    net_amount NUMERIC(14, 2) NOT NULL CHECK (net_amount > 0),
    provider_reference VARCHAR(200),
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
    reversal_journal_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    reversed_at TIMESTAMP WITH TIME ZONE,
    reversed_by VARCHAR(150),
    reversal_reason TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT payment_settlements_net_check CHECK (net_amount = gross_amount - fee_amount)
);

CREATE INDEX IF NOT EXISTS idx_payment_settlements_payment
    ON payment_settlements(customer_payment_id);
CREATE INDEX IF NOT EXISTS idx_payment_settlements_wallet_date
    ON payment_settlements(wallet_account_id, settlement_date_ad);
CREATE INDEX IF NOT EXISTS idx_payment_settlements_bank_date
    ON payment_settlements(bank_account_id, settlement_date_ad);

CREATE TABLE IF NOT EXISTS bank_statement_lines (
    id VARCHAR(60) PRIMARY KEY,
    bank_account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    statement_date DATE NOT NULL,
    statement_date_bs VARCHAR(20) NOT NULL,
    description VARCHAR(300) NOT NULL,
    reference VARCHAR(150),
    amount NUMERIC(14, 2) NOT NULL,
    import_batch_id VARCHAR(60) NOT NULL,
    import_source VARCHAR(10) NOT NULL CHECK (import_source IN ('CSV', 'OFX')),
    fingerprint VARCHAR(64) NOT NULL,
    matched_journal_line_id VARCHAR(60) REFERENCES gl_journal_line_registry(id) ON DELETE RESTRICT,
    -- Wallet/provider statements match the settlement row they paid, so the
    -- imported net deposit and the settlement net can be compared directly.
    matched_settlement_id VARCHAR(60) REFERENCES payment_settlements(id) ON DELETE RESTRICT,
    matched_at TIMESTAMP WITH TIME ZONE,
    matched_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT bank_statement_lines_amount_check CHECK (amount <> 0),
    UNIQUE (bank_account_id, fingerprint)
);

-- Upgrade the original branch-scoped shape. A statement belongs to the bank
-- account, so retaining branch_id would let the same statement be imported
-- once per branch and split one real bank statement into several sessions.
-- The local install had no statement rows when this correction shipped; an
-- install with rows must review them before applying because the account-level
-- uniqueness and session uniqueness intentionally merge branch duplicates.
DROP INDEX IF EXISTS idx_bank_statement_lines_scope;
ALTER TABLE bank_statement_lines DROP COLUMN IF EXISTS branch_id;

ALTER TABLE bank_statement_lines
    ADD COLUMN IF NOT EXISTS statement_date_bs VARCHAR(20) NOT NULL DEFAULT 'BS not seeded';
ALTER TABLE bank_statement_lines ALTER COLUMN statement_date_bs DROP DEFAULT;
UPDATE bank_statement_lines s SET statement_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE b.ad_date = s.statement_date AND s.statement_date_bs = 'BS not seeded';

CREATE INDEX IF NOT EXISTS idx_bank_statement_lines_scope
    ON bank_statement_lines(bank_account_id, statement_date);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_statement_lines_journal_line
    ON bank_statement_lines(matched_journal_line_id)
    WHERE matched_journal_line_id IS NOT NULL;
ALTER TABLE bank_statement_lines
    ADD COLUMN IF NOT EXISTS matched_settlement_id VARCHAR(60) REFERENCES payment_settlements(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_statement_lines_settlement
    ON bank_statement_lines(matched_settlement_id)
    WHERE matched_settlement_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bank_reconciliation_sessions (
    id VARCHAR(60) PRIMARY KEY,
    bank_account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    period_start_bs VARCHAR(20) NOT NULL,
    period_end_bs VARCHAR(20) NOT NULL,
    opening_statement_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
    closing_statement_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
    status VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LOCKED')),
    locked_at TIMESTAMP WITH TIME ZONE,
    locked_by VARCHAR(150),
    reopened_at TIMESTAMP WITH TIME ZONE,
    reopened_by VARCHAR(150),
    reopen_reason TEXT,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT bank_reconciliation_sessions_period_check CHECK (period_start <= period_end),
    UNIQUE (bank_account_id, period_start, period_end)
);

-- Existing installs may still have the old branch-aware unique constraint.
-- Drop it before removing the column; the account/period unique constraint is
-- added after the column is gone so re-running this section stays idempotent.
DO $$
DECLARE constraint_name text;
BEGIN
    FOR constraint_name IN
        SELECT con.conname
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE rel.relname = 'bank_reconciliation_sessions'
          AND con.contype = 'u'
          AND pg_get_constraintdef(con.oid) LIKE '%branch_id%'
    LOOP
        EXECUTE format('ALTER TABLE bank_reconciliation_sessions DROP CONSTRAINT %I', constraint_name);
    END LOOP;
END $$;
DROP INDEX IF EXISTS idx_bank_reconciliation_sessions_scope;
ALTER TABLE bank_reconciliation_sessions DROP COLUMN IF EXISTS branch_id;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'bank_reconciliation_sessions_account_period_key'
          AND conrelid = 'bank_reconciliation_sessions'::regclass
    ) THEN
        ALTER TABLE bank_reconciliation_sessions
            ADD CONSTRAINT bank_reconciliation_sessions_account_period_key
            UNIQUE (bank_account_id, period_start, period_end);
    END IF;
END $$;

ALTER TABLE bank_reconciliation_sessions
    ADD COLUMN IF NOT EXISTS period_start_bs VARCHAR(20) NOT NULL DEFAULT 'BS not seeded';
ALTER TABLE bank_reconciliation_sessions
    ADD COLUMN IF NOT EXISTS period_end_bs VARCHAR(20) NOT NULL DEFAULT 'BS not seeded';
ALTER TABLE bank_reconciliation_sessions ALTER COLUMN period_start_bs DROP DEFAULT;
ALTER TABLE bank_reconciliation_sessions ALTER COLUMN period_end_bs DROP DEFAULT;
UPDATE bank_reconciliation_sessions s SET period_start_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE b.ad_date = s.period_start AND s.period_start_bs = 'BS not seeded';
UPDATE bank_reconciliation_sessions s SET period_end_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE b.ad_date = s.period_end AND s.period_end_bs = 'BS not seeded';

CREATE INDEX IF NOT EXISTS idx_bank_reconciliation_sessions_scope
    ON bank_reconciliation_sessions(bank_account_id, period_start, period_end);

-- ============================================================================
-- 34c. Recurring journals — a branch-owned template with formula-driven lines
-- and a durable per-template/per-date run record. The run record is the
-- idempotency key: a second request for the same due date returns the first
-- journal instead of posting again. Generated journals go through the normal
-- balanced-journal service, so closed periods and branch scope behave exactly
-- like a manual voucher.
-- ============================================================================
CREATE TABLE IF NOT EXISTS gl_recurring_templates (
    id VARCHAR(60) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    description TEXT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    frequency VARCHAR(10) NOT NULL CHECK (frequency IN ('MONTHLY', 'QUARTERLY', 'YEARLY')),
    start_date_ad DATE NOT NULL,
    end_date_ad DATE,
    next_run_date DATE NOT NULL,
    last_run_date DATE,
    last_journal_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE SET NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT gl_recurring_templates_date_order CHECK (
        end_date_ad IS NULL OR end_date_ad >= start_date_ad
    )
);

CREATE INDEX IF NOT EXISTS idx_gl_recurring_templates_due
    ON gl_recurring_templates(active, next_run_date, branch_id);

CREATE TABLE IF NOT EXISTS gl_recurring_template_lines (
    id VARCHAR(60) PRIMARY KEY,
    template_id VARCHAR(60) NOT NULL REFERENCES gl_recurring_templates(id) ON DELETE CASCADE,
    line_no INTEGER NOT NULL CHECK (line_no > 0),
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    side VARCHAR(6) NOT NULL CHECK (side IN ('DEBIT', 'CREDIT')),
    amount_formula VARCHAR(200) NOT NULL,
    memo VARCHAR(300),
    party_id VARCHAR(100),
    party_name VARCHAR(200),
    cost_center_id VARCHAR(50) REFERENCES cost_centers(id) ON DELETE RESTRICT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (template_id, line_no)
);

CREATE INDEX IF NOT EXISTS idx_gl_recurring_template_lines_template
    ON gl_recurring_template_lines(template_id, line_no);

CREATE TABLE IF NOT EXISTS gl_recurring_runs (
    id VARCHAR(60) PRIMARY KEY,
    template_id VARCHAR(60) NOT NULL REFERENCES gl_recurring_templates(id) ON DELETE CASCADE,
    run_date DATE NOT NULL,
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    generated_by VARCHAR(150),
    generated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (template_id, run_date)
);

CREATE INDEX IF NOT EXISTS idx_gl_recurring_runs_template
    ON gl_recurring_runs(template_id, run_date DESC);

-- ============================================================================
-- 34d. Month-end close checklist — company-wide, ordered tasks per period.
-- The templates are the default checklist every period starts with; each
-- period owns its status/owner/note/evidence rows, so the state survives a
-- refresh and every update can be audited independently. `LOCK_PERIOD` is
-- optional because the close action itself marks it done; the other four are
-- required and gate the close unless an explicit override reason is supplied.
-- ============================================================================
CREATE TABLE IF NOT EXISTS gl_close_task_templates (
    id VARCHAR(60) PRIMARY KEY,
    code VARCHAR(40) UNIQUE NOT NULL,
    title VARCHAR(200) NOT NULL,
    description TEXT,
    required BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 100,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS gl_close_checklist_items (
    id VARCHAR(60) PRIMARY KEY,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE CASCADE,
    task_code VARCHAR(40) NOT NULL,
    title VARCHAR(200) NOT NULL,
    required BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 100,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'IN_PROGRESS', 'DONE', 'NOT_APPLICABLE')),
    owner VARCHAR(150),
    note TEXT,
    evidence_url VARCHAR(500),
    completed_at TIMESTAMP WITH TIME ZONE,
    completed_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (period_id, task_code)
);

CREATE INDEX IF NOT EXISTS idx_gl_close_checklist_items_period
    ON gl_close_checklist_items(period_id, sort_order, task_code);

-- ============================================================================
-- 34e. Forward cash-flow manual inputs — branch-owned adjustments against a
-- dated forecast. The amount is stored as a safe arithmetic formula (evaluated
-- by the same parser as recurring journals); no amount column can drift from
-- the formula. The BS half is derived from bs_day_records on write, and the
-- forecast excludes a row whose date falls in a CLOSED accounting period.
-- ============================================================================
CREATE TABLE IF NOT EXISTS gl_cash_flow_manual_inputs (
    id VARCHAR(60) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    expected_date_ad DATE NOT NULL,
    expected_date_bs VARCHAR(20) NOT NULL,
    direction VARCHAR(7) NOT NULL CHECK (direction IN ('INFLOW', 'OUTFLOW')),
    amount_formula VARCHAR(200) NOT NULL,
    description VARCHAR(300) NOT NULL,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gl_cash_flow_manual_inputs_scope
    ON gl_cash_flow_manual_inputs(branch_id, expected_date_ad);

INSERT INTO gl_close_task_templates (id, code, title, description, required, sort_order)
VALUES
    ('glct-bank-reconcile', 'BANK_RECONCILE', 'Reconcile bank statements',
     'Import each bank statement and match it to the company book for the period.', TRUE, 10),
    ('glct-post-depreciation', 'POST_DEPRECIATION', 'Post depreciation',
     'Run the fixed-asset depreciation posting for the period.', TRUE, 20),
    ('glct-review-aging', 'REVIEW_AGING', 'Review AR / AP aging',
     'Review receivables and payables and explain material overdue balances.', TRUE, 30),
    ('glct-accrue-expenses', 'ACCRUE_EXPENSES', 'Accrue expenses',
     'Post known expenses that belong to the period but are not yet invoiced.', TRUE, 40),
    ('glct-inventory-reconcile', 'INVENTORY_RECONCILE', 'Reconcile inventory valuation',
     'Confirm the stock register valuation equals the INVENTORY control and explain every difference before close.', TRUE, 45),
    ('glct-psp-reconcile', 'PSP_RECONCILE', 'Reconcile provider settlements',
     'Match eSewa, Khalti and Nepal Pay settlements to the wallet clearing ledger and explain every unresolved receipt or statement line before close.', TRUE, 46),
    ('glct-lock-period', 'LOCK_PERIOD', 'Lock period',
     'Mark the period locked after the checklist is complete.', FALSE, 50)
ON CONFLICT (code) DO NOTHING;

-- ============================================================================
-- 35. Payroll — employee master, posted runs and their per-employee lines
-- ============================================================================
-- Payroll deliberately stores no salary calculation: the run's amounts are
-- entered or imported. The ledger side is the generic subledger above — every
-- run line writes EMPLOYEE party rows against salary payable, TDS, SSF,
-- advances and loans, so the employee ledger is a read of the same ledger, not
-- a parallel balance table.
CREATE TABLE IF NOT EXISTS employees (
    id VARCHAR(50) PRIMARY KEY,
    employee_code VARCHAR(50) UNIQUE NOT NULL,
    name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    user_id VARCHAR(50) REFERENCES users(id) ON DELETE SET NULL,
    department VARCHAR(120),
    department_id VARCHAR(50),
    default_cost_center_id VARCHAR(50) REFERENCES cost_centers(id) ON DELETE RESTRICT,
    designation VARCHAR(120),
    designation_id VARCHAR(50),
    workstation_id VARCHAR(50),
    pan_number VARCHAR(50),
    ssf_number VARCHAR(50),
    bank_account VARCHAR(80),
    bank_name VARCHAR(150),
    employment_type VARCHAR(30),
    joining_date_ad DATE,
    date_of_birth_ad DATE,
    contract_expiry_ad DATE,
    probation_end_ad DATE,
    reporting_manager_id VARCHAR(50) REFERENCES employees(id) ON DELETE SET NULL,
    separation_date_ad DATE,
    designation_code VARCHAR(30),
    work_station VARCHAR(150),
    address TEXT,
    personal_contact VARCHAR(30),
    emergency_contact_person VARCHAR(150),
    emergency_contact_number VARCHAR(30),
    internal_email VARCHAR(150),
    personal_email VARCHAR(150),
    father_name VARCHAR(200),
    grandfather_name VARCHAR(200),
    permanent_address TEXT,
    local_address TEXT,
    emergency_contact_address TEXT,
    emergency_contact_relation VARCHAR(80),
    blood_group VARCHAR(10),
    medical_conditions VARCHAR(300),
    medical_details TEXT,
    accident_details TEXT,
    case_details TEXT,
    declaration_date_ad DATE,
    declaration_name VARCHAR(200),
    profile_photo TEXT,
    monthly_salary NUMERIC(12, 2),
    ssf_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    tds_applicable BOOLEAN NOT NULL DEFAULT TRUE,
    anonymised_at TIMESTAMP WITH TIME ZONE,
    anonymised_by VARCHAR(150),
    purged_at TIMESTAMP WITH TIME ZONE,
    purged_by VARCHAR(150),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_employees_branch ON employees(branch_id, is_active);
CREATE INDEX IF NOT EXISTS idx_employees_name ON employees(lower(name));

-- HR master fields supplied by the business's Employee Master Sheet. Master
-- dates stay AD-only: joining/DOB/contract dates predate the seeded BS span, so
-- requiring a derived BS value would reject valid history.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_name VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS employment_type VARCHAR(30);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS joining_date_ad DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS date_of_birth_ad DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS contract_expiry_ad DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS probation_end_ad DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS reporting_manager_id VARCHAR(50)
  REFERENCES employees(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_employees_reporting_manager
  ON employees(reporting_manager_id) WHERE reporting_manager_id IS NOT NULL;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS separation_date_ad DATE;
CREATE INDEX IF NOT EXISTS idx_employees_probation_end
  ON employees(probation_end_ad) WHERE probation_end_ad IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_employees_branch_separation ON employees(branch_id, separation_date_ad);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS designation_code VARCHAR(30);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS work_station VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS personal_contact VARCHAR(30);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact_person VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact_number VARCHAR(30);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS internal_email VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS personal_email VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS monthly_salary NUMERIC(12, 2);
-- Self-service profile photo: a client-resized square JPEG data URL (<= 150 KB),
-- written only by the employee's own PUT and never by the HR master forms.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS profile_photo TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS ssf_eligible BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS tds_applicable BOOLEAN NOT NULL DEFAULT TRUE;
-- Post-exit retention (migration 0104): anonymisation and purge marks.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS anonymised_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS anonymised_by VARCHAR(150);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS purged_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS purged_by VARCHAR(150);
CREATE INDEX IF NOT EXISTS idx_employees_retention_separation
  ON employees(separation_date_ad)
  WHERE is_active = FALSE;
-- F1 Employee Profile scalar answers (the repeating blocks are the four
-- hr_employee_* tables below). Master dates stay AD-only, like the other
-- employee dates; the declaration date is the form's own signature date.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS father_name VARCHAR(200);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS grandfather_name VARCHAR(200);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS permanent_address TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS local_address TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact_address TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact_relation VARCHAR(80);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS blood_group VARCHAR(10);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS medical_conditions VARCHAR(300);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS medical_details TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS accident_details TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS case_details TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS declaration_date_ad DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS declaration_name VARCHAR(200);
-- ESS link: one login account maps to at most one employee. The partial unique
-- index is what makes the link one-to-one; ON DELETE SET NULL keeps the
-- employee record (and payroll history) when a login is removed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE employees ADD COLUMN IF NOT EXISTS user_id VARCHAR(50);
CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_user_id ON employees(user_id) WHERE user_id IS NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'employees_user_id_fkey'
      AND conrelid = 'employees'::regclass
  ) THEN
    ALTER TABLE employees ADD CONSTRAINT employees_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM employees WHERE monthly_salary < 0) THEN
    ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_monthly_salary_non_negative;
    ALTER TABLE employees ADD CONSTRAINT employees_monthly_salary_non_negative
      CHECK (monthly_salary IS NULL OR monthly_salary >= 0);
  END IF;
END $$;

-- Employee branch-transfer history. Each move is kept as an immutable event so
-- HR can see where a person worked without reading the audit log. Branch names
-- are snapshotted: renaming a branch later must not rewrite history. The branch
-- ids deliberately have no foreign key for the same reason; only the employee
-- cascade removes a row.
CREATE TABLE IF NOT EXISTS hr_employee_branch_transfers (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    from_branch_id VARCHAR(50) NOT NULL,
    from_branch_name VARCHAR(150) NOT NULL,
    to_branch_id VARCHAR(50) NOT NULL,
    to_branch_name VARCHAR(150) NOT NULL,
    transferred_by VARCHAR(150),
    effective_date_ad DATE,
    effective_date_bs VARCHAR(20),
    reason VARCHAR(500),
    status VARCHAR(20) NOT NULL DEFAULT 'APPROVED',
    approved_by VARCHAR(150),
    approved_at TIMESTAMP WITH TIME ZONE,
    decision_note VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS effective_date_ad DATE;
ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS effective_date_bs VARCHAR(20);
ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS reason VARCHAR(500);
-- Existing rows predate approval and already represent completed moves.
ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'APPROVED';
ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS approved_by VARCHAR(150);
ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE hr_employee_branch_transfers
  ADD COLUMN IF NOT EXISTS decision_note VARCHAR(500);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'hr_employee_branch_transfers_status_check'
  ) THEN
    ALTER TABLE hr_employee_branch_transfers
      ADD CONSTRAINT hr_employee_branch_transfers_status_check
      CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_hr_employee_branch_transfers_employee
  ON hr_employee_branch_transfers(employee_id, created_at DESC);

-- The organisation catalogue is deliberately label-only: employees keep
-- their text department/designation/work-station values, so renaming or
-- retiring a master never rewrites a historical payroll row.
CREATE TABLE IF NOT EXISTS hr_org_masters (
    id VARCHAR(50) PRIMARY KEY,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('DEPARTMENT', 'DESIGNATION', 'WORK_STATION')),
    name VARCHAR(120) NOT NULL,
    code VARCHAR(30),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_hr_org_masters_kind ON hr_org_masters(kind, is_active, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_org_masters_kind_name ON hr_org_masters(kind, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_org_masters_kind_code ON hr_org_masters(kind, lower(code)) WHERE code IS NOT NULL;

-- Employees keep the catalogue text they were saved with (payroll history and
-- printed documents read it), and now also point at the catalogue row itself,
-- so renaming a department/designation/work station keeps its employees
-- attached. `ON DELETE SET NULL`: deleting a master leaves the historical text
-- intact and only drops the link.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS department_id VARCHAR(50)
  REFERENCES hr_org_masters(id) ON DELETE SET NULL;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS designation_id VARCHAR(50)
  REFERENCES hr_org_masters(id) ON DELETE SET NULL;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS workstation_id VARCHAR(50)
  REFERENCES hr_org_masters(id) ON DELETE SET NULL;

-- A fresh install declares the three master links in the CREATE TABLE block
-- above, so the ADD COLUMN statements are no-ops and would not attach their
-- foreign keys. Attach the same constraints explicitly; existing databases
-- already carry them and skip this block.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'employees_department_id_fkey'
      AND conrelid = 'employees'::regclass
  ) THEN
    ALTER TABLE employees ADD CONSTRAINT employees_department_id_fkey
      FOREIGN KEY (department_id) REFERENCES hr_org_masters(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'employees_designation_id_fkey'
      AND conrelid = 'employees'::regclass
  ) THEN
    ALTER TABLE employees ADD CONSTRAINT employees_designation_id_fkey
      FOREIGN KEY (designation_id) REFERENCES hr_org_masters(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'employees_workstation_id_fkey'
      AND conrelid = 'employees'::regclass
  ) THEN
    ALTER TABLE employees ADD CONSTRAINT employees_workstation_id_fkey
      FOREIGN KEY (workstation_id) REFERENCES hr_org_masters(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_employees_department_master
  ON employees(department_id) WHERE department_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_employees_designation_master
  ON employees(designation_id) WHERE designation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_employees_workstation_master
  ON employees(workstation_id) WHERE workstation_id IS NOT NULL;

-- Backfill existing rows from the text they already store. Only gaps are
-- filled, so re-applying the schema never undoes a newer link (or a rename).
UPDATE employees e
SET department_id = (
  SELECT m.id FROM hr_org_masters m
  WHERE m.kind = 'DEPARTMENT'
    AND lower(btrim(m.name)) = lower(btrim(e.department))
  ORDER BY m.id
  LIMIT 1
)
WHERE e.department_id IS NULL AND e.department IS NOT NULL;

UPDATE employees e
SET designation_id = (
  SELECT m.id FROM hr_org_masters m
  WHERE m.kind = 'DESIGNATION'
    AND (
      lower(btrim(m.name)) = lower(btrim(e.designation))
      OR (
        m.code IS NOT NULL AND e.designation_code IS NOT NULL
        AND lower(btrim(m.code)) = lower(btrim(e.designation_code))
      )
    )
  ORDER BY (lower(btrim(m.name)) = lower(btrim(e.designation))) DESC, m.id
  LIMIT 1
)
WHERE e.designation_id IS NULL AND (e.designation IS NOT NULL OR e.designation_code IS NOT NULL);

UPDATE employees e
SET workstation_id = (
  SELECT m.id FROM hr_org_masters m
  WHERE m.kind = 'WORK_STATION'
    AND lower(btrim(m.name)) = lower(btrim(e.work_station))
  ORDER BY m.id
  LIMIT 1
)
WHERE e.workstation_id IS NULL AND e.work_station IS NOT NULL;

-- The refactored HR organisation model (Corporate Designations, Salary Slabs &
-- Job Descriptions v2). hr_org_masters stays the single catalogue identity;
-- these tables describe it without widening every row with empty columns:
--   * hr_salary_grades     - the G1-G10 band and its three appraisal steps;
--   * hr_designation_profiles - grade, solid/dotted reporting line, scope, JD;
--   * hr_department_profiles  - department head post and mandate;
--   * hr_org_clusters / hr_branch_plan - the 4 regional clusters and the 24
--     branch operating plan. The branch plan is reference data and does NOT
--     create operational branches; `branch_id` maps a plan row to a live
--     branch when one exists.
-- Reporting lines point at designations, never at employees, so a post with no
-- holder remains on the org chart as a vacancy instead of disappearing.
CREATE TABLE IF NOT EXISTS hr_salary_grades (
    grade VARCHAR(5) PRIMARY KEY,
    career_band VARCHAR(40) NOT NULL,
    role_tier TEXT NOT NULL,
    min_salary INTEGER NOT NULL CHECK (min_salary >= 0),
    step1_salary INTEGER NOT NULL,
    step2_salary INTEGER NOT NULL,
    step3_salary INTEGER NOT NULL,
    max_salary INTEGER NOT NULL CHECK (max_salary >= min_salary),
    band_spread NUMERIC(8, 4),
    promotion_rule TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (min_salary <= step1_salary AND step1_salary <= step2_salary
      AND step2_salary <= step3_salary AND step3_salary <= max_salary)
);

CREATE TABLE IF NOT EXISTS hr_designation_profiles (
    master_id VARCHAR(50) PRIMARY KEY REFERENCES hr_org_masters(id) ON DELETE CASCADE,
    department_master_id VARCHAR(50) REFERENCES hr_org_masters(id) ON DELETE SET NULL,
    grade VARCHAR(5) REFERENCES hr_salary_grades(grade) ON DELETE SET NULL,
    reports_to_master_id VARCHAR(50) REFERENCES hr_org_masters(id) ON DELETE SET NULL,
    -- Used when the line leaves the company (Board, Audit Committee) or is dotted.
    reports_to_label VARCHAR(120),
    dotted_line_to VARCHAR(120),
    branch_scope VARCHAR(80),
    system_role VARCHAR(40),
    responsibilities TEXT,
    phase VARCHAR(20),
    role_status VARCHAR(30),
    change_note VARCHAR(400),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE hr_designation_profiles
  ADD COLUMN IF NOT EXISTS department_master_id VARCHAR(50)
  REFERENCES hr_org_masters(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_hr_designation_profiles_reports_to
  ON hr_designation_profiles(reports_to_master_id) WHERE reports_to_master_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hr_designation_profiles_grade
  ON hr_designation_profiles(grade) WHERE grade IS NOT NULL;

CREATE TABLE IF NOT EXISTS hr_department_profiles (
    master_id VARCHAR(50) PRIMARY KEY REFERENCES hr_org_masters(id) ON DELETE CASCADE,
    head_designation_master_id VARCHAR(50) REFERENCES hr_org_masters(id) ON DELETE SET NULL,
    mandate TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS hr_org_clusters (
    id VARCHAR(20) PRIMARY KEY,
    name VARCHAR(80) NOT NULL UNIQUE,
    hub VARCHAR(80) NOT NULL,
    province VARCHAR(40),
    notes TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS hr_branch_plan (
    code VARCHAR(10) PRIMARY KEY,
    name VARCHAR(80) NOT NULL UNIQUE,
    cluster_id VARCHAR(20) NOT NULL REFERENCES hr_org_clusters(id) ON DELETE RESTRICT,
    cluster_hub VARCHAR(80) NOT NULL,
    province VARCHAR(40),
    tier VARCHAR(40) NOT NULL,
    head_designation VARCHAR(80) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    notes TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_hr_branch_plan_cluster ON hr_branch_plan(cluster_id, code);

-- Employee document vault. The bytes live in this same database so a document
-- and its metadata commit or roll back together; the size ceiling is enforced
-- here as well as in the upload handler. `storage_key` is a generated id, never
-- derived from the employee or the uploaded name, so it carries no PII.
CREATE TABLE IF NOT EXISTS hr_employee_documents (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    doc_type VARCHAR(40) NOT NULL,
    original_name VARCHAR(200) NOT NULL,
    mime_type VARCHAR(120) NOT NULL,
    byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5242880),
    storage_key VARCHAR(80) NOT NULL UNIQUE,
    expires_on_ad DATE,
    notes VARCHAR(500),
    content BYTEA NOT NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    uploaded_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_hr_employee_documents_employee
  ON hr_employee_documents(employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_employee_documents_expiry
  ON hr_employee_documents(expires_on_ad) WHERE expires_on_ad IS NOT NULL;

-- F1 Employee Profile repeating blocks. The scalar answers (father/grandfather,
-- permanent/local address, emergency address/relation, blood group, medical,
-- accident/case, declaration) live on employees; these four tables hold the
-- form's repeating sections. Rows cascade with their employee and are scoped
-- through employee_id, so branch custody stays on the employee row and is not
-- duplicated here. sort_order preserves the order the form was filled in; the
-- server assigns it, so two rows can never claim the same position.
CREATE TABLE IF NOT EXISTS hr_employee_family_members (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 1,
    name VARCHAR(200) NOT NULL,
    age INTEGER CHECK (age IS NULL OR (age >= 0 AND age <= 150)),
    occupation VARCHAR(150),
    relation VARCHAR(80),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_family_employee
  ON hr_employee_family_members(employee_id, sort_order);

CREATE TABLE IF NOT EXISTS hr_employee_experience (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 1,
    organization VARCHAR(200) NOT NULL,
    from_ad DATE,
    to_ad DATE,
    designation VARCHAR(150),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (from_ad IS NULL OR to_ad IS NULL OR to_ad >= from_ad)
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_experience_employee
  ON hr_employee_experience(employee_id, sort_order);

CREATE TABLE IF NOT EXISTS hr_employee_qualifications (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 1,
    exam_passed VARCHAR(200) NOT NULL,
    board_university VARCHAR(200),
    percentage NUMERIC(5, 2) CHECK (percentage IS NULL OR (percentage >= 0 AND percentage <= 100)),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_qualifications_employee
  ON hr_employee_qualifications(employee_id, sort_order);

CREATE TABLE IF NOT EXISTS hr_employee_references (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 1,
    name VARCHAR(200) NOT NULL,
    organization VARCHAR(200),
    contact VARCHAR(120),
    relation VARCHAR(80),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_references_employee
  ON hr_employee_references(employee_id, sort_order);

-- Phase 4 recruitment. A requisition is branch custody; candidates inherit
-- that branch from their requisition and interviews/offers inherit it from the
-- candidate, so a stale branch claim cannot drift onto a child row. Dates are
-- transactional and therefore keep the AD/BS pair. Resume bytes live with the
-- candidate row (bounded in the schema as well as the upload handler); the
-- columns are all-or-none so a half-uploaded resume cannot look complete.
CREATE TABLE IF NOT EXISTS hr_recruitment_requisitions (
    id VARCHAR(60) PRIMARY KEY,
    requisition_no VARCHAR(50) UNIQUE NOT NULL,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    title VARCHAR(150) NOT NULL,
    department VARCHAR(120),
    designation VARCHAR(120),
    employment_type VARCHAR(30),
    openings INTEGER NOT NULL DEFAULT 1 CHECK (openings >= 1 AND openings <= 999),
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
      CHECK (status IN ('DRAFT', 'OPEN', 'ON_HOLD', 'CLOSED')),
    opened_on_ad DATE,
    opened_on_bs VARCHAR(20),
    closes_on_ad DATE,
    closes_on_bs VARCHAR(20),
    description VARCHAR(2000),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (closes_on_ad IS NULL OR opened_on_ad IS NULL OR closes_on_ad >= opened_on_ad)
);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_requisitions_branch_status
  ON hr_recruitment_requisitions(branch_id, status, opened_on_ad DESC);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_requisitions_opened
  ON hr_recruitment_requisitions(opened_on_ad DESC) WHERE opened_on_ad IS NOT NULL;

CREATE TABLE IF NOT EXISTS hr_recruitment_candidates (
    id VARCHAR(60) PRIMARY KEY,
    candidate_no VARCHAR(50) UNIQUE NOT NULL,
    requisition_id VARCHAR(60) NOT NULL REFERENCES hr_recruitment_requisitions(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    name VARCHAR(200) NOT NULL,
    email VARCHAR(150),
    phone VARCHAR(30),
    source VARCHAR(80),
    current_employer VARCHAR(150),
    status VARCHAR(20) NOT NULL DEFAULT 'NEW'
      CHECK (status IN ('NEW', 'SCREENING', 'INTERVIEW', 'OFFER', 'HIRED', 'REJECTED', 'WITHDRAWN')),
    notes VARCHAR(1000),
    resume_file_name VARCHAR(200),
    resume_mime_type VARCHAR(120),
    resume_byte_size INTEGER CHECK (resume_byte_size > 0 AND resume_byte_size <= 5242880),
    resume_content BYTEA,
    resume_uploaded_at TIMESTAMP WITH TIME ZONE,
    hired_employee_id VARCHAR(50) UNIQUE REFERENCES employees(id) ON DELETE SET NULL,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (
      (resume_file_name IS NULL AND resume_mime_type IS NULL AND resume_byte_size IS NULL AND resume_content IS NULL AND resume_uploaded_at IS NULL)
      OR
      (resume_file_name IS NOT NULL AND resume_mime_type IS NOT NULL AND resume_byte_size IS NOT NULL AND resume_content IS NOT NULL AND resume_uploaded_at IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_candidates_branch_status
  ON hr_recruitment_candidates(branch_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_candidates_requisition
  ON hr_recruitment_candidates(requisition_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_recruitment_candidates_requisition_email
  ON hr_recruitment_candidates(requisition_id, lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS hr_recruitment_interviews (
    id VARCHAR(60) PRIMARY KEY,
    candidate_id VARCHAR(60) NOT NULL REFERENCES hr_recruitment_candidates(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    round_name VARCHAR(60) NOT NULL,
    scheduled_on_ad DATE NOT NULL,
    scheduled_on_bs VARCHAR(20),
    interviewer VARCHAR(150),
    mode VARCHAR(20) NOT NULL DEFAULT 'VIDEO' CHECK (mode IN ('IN_PERSON', 'PHONE', 'VIDEO')),
    status VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED'
      CHECK (status IN ('SCHEDULED', 'COMPLETED', 'CANCELLED')),
    rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
    notes VARCHAR(1000),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_interviews_candidate
  ON hr_recruitment_interviews(candidate_id, scheduled_on_ad DESC);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_interviews_branch_date
  ON hr_recruitment_interviews(branch_id, scheduled_on_ad DESC);

CREATE TABLE IF NOT EXISTS hr_recruitment_offers (
    id VARCHAR(60) PRIMARY KEY,
    offer_no VARCHAR(50) UNIQUE NOT NULL,
    candidate_id VARCHAR(60) UNIQUE NOT NULL REFERENCES hr_recruitment_candidates(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    position_title VARCHAR(150) NOT NULL,
    monthly_salary NUMERIC(12, 2) NOT NULL DEFAULT 0
      CHECK (monthly_salary >= 0 AND monthly_salary <= 100000000),
    start_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20),
    offered_on_ad DATE NOT NULL,
    offered_on_bs VARCHAR(20),
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
      CHECK (status IN ('DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'WITHDRAWN')),
    responded_on_ad DATE,
    notes VARCHAR(1000),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_recruitment_offers_branch_status
  ON hr_recruitment_offers(branch_id, status, offered_on_ad DESC);

-- Phase 4 performance. A review cycle is branch custody: goals and 360
-- feedback inherit their branch from the cycle and never take a branch claim
-- from the browser. Sign-off is the lock boundary; the controller refuses
-- every cycle, goal and feedback write once signed_off_at is set.
CREATE TABLE IF NOT EXISTS hr_review_cycles (
    id VARCHAR(60) PRIMARY KEY,
    cycle_no VARCHAR(50) UNIQUE NOT NULL,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    name VARCHAR(150) NOT NULL,
    period_start_ad DATE NOT NULL,
    period_start_bs VARCHAR(20),
    period_end_ad DATE NOT NULL,
    period_end_bs VARCHAR(20),
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
      CHECK (status IN ('DRAFT', 'OPEN', 'SIGNED_OFF')),
    instructions VARCHAR(2000),
    signed_off_by VARCHAR(150),
    signed_off_at TIMESTAMP WITH TIME ZONE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (period_end_ad >= period_start_ad)
);
CREATE INDEX IF NOT EXISTS idx_hr_review_cycles_branch_status
  ON hr_review_cycles(branch_id, status, period_start_ad DESC);

CREATE TABLE IF NOT EXISTS hr_goals (
    id VARCHAR(60) PRIMARY KEY,
    goal_no VARCHAR(50) UNIQUE NOT NULL,
    cycle_id VARCHAR(60) NOT NULL REFERENCES hr_review_cycles(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    title VARCHAR(200) NOT NULL,
    description VARCHAR(1000),
    weight NUMERIC(5, 2) NOT NULL DEFAULT 100
      CHECK (weight > 0 AND weight <= 100),
    target_value VARCHAR(200),
    achievement VARCHAR(500),
    status VARCHAR(20) NOT NULL DEFAULT 'NOT_STARTED'
      CHECK (status IN ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
    self_rating NUMERIC(3, 2) CHECK (self_rating IS NULL OR (self_rating >= 1 AND self_rating <= 5)),
    manager_rating NUMERIC(3, 2) CHECK (manager_rating IS NULL OR (manager_rating >= 1 AND manager_rating <= 5)),
    final_rating NUMERIC(3, 2) CHECK (final_rating IS NULL OR (final_rating >= 1 AND final_rating <= 5)),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_goals_branch_employee
  ON hr_goals(branch_id, employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_goals_cycle
  ON hr_goals(cycle_id, employee_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_goals_cycle_employee_title
  ON hr_goals(cycle_id, employee_id, lower(title));

CREATE TABLE IF NOT EXISTS hr_review_feedback (
    id VARCHAR(60) PRIMARY KEY,
    cycle_id VARCHAR(60) NOT NULL REFERENCES hr_review_cycles(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    reviewer_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    relationship VARCHAR(20) NOT NULL
      CHECK (relationship IN ('SELF', 'MANAGER', 'PEER', 'REPORT')),
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    strengths VARCHAR(1000),
    improvements VARCHAR(1000),
    comments VARCHAR(2000),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    submitted_by VARCHAR(150),
    submitted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (cycle_id, employee_id, reviewer_employee_id),
    CHECK ((relationship = 'SELF' AND employee_id = reviewer_employee_id) OR (relationship <> 'SELF' AND employee_id <> reviewer_employee_id))
);
CREATE INDEX IF NOT EXISTS idx_hr_review_feedback_branch_employee
  ON hr_review_feedback(branch_id, employee_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_hr_review_feedback_cycle
  ON hr_review_feedback(cycle_id, employee_id, submitted_at DESC);

-- Phase 4 onboarding/offboarding. The checklist is branch custody derived
-- from the employee; items never carry a branch claim of their own. Asset and
-- account items point at the real fixed-asset and user records and completing
-- them reconciles that record inside the same transaction. The header is the
-- lock boundary: completed checklists refuse every later write.
CREATE TABLE IF NOT EXISTS hr_lifecycle_checklists (
    id VARCHAR(60) PRIMARY KEY,
    checklist_no VARCHAR(50) UNIQUE NOT NULL,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    checklist_type VARCHAR(20) NOT NULL
      CHECK (checklist_type IN ('ONBOARDING', 'OFFBOARDING')),
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
      CHECK (status IN ('DRAFT', 'OPEN', 'COMPLETED')),
    effective_date_ad DATE NOT NULL,
    effective_date_bs VARCHAR(20),
    notes VARCHAR(2000),
    completed_by VARCHAR(150),
    completed_at TIMESTAMP WITH TIME ZONE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_lifecycle_checklists_branch_status
  ON hr_lifecycle_checklists(branch_id, checklist_type, status, effective_date_ad DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_lifecycle_checklists_active_employee
  ON hr_lifecycle_checklists(employee_id, checklist_type)
  WHERE status <> 'COMPLETED';

CREATE TABLE IF NOT EXISTS hr_lifecycle_checklist_items (
    id VARCHAR(60) PRIMARY KEY,
    checklist_id VARCHAR(60) NOT NULL REFERENCES hr_lifecycle_checklists(id) ON DELETE CASCADE,
    category VARCHAR(20) NOT NULL
      CHECK (category IN ('DOCUMENT', 'ASSET', 'ACCOUNT', 'ACCESS', 'OTHER')),
    title VARCHAR(200) NOT NULL,
    description VARCHAR(1000),
    required BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
      CHECK (status IN ('PENDING', 'DONE')),
    action VARCHAR(30) NOT NULL DEFAULT 'NONE'
      CHECK (action IN ('NONE', 'ISSUE_ASSET', 'RETURN_ASSET', 'ACTIVATE_ACCOUNT', 'DEACTIVATE_ACCOUNT')),
    asset_id VARCHAR(60) REFERENCES fixed_assets(id) ON DELETE SET NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    completed_by VARCHAR(150),
    completed_at TIMESTAMP WITH TIME ZONE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK ((category = 'ASSET' AND action IN ('ISSUE_ASSET', 'RETURN_ASSET') AND asset_id IS NOT NULL) OR (category = 'ACCOUNT' AND action IN ('ACTIVATE_ACCOUNT', 'DEACTIVATE_ACCOUNT') AND asset_id IS NULL) OR (category NOT IN ('ASSET', 'ACCOUNT') AND action = 'NONE' AND asset_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_lifecycle_items_checklist
  ON hr_lifecycle_checklist_items(checklist_id, sort_order, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_lifecycle_items_asset
  ON hr_lifecycle_checklist_items(checklist_id, asset_id)
  WHERE asset_id IS NOT NULL;
-- One account reconciliation per checklist. Multiple assets are allowed:
-- each asset is already unique per checklist through ux_hr_lifecycle_items_asset,
-- and an offboarding checklist generates one RETURN_ASSET item per assigned asset.
DROP INDEX IF EXISTS ux_hr_lifecycle_items_action;
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_lifecycle_items_action
  ON hr_lifecycle_checklist_items(checklist_id, action)
  WHERE action IN ('ACTIVATE_ACCOUNT', 'DEACTIVATE_ACCOUNT');

-- Attendance foundation. Shifts and leave types are company-wide catalogues;
-- holidays and attendance rows are branch custody. An attendance row is keyed
-- by employee + date, so a CSV re-import updates the same day instead of
-- creating duplicate punches. The AD date is authoritative; its BS display is
-- stored beside it for the register and payroll extract.
CREATE TABLE IF NOT EXISTS hr_shifts (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) NOT NULL,
    name VARCHAR(120) NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    grace_minutes INTEGER NOT NULL DEFAULT 0 CHECK (grace_minutes >= 0 AND grace_minutes <= 240),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_shifts_code ON hr_shifts(lower(code));
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_shifts_name ON hr_shifts(lower(name));

CREATE TABLE IF NOT EXISTS hr_leave_types (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) NOT NULL,
    name VARCHAR(120) NOT NULL,
    annual_quota_days NUMERIC(5, 1) NOT NULL DEFAULT 0 CHECK (annual_quota_days >= 0 AND annual_quota_days <= 366),
    is_paid BOOLEAN NOT NULL DEFAULT TRUE,
    accrual_method VARCHAR(10) NOT NULL DEFAULT 'ANNUAL' CHECK (accrual_method IN ('ANNUAL', 'MONTHLY')),
    accrual_days_per_month NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (accrual_days_per_month >= 0 AND accrual_days_per_month <= 31),
    carry_forward_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    max_carry_forward_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (max_carry_forward_days >= 0 AND max_carry_forward_days <= 366),
    carry_forward_expiry_month INTEGER CHECK (carry_forward_expiry_month IS NULL OR (carry_forward_expiry_month BETWEEN 1 AND 12)),
    half_day_allowed BOOLEAN NOT NULL DEFAULT FALSE,
    working_days_only BOOLEAN NOT NULL DEFAULT FALSE,
    is_comp_off BOOLEAN NOT NULL DEFAULT FALSE,
    encashable BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_leave_types_code ON hr_leave_types(lower(code));
CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_leave_types_name ON hr_leave_types(lower(name));

CREATE TABLE IF NOT EXISTS hr_holidays (
    id VARCHAR(50) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    holiday_date_ad DATE NOT NULL,
    holiday_date_bs VARCHAR(20),
    name VARCHAR(120) NOT NULL,
    is_paid BOOLEAN NOT NULL DEFAULT TRUE,
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (branch_id, holiday_date_ad)
);
CREATE INDEX IF NOT EXISTS idx_hr_holidays_branch_date
  ON hr_holidays(branch_id, holiday_date_ad DESC);

CREATE TABLE IF NOT EXISTS hr_attendance (
    id VARCHAR(50) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    attendance_date_ad DATE NOT NULL,
    attendance_date_bs VARCHAR(20),
    shift_id VARCHAR(50) REFERENCES hr_shifts(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY', 'HOLIDAY', 'WEEKEND')),
    check_in_time TIME,
    check_out_time TIME,
    overtime_hours NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (overtime_hours >= 0 AND overtime_hours <= 24),
    notes VARCHAR(500),
    source VARCHAR(10) NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL', 'IMPORT')),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    recorded_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (employee_id, attendance_date_ad)
);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_branch_date
  ON hr_attendance(branch_id, attendance_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_employee_date
  ON hr_attendance(employee_id, attendance_date_ad DESC);

CREATE TABLE IF NOT EXISTS hr_attendance_regularizations (
    id VARCHAR(60) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    attendance_date_ad DATE NOT NULL,
    attendance_date_bs VARCHAR(20),
    requested_status VARCHAR(20) NOT NULL CHECK (requested_status IN ('PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY', 'HOLIDAY', 'WEEKEND')),
    requested_shift_id VARCHAR(50) REFERENCES hr_shifts(id) ON DELETE SET NULL,
    requested_check_in_time TIME,
    requested_check_out_time TIME,
    requested_overtime_hours NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (requested_overtime_hours >= 0 AND requested_overtime_hours <= 24),
    reason VARCHAR(500) NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by VARCHAR(150),
    reviewed_at TIMESTAMP WITH TIME ZONE,
    review_notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT hr_attendance_regularizations_review_shape
      CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_regularizations_branch
  ON hr_attendance_regularizations(branch_id, status, attendance_date_ad DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_attendance_regularizations_pending
  ON hr_attendance_regularizations(employee_id, attendance_date_ad)
  WHERE status = 'PENDING';

-- Leave ledger. A balance row is one employee + leave type + calendar year.
-- Usage is DERIVED from APPROVED requests, so rejecting or cancelling a request
-- returns the days without a second write that could drift out of step.
-- Entitlement and adjustment are the only stored numbers.
CREATE TABLE IF NOT EXISTS hr_leave_balances (
    id VARCHAR(50) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    leave_type_id VARCHAR(50) NOT NULL REFERENCES hr_leave_types(id) ON DELETE RESTRICT,
    balance_year INTEGER NOT NULL CHECK (balance_year BETWEEN 2000 AND 2100),
    entitlement_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (entitlement_days >= 0 AND entitlement_days <= 366),
    adjustment_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (adjustment_days >= -366 AND adjustment_days <= 366),
    accrued_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (accrued_days >= 0 AND accrued_days <= 366),
    carried_forward_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (carried_forward_days >= 0 AND carried_forward_days <= 366),
    carry_forward_expiry_date DATE,
    carry_forward_expiry_date_bs VARCHAR(20),
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (employee_id, leave_type_id, balance_year)
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_balances_branch_year
  ON hr_leave_balances(branch_id, balance_year DESC);
CREATE INDEX IF NOT EXISTS idx_hr_leave_balances_employee_year
  ON hr_leave_balances(employee_id, balance_year DESC);

CREATE TABLE IF NOT EXISTS hr_leave_requests (
    id VARCHAR(50) PRIMARY KEY,
    request_no VARCHAR(50) UNIQUE NOT NULL,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    leave_type_id VARCHAR(50) NOT NULL REFERENCES hr_leave_types(id) ON DELETE RESTRICT,
    start_date_ad DATE NOT NULL,
    end_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20),
    end_date_bs VARCHAR(20),
    days_count NUMERIC(6, 2) NOT NULL CHECK (days_count > 0 AND days_count <= 366),
    start_half_day BOOLEAN NOT NULL DEFAULT FALSE,
    end_half_day BOOLEAN NOT NULL DEFAULT FALSE,
    reason VARCHAR(500),
    status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
    decided_by VARCHAR(150),
    decided_at TIMESTAMP WITH TIME ZONE,
    decision_note VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (end_date_ad >= start_date_ad)
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_requests_branch_status
  ON hr_leave_requests(branch_id, status, start_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_hr_leave_requests_employee_dates
  ON hr_leave_requests(employee_id, start_date_ad DESC, end_date_ad DESC);

CREATE TABLE IF NOT EXISTS hr_leave_encashments (
    id VARCHAR(50) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    leave_type_id VARCHAR(50) NOT NULL REFERENCES hr_leave_types(id) ON DELETE RESTRICT,
    encash_year INTEGER NOT NULL CHECK (encash_year BETWEEN 2000 AND 2100),
    days NUMERIC(6, 2) NOT NULL CHECK (days > 0 AND days <= 366),
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_encashments_branch_year
  ON hr_leave_encashments(branch_id, encash_year DESC);
CREATE INDEX IF NOT EXISTS idx_hr_leave_encashments_employee_year
  ON hr_leave_encashments(employee_id, encash_year DESC);

CREATE TABLE IF NOT EXISTS hr_leave_delegations (
    id VARCHAR(50) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    delegator_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    delegate_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    start_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20),
    end_date_ad DATE NOT NULL,
    end_date_bs VARCHAR(20),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CHECK (end_date_ad >= start_date_ad),
    CHECK (delegator_employee_id <> delegate_employee_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_delegations_branch_delegate
  ON hr_leave_delegations(branch_id, delegate_employee_id, is_active);

-- Phase 2 payroll structure. A structure is effective-dated: a newer row
-- supersedes an older one from its effective_from, while history is retained so
-- payroll for an earlier period can resolve the structure in force then. The
-- monthly amounts live in hr_salary_components (BASIC/HRA by default); the
-- header carries the run inputs that are not a monthly amount.
CREATE TABLE IF NOT EXISTS hr_employee_salary (
    id VARCHAR(50) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    effective_from DATE NOT NULL,
    ssf_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    tds_applicable BOOLEAN NOT NULL DEFAULT TRUE,
    overtime_rate NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (overtime_rate >= 0 AND overtime_rate <= 100000),
    tds_monthly NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (tds_monthly >= 0 AND tds_monthly <= 10000000),
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (employee_id, effective_from)
);
ALTER TABLE hr_employee_salary
  ADD COLUMN IF NOT EXISTS tds_applicable BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS idx_hr_employee_salary_branch_effective
  ON hr_employee_salary(branch_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS idx_hr_employee_salary_employee_effective
  ON hr_employee_salary(employee_id, effective_from DESC);

CREATE TABLE IF NOT EXISTS hr_salary_components (
    id VARCHAR(60) PRIMARY KEY,
    salary_id VARCHAR(50) NOT NULL REFERENCES hr_employee_salary(id) ON DELETE CASCADE,
    component_code VARCHAR(30) NOT NULL,
    component_name VARCHAR(120) NOT NULL,
    kind VARCHAR(24) NOT NULL DEFAULT 'EARNING' CHECK (kind IN ('EARNING', 'DEDUCTION', 'EMPLOYER_CONTRIBUTION')),
    amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0 AND amount <= 100000000),
    is_taxable BOOLEAN NOT NULL DEFAULT TRUE,
    is_ssf_applicable BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (salary_id, component_code)
);
CREATE INDEX IF NOT EXISTS idx_hr_salary_components_salary
  ON hr_salary_components(salary_id, sort_order);

-- Phase 2 statutory deductions. A configuration is versioned by fiscal year:
-- one row per fiscal year holds the SSF rates, and its child slabs hold the
-- progressive monthly TDS bands. Payroll resolves the fiscal year from the
-- as-of date, so a new Finance Act is a new year's configuration rather than
-- an edit that rewrites history.
CREATE TABLE IF NOT EXISTS hr_statutory_configs (
    id VARCHAR(50) PRIMARY KEY,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE CASCADE,
    employee_ssf_percent NUMERIC(5, 2) NOT NULL DEFAULT 11 CHECK (employee_ssf_percent >= 0 AND employee_ssf_percent <= 100),
    employer_ssf_percent NUMERIC(5, 2) NOT NULL DEFAULT 20 CHECK (employer_ssf_percent >= 0 AND employer_ssf_percent <= 100),
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (fiscal_year_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_statutory_configs_year
  ON hr_statutory_configs(fiscal_year_id);

CREATE TABLE IF NOT EXISTS hr_tds_slabs (
    id VARCHAR(60) PRIMARY KEY,
    config_id VARCHAR(50) NOT NULL REFERENCES hr_statutory_configs(id) ON DELETE CASCADE,
    slab_order INTEGER NOT NULL CHECK (slab_order >= 1 AND slab_order <= 20),
    lower_bound NUMERIC(14, 2) NOT NULL CHECK (lower_bound >= 0),
    upper_bound NUMERIC(14, 2) CHECK (upper_bound IS NULL OR upper_bound > lower_bound),
    rate_percent NUMERIC(5, 2) NOT NULL CHECK (rate_percent >= 0 AND rate_percent <= 100),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (config_id, slab_order),
    UNIQUE (config_id, lower_bound)
);
CREATE INDEX IF NOT EXISTS idx_hr_tds_slabs_config
  ON hr_tds_slabs(config_id, slab_order);

-- Real Nepal resident-natural-person values for FY 2083/84, expressed as the
-- monthly bands the payroll run applies: 1% to 83,333.33; 10% to 125,000;
-- 20% to 208,333.33; 27% to 333,333.33; 29% above. SSF is 11% employee / 20%
-- employer. The insert is idempotent and never overwrites an operator's edit.
INSERT INTO hr_statutory_configs (
  id, fiscal_year_id, employee_ssf_percent, employer_ssf_percent, notes, is_demo
)
SELECT 'hr-stat-2083-84', f.id, 11, 20,
       'Nepal FY 2083/84 resident natural person; monthly bands; SSF 11% / 20%.', FALSE
FROM fiscal_years f
WHERE f.code = '2083-84'
ON CONFLICT (fiscal_year_id) DO NOTHING;

INSERT INTO hr_tds_slabs (id, config_id, slab_order, lower_bound, upper_bound, rate_percent)
SELECT v.id, c.id, v.slab_order, v.lower_bound, v.upper_bound, v.rate_percent
FROM (VALUES
  ('hr-tds-2083-84-1', 1, 0.00::numeric, 83333.33::numeric, 1.00::numeric),
  ('hr-tds-2083-84-2', 2, 83333.33::numeric, 125000.00::numeric, 10.00::numeric),
  ('hr-tds-2083-84-3', 3, 125000.00::numeric, 208333.33::numeric, 20.00::numeric),
  ('hr-tds-2083-84-4', 4, 208333.33::numeric, 333333.33::numeric, 27.00::numeric),
  ('hr-tds-2083-84-5', 5, 333333.33::numeric, NULL::numeric, 29.00::numeric)
) AS v(id, slab_order, lower_bound, upper_bound, rate_percent)
JOIN fiscal_years f ON f.code = '2083-84'
JOIN hr_statutory_configs c ON c.fiscal_year_id = f.id
WHERE NOT EXISTS (SELECT 1 FROM hr_tds_slabs s WHERE s.config_id = c.id)
ON CONFLICT (config_id, slab_order) DO NOTHING;

-- Period-scoped payroll inputs that are not part of an effective-dated salary
-- structure: one-off incentives, arrears paid this month, and recoveries. The
-- generated draft copies these into the run line; editing this table later
-- must not rewrite an existing run. Branch ownership is derived from the
-- employee, so a transfer cannot leave a second, stale branch claim here.
CREATE TABLE IF NOT EXISTS hr_payroll_adjustments (
    id VARCHAR(60) PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    period_key VARCHAR(7) NOT NULL,
    incentive_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (incentive_amount >= 0 AND incentive_amount <= 100000000),
    arrears_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (arrears_amount >= 0 AND arrears_amount <= 100000000),
    advance_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (advance_amount >= 0 AND advance_amount <= 100000000),
    loan_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (loan_amount >= 0 AND loan_amount <= 100000000),
    notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT hr_payroll_adjustments_period_shape CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    UNIQUE (employee_id, period_key)
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_adjustments_period
  ON hr_payroll_adjustments(period_key, employee_id);

CREATE TABLE IF NOT EXISTS payroll_runs (
    id VARCHAR(50) PRIMARY KEY,
    run_no VARCHAR(50) UNIQUE NOT NULL,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,
    run_date_ad DATE NOT NULL,
    run_date_bs VARCHAR(20),
    gross_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    tds_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    ssf_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    advance_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    loan_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    other_deduction_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    incentive_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    arrears_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    net_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    run_type VARCHAR(20) NOT NULL DEFAULT 'REGULAR' CHECK (run_type IN ('REGULAR', 'OFF_CYCLE')),
    proration_basis VARCHAR(20),
    overtime_multiplier NUMERIC(6, 3),
    overtime_cap_hours NUMERIC(8, 2),
    paid_amount_total NUMERIC(14, 2) NOT NULL DEFAULT 0,
    status VARCHAR(10) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'APPROVED', 'POSTED', 'PAID')),
    journal_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE SET NULL,
    paid_journal_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE SET NULL,
    paid_date_ad DATE,
    paid_date_bs VARCHAR(20),
    payment_method VARCHAR(30),
    posted_by VARCHAR(150),
    prepared_by VARCHAR(150),
    prepared_at TIMESTAMP WITH TIME ZONE,
    approved_by VARCHAR(150),
    approved_at TIMESTAMP WITH TIME ZONE,
    statutory_config_id VARCHAR(50) REFERENCES hr_statutory_configs(id) ON DELETE SET NULL,
    paid_at TIMESTAMP WITH TIME ZONE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT payroll_runs_period_shape CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

CREATE INDEX IF NOT EXISTS idx_payroll_runs_branch_period ON payroll_runs(branch_id, period_key, run_date_ad);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_runs_regular_branch_period
  ON payroll_runs(branch_id, period_key)
  WHERE run_type = 'REGULAR';
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS run_date_bs VARCHAR(20);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS paid_date_bs VARCHAR(20);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS prepared_by VARCHAR(150);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS prepared_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS approved_by VARCHAR(150);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS statutory_config_id VARCHAR(50) REFERENCES hr_statutory_configs(id) ON DELETE SET NULL;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS incentive_total NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS arrears_total NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_status_check;
ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_status_check
  CHECK (status IN ('DRAFT', 'APPROVED', 'POSTED', 'PAID'));

CREATE TABLE IF NOT EXISTS hr_payroll_policies (
  branch_id VARCHAR(50) PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
  proration_basis VARCHAR(20) NOT NULL DEFAULT 'CALENDAR_DAYS'
    CHECK (proration_basis IN ('CALENDAR_DAYS', 'WORKING_DAYS', 'FIXED_30')),
  overtime_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  overtime_multiplier NUMERIC(6, 3) NOT NULL DEFAULT 1
    CHECK (overtime_multiplier >= 0 AND overtime_multiplier <= 10),
  overtime_cap_hours_month NUMERIC(8, 2)
    CHECK (overtime_cap_hours_month IS NULL
      OR (overtime_cap_hours_month >= 0 AND overtime_cap_hours_month <= 744)),
  updated_by VARCHAR(150),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS hr_payroll_schedule_items (
  id VARCHAR(60) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('BONUS', 'ARREARS')),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0 AND amount <= 100000000),
  target_period_key VARCHAR(7) NOT NULL,
  notes VARCHAR(500),
  status VARCHAR(10) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPLIED', 'CANCELLED')),
  applied_run_id VARCHAR(50) REFERENCES payroll_runs(id) ON DELETE SET NULL,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_payroll_schedule_items_period_shape
    CHECK (target_period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT hr_payroll_schedule_items_applied_shape
    CHECK ((status = 'APPLIED' AND applied_run_id IS NOT NULL)
      OR (status <> 'APPLIED' AND applied_run_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_schedule_items_period
  ON hr_payroll_schedule_items(branch_id, target_period_key, status);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_schedule_items_employee
  ON hr_payroll_schedule_items(employee_id, target_period_key);

CREATE TABLE IF NOT EXISTS hr_employee_loans (
  id VARCHAR(60) PRIMARY KEY,
  loan_no VARCHAR(60) NOT NULL UNIQUE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  kind VARCHAR(10) NOT NULL DEFAULT 'LOAN' CHECK (kind IN ('LOAN', 'ADVANCE')),
  principal_amount NUMERIC(14, 2) NOT NULL CHECK (principal_amount > 0 AND principal_amount <= 100000000),
  installment_amount NUMERIC(14, 2) NOT NULL CHECK (installment_amount > 0 AND installment_amount <= 100000000),
  start_period_key VARCHAR(7) NOT NULL
    CHECK (start_period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  remaining_balance NUMERIC(14, 2) NOT NULL
    CHECK (remaining_balance >= 0 AND remaining_balance <= principal_amount),
  status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'CLOSED', 'CANCELLED')),
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_employee_loans_closed_shape
    CHECK ((status = 'CLOSED' AND remaining_balance = 0) OR status <> 'CLOSED')
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_loans_branch_status
  ON hr_employee_loans(branch_id, status, start_period_key);
CREATE INDEX IF NOT EXISTS idx_hr_employee_loans_employee
  ON hr_employee_loans(employee_id, status);

CREATE TABLE IF NOT EXISTS hr_employee_loan_entries (
  id VARCHAR(60) PRIMARY KEY,
  loan_id VARCHAR(60) NOT NULL REFERENCES hr_employee_loans(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  entry_type VARCHAR(15) NOT NULL
    CHECK (entry_type IN ('DISBURSEMENT', 'REPAYMENT', 'ADJUSTMENT')),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0 AND amount <= 100000000),
  period_key VARCHAR(7)
    CHECK (period_key IS NULL OR period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  payroll_run_id VARCHAR(50) REFERENCES payroll_runs(id) ON DELETE SET NULL,
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_loan_entries_loan
  ON hr_employee_loan_entries(loan_id, created_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_employee_loan_entries_run
  ON hr_employee_loan_entries(loan_id, payroll_run_id)
  WHERE entry_type = 'REPAYMENT' AND payroll_run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS hr_final_settlements (
  id VARCHAR(60) PRIMARY KEY,
  settlement_no VARCHAR(60) NOT NULL UNIQUE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  separation_date_ad DATE NOT NULL,
  separation_date_bs VARCHAR(20) NOT NULL,
  joining_date_ad DATE,
  joining_date_bs VARCHAR(20),
  service_years NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (service_years >= 0),
  basic_monthly NUMERIC(14, 2) NOT NULL CHECK (basic_monthly > 0 AND basic_monthly <= 100000000),
  notice_days_required INTEGER NOT NULL DEFAULT 30 CHECK (notice_days_required BETWEEN 0 AND 180),
  notice_days_served INTEGER NOT NULL DEFAULT 0 CHECK (notice_days_served BETWEEN 0 AND 365),
  notice_shortfall_days INTEGER NOT NULL DEFAULT 0 CHECK (notice_shortfall_days >= 0),
  notice_pay_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (notice_pay_amount >= 0),
  leave_encash_days NUMERIC(6, 2) NOT NULL DEFAULT 0 CHECK (leave_encash_days >= 0 AND leave_encash_days <= 366),
  leave_encash_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (leave_encash_amount >= 0),
  gratuity_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (gratuity_amount >= 0),
  other_earnings NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (other_earnings >= 0),
  other_deductions NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (other_deductions >= 0),
  net_settlement NUMERIC(14, 2) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'FINALIZED', 'CANCELLED')),
  notes VARCHAR(500),
  finalized_by VARCHAR(150),
  finalized_at TIMESTAMP WITH TIME ZONE,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_final_settlements_finalized_shape
    CHECK ((status = 'FINALIZED' AND finalized_by IS NOT NULL AND finalized_at IS NOT NULL)
      OR (status <> 'FINALIZED' AND finalized_by IS NULL AND finalized_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_final_settlements_branch
  ON hr_final_settlements(branch_id, status, separation_date_ad DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_final_settlements_employee_live
  ON hr_final_settlements(employee_id)
  WHERE status <> 'CANCELLED';

CREATE TABLE IF NOT EXISTS hr_employee_benefits (
  id VARCHAR(60) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  benefit_type VARCHAR(30) NOT NULL
    CHECK (benefit_type IN ('HEALTH_INSURANCE', 'LIFE_INSURANCE', 'ACCIDENT_INSURANCE', 'PROVIDENT_FUND', 'GRATUITY', 'WELFARE', 'OTHER')),
  plan_name VARCHAR(120) NOT NULL,
  provider VARCHAR(120),
  policy_number VARCHAR(80),
  coverage_amount NUMERIC(14, 2) NOT NULL DEFAULT 0
    CHECK (coverage_amount >= 0 AND coverage_amount <= 100000000),
  employee_contribution NUMERIC(14, 2) NOT NULL DEFAULT 0
    CHECK (employee_contribution >= 0 AND employee_contribution <= 100000000),
  employer_contribution NUMERIC(14, 2) NOT NULL DEFAULT 0
    CHECK (employer_contribution >= 0 AND employer_contribution <= 100000000),
  start_date_ad DATE NOT NULL,
  start_date_bs VARCHAR(20) NOT NULL,
  end_date_ad DATE,
  end_date_bs VARCHAR(20),
  status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'ENDED')),
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  updated_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hr_employee_benefits_dates
    CHECK (end_date_ad IS NULL OR end_date_ad >= start_date_ad),
  CONSTRAINT hr_employee_benefits_ended_shape
    CHECK (status = 'ACTIVE' OR end_date_ad IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_benefits_branch
  ON hr_employee_benefits(branch_id, status, start_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_hr_employee_benefits_employee
  ON hr_employee_benefits(employee_id, status, start_date_ad DESC);

CREATE TABLE IF NOT EXISTS hr_appraisal_pay_actions (
  id VARCHAR(60) PRIMARY KEY,
  cycle_id VARCHAR(60) NOT NULL REFERENCES hr_review_cycles(id) ON DELETE CASCADE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  action_type VARCHAR(30) NOT NULL
    CHECK (action_type IN ('INCREMENT', 'PROMOTION', 'INCREMENT_AND_PROMOTION')),
  appraisal_rating NUMERIC(4, 2)
    CHECK (appraisal_rating IS NULL OR (appraisal_rating >= 1 AND appraisal_rating <= 5)),
  increment_percent NUMERIC(6, 2) NOT NULL DEFAULT 0
    CHECK (increment_percent >= 0 AND increment_percent <= 100),
  effective_from DATE NOT NULL,
  previous_salary_id VARCHAR(50) REFERENCES hr_employee_salary(id) ON DELETE SET NULL,
  new_salary_id VARCHAR(50) REFERENCES hr_employee_salary(id) ON DELETE SET NULL,
  previous_monthly_gross NUMERIC(14, 2)
    CHECK (previous_monthly_gross IS NULL OR (previous_monthly_gross >= 0 AND previous_monthly_gross <= 100000000)),
  new_monthly_gross NUMERIC(14, 2)
    CHECK (new_monthly_gross IS NULL OR (new_monthly_gross >= 0 AND new_monthly_gross <= 100000000)),
  previous_designation VARCHAR(120),
  new_designation VARCHAR(120),
  notes VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(150),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (cycle_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_appraisal_pay_actions_branch
  ON hr_appraisal_pay_actions(branch_id, effective_from DESC);
CREATE INDEX IF NOT EXISTS idx_hr_appraisal_pay_actions_employee
  ON hr_appraisal_pay_actions(employee_id, effective_from DESC);

CREATE TABLE IF NOT EXISTS payroll_run_lines (
    id VARCHAR(60) PRIMARY KEY,
    run_id VARCHAR(50) NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    employee_code VARCHAR(50) NOT NULL,
    employee_name VARCHAR(200) NOT NULL,
    bank_name VARCHAR(150),
    bank_account VARCHAR(80),
    period_key VARCHAR(7) NOT NULL,
    salary_id VARCHAR(50) REFERENCES hr_employee_salary(id) ON DELETE SET NULL,
    basic_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    payable_days NUMERIC(6, 2) NOT NULL DEFAULT 0,
    lop_days NUMERIC(6, 2) NOT NULL DEFAULT 0,
    lop_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0,
    overtime_hours NUMERIC(8, 2) NOT NULL DEFAULT 0,
    overtime_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    incentive_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    arrears_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    gross_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    -- Gross less non-taxable earnings and employee SSF: the TDS base. Null on
    -- rows written before the column existed; the YTD query falls back to
    -- gross less SSF for those.
    taxable_amount NUMERIC(14, 2),
    tds_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    ssf_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    employer_ssf_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    -- The rates the two SSF shares were computed at. A prepared run keeps its
    -- rates even when the statutory configuration is edited afterwards, so the
    -- reporting tie-out can recompute the contribution exactly. Null on rows
    -- written before the columns existed; those fall back to the run's config.
    employee_ssf_percent NUMERIC(5, 2),
    employer_ssf_percent NUMERIC(5, 2),
    advance_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0,
    loan_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0,
    other_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0,
    paid_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    net_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT payroll_run_lines_amounts_non_negative CHECK (
        gross_amount >= 0 AND tds_amount >= 0 AND ssf_amount >= 0 AND
        advance_deduction >= 0 AND loan_deduction >= 0 AND other_deduction >= 0 AND net_amount >= 0
    ),
    CONSTRAINT payroll_run_lines_net_check CHECK (
        net_amount = gross_amount - tds_amount - ssf_amount - advance_deduction
          - loan_deduction - other_deduction
    )
);

CREATE INDEX IF NOT EXISTS idx_payroll_run_lines_run ON payroll_run_lines(run_id);
CREATE INDEX IF NOT EXISTS idx_payroll_run_lines_period ON payroll_run_lines(period_key, employee_id);
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS salary_id VARCHAR(50) REFERENCES hr_employee_salary(id) ON DELETE SET NULL;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS basic_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS payable_days NUMERIC(6, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS lop_days NUMERIC(6, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS lop_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS overtime_hours NUMERIC(8, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS overtime_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS incentive_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS arrears_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS employer_ssf_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
-- Rate snapshot for the SSF shares. Nullable on purpose: existing rows predate
-- it and the reporting tie-out falls back to the run's statutory configuration
-- for them, while a new run keeps the rates it was prepared at.
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS employee_ssf_percent NUMERIC(5, 2);
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS employer_ssf_percent NUMERIC(5, 2);
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS other_deduction NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS taxable_amount NUMERIC(14, 2);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS other_deduction_total NUMERIC(14, 2) NOT NULL DEFAULT 0;

-- Bank details are part of the run-line snapshot, not a live employee read:
-- changing an employee's bank account after preparation must not change a
-- posted bank file or payslip. Existing databases get the columns and a
-- one-time backfill from the employee master; fresh databases already have
-- the columns in the CREATE above and no rows to backfill.
DO $$
DECLARE added_columns BOOLEAN := FALSE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'payroll_run_lines' AND column_name = 'bank_name'
  ) THEN
    ALTER TABLE payroll_run_lines ADD COLUMN bank_name VARCHAR(150);
    added_columns := TRUE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'payroll_run_lines' AND column_name = 'bank_account'
  ) THEN
    ALTER TABLE payroll_run_lines ADD COLUMN bank_account VARCHAR(80);
    added_columns := TRUE;
  END IF;
  IF added_columns THEN
    UPDATE payroll_run_lines l
    SET bank_name = e.bank_name,
        bank_account = e.bank_account
    FROM employees e
    WHERE e.id = l.employee_id;
  END IF;
END $$;

-- ============================================================================
-- v3.0 MIGRATION for databases created with schema v2.x
-- (No-ops on fresh installs where the columns already exist above.)
-- ============================================================================

ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
-- WTY-1 defaults for databases created before the warranty columns existed.
ALTER TABLE products ADD COLUMN IF NOT EXISTS vendor_warranty_months INT NOT NULL DEFAULT 12;
ALTER TABLE products ADD COLUMN IF NOT EXISTS seller_warranty_months INT NOT NULL DEFAULT 12;
ALTER TABLE inventory_stock ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE inventory_stock ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE inventory_stock ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
-- Moving weighted-average cost (accounting). The DO block backfills existing
-- stock from the product cost exactly once, so a legacy database starts the
-- ledger at the same valuation the screens already show. Re-running it is a
-- no-op (the column exists after the first run), so a genuine zero average
-- from a free/received-at-zero purchase is never overwritten on boot.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'inventory_stock' AND column_name = 'average_cost'
  ) THEN
    ALTER TABLE inventory_stock ADD COLUMN average_cost NUMERIC(14, 4) NOT NULL DEFAULT 0;
    UPDATE inventory_stock s
    SET average_cost = COALESCE(p.cost_price, 0)
    FROM products p
    WHERE p.id = s.product_id AND s.average_cost = 0;
  END IF;
END $$;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS purchase_invoice_date_ad DATE;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS purchase_invoice_date_bs VARCHAR(20);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS capitalization_date_ad DATE;
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS placed_in_service_date_ad DATE;
UPDATE fixed_assets SET purchase_invoice_date_ad = acquisition_date_ad WHERE purchase_invoice_date_ad IS NULL;
UPDATE fixed_assets SET purchase_invoice_date_bs = acquisition_date_bs WHERE purchase_invoice_date_bs IS NULL;
UPDATE fixed_assets SET capitalization_date_ad = acquisition_date_ad WHERE capitalization_date_ad IS NULL;
UPDATE fixed_assets SET placed_in_service_date_ad = acquisition_date_ad WHERE placed_in_service_date_ad IS NULL;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS payment_method VARCHAR(30) DEFAULT 'CREDIT';
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS status_override VARCHAR(30);

-- B2: generated search projections for databases created before the trigram
-- search shipped. Fresh installs already declare these columns above, so
-- every statement here is a no-op there. The expression must stay identical
-- to the CREATE TABLE declaration and to the query builders; the trigram
-- indexes below are built on this exact column.
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    lower(
        COALESCE(po_number, '') || ' ' ||
        COALESCE(supplier_name, '') || ' ' ||
        COALESCE(items::text, '')
    )
) STORED;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    lower(
        COALESCE(invoice_number, '') || ' ' ||
        COALESCE(vendor_bill_number, '') || ' ' ||
        COALESCE(supplier_name, '') || ' ' ||
        COALESCE(items::text, '')
    )
) STORED;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    lower(COALESCE(items::text, ''))
) STORED;
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    lower(
        COALESCE(reference_number, '') || ' ' ||
        COALESCE(technician_name, '') || ' ' ||
        COALESCE(work_order_ref, '') || ' ' ||
        COALESCE(reason, '') || ' ' ||
        COALESCE(items::text, '')
    )
) STORED;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    lower(
        COALESCE(return_number, '') || ' ' ||
        COALESCE(original_invoice_number, '') || ' ' ||
        COALESCE(supplier_name, '') || ' ' ||
        COALESCE(items::text, '')
    )
) STORED;
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS search_text TEXT GENERATED ALWAYS AS (
    lower(
        COALESCE(return_number, '') || ' ' ||
        COALESCE(original_invoice_number, '') || ' ' ||
        COALESCE(customer_name, '') || ' ' ||
        COALESCE(items::text, '')
    )
) STORED;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE fiscal_year_opening_stock ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE fiscal_year_opening_stock ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
-- Allow the extended stock-movement event types used by the operational
-- modules (Stock Operations, Damage Disposal, Product Stock-Out). Fresh
-- installs already get the new list from the CREATE TABLE above; this is a
-- no-op rewrite on databases created before the extended set shipped.
--
-- NOTE: every rewrite of this CHECK must be a SUPERSET of the values the app
-- can already have written. `ADD CONSTRAINT ... CHECK` validates existing
-- rows, so an intermediate list that is narrower than a later one aborts the
-- whole file on a database that merely holds such a row — taking the server
-- boot with it, because dbBoot.ts executes this file verbatim on startup.
ALTER TABLE transaction_logs DROP CONSTRAINT IF EXISTS transaction_logs_change_type_check;
ALTER TABLE transaction_logs ADD CONSTRAINT transaction_logs_change_type_check CHECK (
  change_type IN ('INBOUND_PO', 'PURCHASE_INVOICE', 'SALES_INVOICE', 'PURCHASE_RETURN', 'SALES_RETURN',
    'STOCK_ADJUSTMENT', 'MANUAL_ADJUSTMENT',
    'DAMAGE', 'DAMAGE_REVERSED', 'DISPOSAL', 'PHYSICAL_AUDIT_EXCESS', 'PHYSICAL_AUDIT_SHORTAGE', 'PULLOUT',
    'CONSUMABLE_ISSUE', 'CUSTODY_ISSUE', 'CUSTODY_RETURN', 'STOCK_OUT', 'TRANSFER_OUT', 'TRANSFER_IN', 'SALE', 'RETURN',
    'TRANSFER_CANCELLED', 'TRANSFER_RECEIPT_CANCELLED', 'SALES_INVOICE_CANCELLED',
    'PURCHASE_INVOICE_CANCELLED', 'PURCHASE_RETURN_CANCELLED', 'SALES_RETURN_CANCELLED')
);
ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE customer_records ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE customer_device_records ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE customer_device_records ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE customer_device_records ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE customer_device_records ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE customer_device_records ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS audit_data JSONB;
ALTER TABLE bs_day_records ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;

-- v3.1 MIGRATION: Special Hardware Tracking flag on categories
ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_special_tracked BOOLEAN NOT NULL DEFAULT FALSE;

-- ============================================================================
-- v3.2 MIGRATION for databases created before the vendor sub-ledger, damage
-- lifecycle and vendor opening balances shipped.
-- (All no-ops on fresh installs - the CREATE TABLE statements above already
-- declare every column. These exist so an older v3.0/v3.1 database that has
-- NEVER applied the full schema.sql (e.g. only the server's inline schema or
-- an older schema.sql) is brought fully in sync before the server hydrates.)
-- ============================================================================
ALTER TABLE damage_records ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE damage_records ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE damage_records ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE damage_records ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE damage_records ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE vendor_opening_balances ADD COLUMN IF NOT EXISTS source_type VARCHAR(30) NOT NULL DEFAULT 'FISCAL_CLOSE';
ALTER TABLE vendor_opening_balances ADD COLUMN IF NOT EXISTS source_reference VARCHAR(100);
ALTER TABLE vendor_opening_balances ADD COLUMN IF NOT EXISTS posted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE vendor_opening_balances ADD COLUMN IF NOT EXISTS posted_by VARCHAR(150);
ALTER TABLE vendor_opening_balances ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE vendor_opening_balances ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
CREATE INDEX IF NOT EXISTS idx_vendor_payments_fiscal_year ON vendor_payments(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;

-- ============================================================================
-- v3.3 MIGRATION: Returns module (sales_invoices, purchase_returns,
-- sales_returns) + extended ledger change types.
-- (All no-ops on fresh installs - the CREATE TABLE statements above already
-- declare everything. This rewrites the ledger CHECK so databases created
-- before the returns module accept the new change types.)
-- ============================================================================
ALTER TABLE transaction_logs DROP CONSTRAINT IF EXISTS transaction_logs_change_type_check;
ALTER TABLE transaction_logs ADD CONSTRAINT transaction_logs_change_type_check CHECK (
  change_type IN ('INBOUND_PO', 'PURCHASE_INVOICE', 'SALES_INVOICE', 'PURCHASE_RETURN', 'SALES_RETURN',
    'STOCK_ADJUSTMENT', 'MANUAL_ADJUSTMENT',
    'DAMAGE', 'DAMAGE_REVERSED', 'DISPOSAL', 'PHYSICAL_AUDIT_EXCESS', 'PHYSICAL_AUDIT_SHORTAGE', 'PULLOUT',
    'CONSUMABLE_ISSUE', 'CUSTODY_ISSUE', 'CUSTODY_RETURN', 'STOCK_OUT', 'TRANSFER_OUT', 'TRANSFER_IN', 'SALE', 'RETURN',
    'TRANSFER_CANCELLED', 'TRANSFER_RECEIPT_CANCELLED', 'SALES_INVOICE_CANCELLED',
    'PURCHASE_INVOICE_CANCELLED', 'PURCHASE_RETURN_CANCELLED', 'SALES_RETURN_CANCELLED')
);


-- ============================================================================
-- v3.4 MIGRATION: sales-invoice cancel/void path
-- (No-op on fresh installs — the sales_invoices CREATE TABLE above already
-- declares `status` with its CHECK.)
-- ============================================================================
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'CANCELLED'));

-- ============================================================================
-- v3.5 MIGRATION: compensating ledger rows for document cancel/delete
-- (PI delete, PR cancel and SR cancel restore stock but until now wrote no
-- reversing ledger row, so the movement ledger overstated those documents'
-- stock effects forever. Rewrites the ledger CHECK to accept the three
-- compensating change types; no-op on fresh installs via the CREATE TABLE
-- list above.)
-- ============================================================================
ALTER TABLE transaction_logs DROP CONSTRAINT IF EXISTS transaction_logs_change_type_check;
ALTER TABLE transaction_logs ADD CONSTRAINT transaction_logs_change_type_check CHECK (
  change_type IN ('INBOUND_PO', 'PURCHASE_INVOICE', 'SALES_INVOICE', 'PURCHASE_RETURN', 'SALES_RETURN',
    'STOCK_ADJUSTMENT', 'MANUAL_ADJUSTMENT',
    'DAMAGE', 'DAMAGE_REVERSED', 'DISPOSAL', 'PHYSICAL_AUDIT_EXCESS', 'PHYSICAL_AUDIT_SHORTAGE', 'PULLOUT',
    'CONSUMABLE_ISSUE', 'CUSTODY_ISSUE', 'CUSTODY_RETURN', 'STOCK_OUT', 'TRANSFER_OUT', 'TRANSFER_IN', 'SALE', 'RETURN',
    'TRANSFER_CANCELLED', 'TRANSFER_RECEIPT_CANCELLED', 'SALES_INVOICE_CANCELLED',
    'PURCHASE_INVOICE_CANCELLED', 'PURCHASE_RETURN_CANCELLED', 'SALES_RETURN_CANCELLED')
);

-- ============================================================================
-- HIGH-PERFORMANCE INDEXES
-- ============================================================================

-- Branches indexes
CREATE INDEX IF NOT EXISTS idx_branches_code ON branches(code);
CREATE INDEX IF NOT EXISTS idx_branches_active ON branches(active);
CREATE INDEX IF NOT EXISTS idx_branches_demo ON branches(id) WHERE is_demo = TRUE;

-- Users indexes
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_branch ON users(branch_id);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
CREATE INDEX IF NOT EXISTS idx_users_demo ON users(id) WHERE is_demo = TRUE;

-- Suppliers indexes
CREATE INDEX IF NOT EXISTS idx_suppliers_code ON suppliers(supplier_code);
CREATE INDEX IF NOT EXISTS idx_suppliers_pan_vat ON suppliers(pan_vat_number);
CREATE INDEX IF NOT EXISTS idx_suppliers_status ON suppliers(status);
CREATE INDEX IF NOT EXISTS idx_suppliers_demo ON suppliers(id) WHERE is_demo = TRUE;

-- Categories indexes
CREATE INDEX IF NOT EXISTS idx_categories_demo ON categories(id) WHERE is_demo = TRUE;

-- Products indexes
CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);
-- 0082: 'adp001' and 'ADP001' are the same item code. The index expression is
-- the write path's normalisation (trim + upper), so no path can create a twin.
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_sku_normalized ON products (upper(btrim(sku)));
-- 0083: 'CON-1' is the same item code as the generator's 'CON-000001'. Same
-- expression as itemCodeComparisonKey (server/src/services/itemCode.service.ts):
-- trim + upper, plus a purely numeric tail padded back to six digits, so a
-- direct INSERT/UPDATE cannot create the twin the API refuses.
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_item_code_twin ON products ((
  CASE
    WHEN upper(btrim(sku)) ~ '.+-[0-9]{1,5}$'
      THEN regexp_replace(upper(btrim(sku)), '-[0-9]+$', '') || '-' ||
           lpad(substring(upper(btrim(sku)) from '[0-9]+$'), 6, '0')
    ELSE upper(btrim(sku))
  END
));
CREATE INDEX IF NOT EXISTS idx_products_name ON products(name);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_products_group ON products(product_group);

-- Existing databases: the original schema pinned product_group to the three
-- built-in names with an inline CHECK. Swap it for the foreign key above.
-- Both statements are idempotent, so this runs on every boot without effect on
-- a database that already matches (the inline FK is auto-named
-- products_product_group_fkey, so the DO block skips on a fresh install).
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_product_group_check;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'products_product_group_fkey'
      AND conrelid = 'products'::regclass
  ) THEN
    ALTER TABLE products ADD CONSTRAINT products_product_group_fkey
      FOREIGN KEY (product_group) REFERENCES product_groups(name)
      ON UPDATE CASCADE ON DELETE RESTRICT;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);
CREATE INDEX IF NOT EXISTS idx_products_demo ON products(id) WHERE is_demo = TRUE;
-- Mirrors scripts/migrations/0084_products_created_at_index.sql: the catalogue's
-- list order (`created_at DESC, id DESC`) is index-served, so a page of
-- GET /api/products reads no sort.
CREATE INDEX IF NOT EXISTS idx_products_created_at_id ON products (created_at DESC, id DESC);

-- Inventory Stock indexes
CREATE INDEX IF NOT EXISTS idx_stock_product_branch ON inventory_stock(product_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_stock_branch ON inventory_stock(branch_id);
CREATE INDEX IF NOT EXISTS idx_stock_reorder ON inventory_stock(quantity_on_hand, min_reorder_level);
CREATE INDEX IF NOT EXISTS idx_inventory_stock_demo ON inventory_stock(id) WHERE is_demo = TRUE;

-- Same high-update treatment as document_sequence_daily: one row per
-- product × branch is rewritten on every movement, so a tighter autovacuum
-- (0.02 instead of the 0.20 default) keeps dead tuples off the heap and its
-- three indexes. fillfactor 80 lets the updates that touch no indexed column
-- stay on their page (HOT); the dominant `quantity_on_hand` update is covered by
-- idx_stock_reorder and cannot be HOT at any fillfactor. Idempotent; no rewrite.
ALTER TABLE inventory_stock SET (
    fillfactor = 80,
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_analyze_scale_factor = 0.05
);

-- Fixed Assets indexes
CREATE INDEX IF NOT EXISTS idx_fixed_assets_tag ON fixed_assets(tag_number);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_branch ON fixed_assets(branch_id);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_status ON fixed_assets(status);
CREATE INDEX IF NOT EXISTS idx_assets_acquisition_date ON fixed_assets(acquisition_date_ad);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_fiscal_year_id ON fixed_assets(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fixed_assets_purchase_invoice_id ON fixed_assets(purchase_invoice_id) WHERE purchase_invoice_id IS NOT NULL;

-- ASSET-1: the register's stable page for a branch scope (created_at DESC, id DESC).
CREATE INDEX IF NOT EXISTS idx_fixed_assets_page ON fixed_assets(branch_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_invoice_date ON fixed_assets(branch_id, purchase_invoice_date_ad);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_service_date ON fixed_assets(branch_id, placed_in_service_date_ad);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_demo ON fixed_assets(id) WHERE is_demo = TRUE;

-- Purchase Orders indexes
CREATE INDEX IF NOT EXISTS idx_po_number ON purchase_orders(po_number);
CREATE INDEX IF NOT EXISTS idx_po_branch ON purchase_orders(branch_id);
CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(status);
CREATE INDEX IF NOT EXISTS idx_po_date ON purchase_orders(order_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_po_branch_order_date ON purchase_orders(branch_id, order_date_ad);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_fiscal_year_id ON purchase_orders(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_orders_demo ON purchase_orders(id) WHERE is_demo = TRUE;

-- Purchase Invoices indexes
CREATE INDEX IF NOT EXISTS idx_invoices_number ON purchase_invoices(invoice_number);
CREATE INDEX IF NOT EXISTS idx_invoices_branch ON purchase_invoices(branch_id);
CREATE INDEX IF NOT EXISTS idx_invoices_supplier ON purchase_invoices(supplier_id);
CREATE INDEX IF NOT EXISTS idx_invoices_payment_status ON purchase_invoices(payment_status);
CREATE INDEX IF NOT EXISTS idx_invoices_date ON purchase_invoices(invoice_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_pi_branch_invoice_date ON purchase_invoices(branch_id, invoice_date_ad);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_fiscal_year_id ON purchase_invoices(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_demo ON purchase_invoices(id) WHERE is_demo = TRUE;

-- Shipments indexes
CREATE INDEX IF NOT EXISTS idx_shipments_tracking ON shipments(tracking_code);
CREATE INDEX IF NOT EXISTS idx_shipments_source_dest ON shipments(source_branch_id, destination_branch_id);
CREATE INDEX IF NOT EXISTS idx_shipments_status ON shipments(status);
CREATE INDEX IF NOT EXISTS idx_shipments_dispatch_date ON shipments(dispatch_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_shipments_fiscal_year_id ON shipments(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shipments_demo ON shipments(id) WHERE is_demo = TRUE;

-- Stock Operations indexes
CREATE INDEX IF NOT EXISTS idx_stock_ops_ref ON stock_operations(reference_number);
CREATE INDEX IF NOT EXISTS idx_stock_ops_branch ON stock_operations(branch_id);
CREATE INDEX IF NOT EXISTS idx_stock_ops_type ON stock_operations(type);
CREATE INDEX IF NOT EXISTS idx_stock_ops_date ON stock_operations(date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_stock_operations_fiscal_year_id ON stock_operations(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_operations_employee ON stock_operations(employee_id) WHERE employee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_operations_custody_group ON stock_operations(custody_group_id) WHERE custody_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_operations_demo ON stock_operations(id) WHERE is_demo = TRUE;

-- Audit Logs indexes
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp_ad DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_email);
CREATE INDEX IF NOT EXISTS idx_audit_module ON audit_logs(module);
CREATE INDEX IF NOT EXISTS idx_audit_branch ON audit_logs(branch_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_fiscal_year_id ON audit_logs(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_logs_demo ON audit_logs(id) WHERE is_demo = TRUE;
-- Append-only and physically time-ordered: BRIN summarises block ranges, so a
-- date-range scan skips the blocks outside it while the index stays a few pages
-- wide as the table grows. The B-tree above is kept for the ordered audit-trail
-- page — BRIN cannot produce ordering.
CREATE INDEX IF NOT EXISTS idx_audit_timestamp_brin ON audit_logs USING brin (timestamp_ad);

-- Transaction Logs indexes
CREATE INDEX IF NOT EXISTS idx_txn_product ON transaction_logs(product_id);
CREATE INDEX IF NOT EXISTS idx_txn_branch ON transaction_logs(branch_id);
CREATE INDEX IF NOT EXISTS idx_txn_timestamp ON transaction_logs(timestamp_ad DESC);
CREATE INDEX IF NOT EXISTS idx_txn_type ON transaction_logs(change_type);
CREATE INDEX IF NOT EXISTS idx_transaction_logs_fiscal_year_id ON transaction_logs(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transaction_logs_demo ON transaction_logs(id) WHERE is_demo = TRUE;
CREATE INDEX IF NOT EXISTS idx_transaction_logs_recorded ON transaction_logs(recorded_at DESC, id DESC);
-- Same BRIN treatment as audit_logs: time-ordered inserts, range-bounded reads,
-- and the B-tree on the same column kept for the ordered listing.
CREATE INDEX IF NOT EXISTS idx_txn_timestamp_brin ON transaction_logs USING brin (timestamp_ad);

-- The rest of the append-only set, same treatment: inserted in date order, read
-- by bounded range (year-end reports, retention sweeps) far more often than by
-- equality. BRIN stays a few pages wide on tables that grow without bound; the
-- B-trees that page reads sort with are kept alongside.
CREATE INDEX IF NOT EXISTS idx_gl_journals_date_brin ON gl_journals USING brin (journal_date_ad, id);
CREATE INDEX IF NOT EXISTS idx_gl_subledger_entry_date_brin ON gl_subledger_entries USING brin (entry_date_ad, id);
CREATE INDEX IF NOT EXISTS idx_stock_ops_date_brin ON stock_operations USING brin (date_ad, id);
CREATE INDEX IF NOT EXISTS idx_serial_log_created_brin ON serial_log USING brin (created_at, id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_created_brin ON sales_invoices USING brin (created_at, id);

-- Audit module enum: every module a caller writes must be listed here, or
-- PostgreSQL rejects the row. This is the ONE vocabulary: the value passed as
-- `logAuditEvent(req, action, module, …)` (and the serial-log upsert path's
-- 'INVENTORY') must appear below, and the client's `AuditLog['module']` union
-- mirrors this list. Divergence is silent by default — the insert is either
-- fire-and-forget (logged only) or, on a transactional caller, rejects the whole
-- action — so `tests/auditModuleVocabulary.guard.test.ts` parses this block and
-- fails when a caller uses a module that is missing.
--
-- Two modules were missing until 2026-10-30: 'SALES' (all eight sales-invoice /
-- return / customer-payment events) and 'PERMISSIONS' (the permission-matrix
-- save), so those audit rows never persisted.
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_module_check;
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_module_check CHECK (module IN (
  'AUTH', 'MASTER_DATA', 'PRODUCTS', 'CATEGORIES', 'PROCUREMENT', 'LOGISTICS',
  'STOCK_OPERATIONS', 'FIXED_ASSETS', 'CPE_MANAGEMENT', 'INVENTORY', 'INVENTORY_AUDIT',
  'OPERATIONS', 'BRANCH_OPERATIONS', 'FISCAL_YEAR', 'APPROVAL_WORKFLOW', 'SYSTEM',
  'SALES', 'PERMISSIONS', 'ACCOUNTING'
));

-- Customer Records indexes
CREATE INDEX IF NOT EXISTS idx_customer_records_id ON customer_records(customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_records_branch ON customer_records(branch_id);
CREATE INDEX IF NOT EXISTS idx_customer_records_contact ON customer_records(contact_number);
CREATE INDEX IF NOT EXISTS idx_customer_records_demo ON customer_records(id) WHERE is_demo = TRUE;
-- VOL-4a: the customer directory is the app's largest master table (12k at the
-- modelled 1x, 120k+ nationally) and every picker keystroke runs a contains
-- search across six columns. This trigram index is the ONE expression
-- CUSTOMER_SEARCH_TEXT_SQL in server/src/models/masterdata.repo.ts builds its
-- WHERE from — change either and the search falls back to a sequential scan.
CREATE INDEX IF NOT EXISTS idx_customer_records_search_trgm ON customer_records USING gin (
  (lower(COALESCE(customer_id, '') || ' ' || COALESCE(customer_name, '') || ' ' ||
         COALESCE(username, '') || ' ' || COALESCE(contact_number, '') || ' ' ||
         COALESCE(email, '') || ' ' || COALESCE(address, ''))) gin_trgm_ops
);
-- Stable name-ordered paging within a branch scope (the list's ORDER BY).
CREATE INDEX IF NOT EXISTS idx_customer_records_name ON customer_records(branch_id, customer_name, customer_id);

-- Customer Device Records indexes
CREATE INDEX IF NOT EXISTS idx_customer_devices_serials ON customer_device_records(device_serial, pon_serial, mac_address);
CREATE INDEX IF NOT EXISTS idx_customer_devices_customer ON customer_device_records(customer_id, customer_code);
CREATE INDEX IF NOT EXISTS idx_customer_devices_branch_status ON customer_device_records(branch_id, status);
CREATE INDEX IF NOT EXISTS idx_devices_issued_date ON customer_device_records(issued_date_ad);
-- VOL-4b: the device register pages newest-first inside a branch scope. The
-- composite keeps the stable ORDER BY created_at DESC, id DESC page from
-- sorting the branch's whole table for every keystroke/page turn.
CREATE INDEX IF NOT EXISTS idx_customer_devices_page ON customer_device_records(branch_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_customer_device_records_fiscal_year_id ON customer_device_records(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customer_device_records_demo ON customer_device_records(id) WHERE is_demo = TRUE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_device_device_serial ON customer_device_records ((lower(trim(device_serial)))) WHERE trim(device_serial) <> '';
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_device_pon_serial ON customer_device_records ((lower(trim(pon_serial)))) WHERE trim(pon_serial) <> '';
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_device_mac_address ON customer_device_records ((lower(trim(mac_address)))) WHERE mac_address IS NOT NULL AND trim(mac_address) <> '';

-- Serial Log indexes (unique device_serial = one row per serial)
CREATE INDEX IF NOT EXISTS idx_serial_log_branch ON serial_log(branch_id) WHERE branch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_serial_log_status ON serial_log(status);
CREATE INDEX IF NOT EXISTS idx_serial_log_demo ON serial_log(id) WHERE is_demo = TRUE;
CREATE INDEX IF NOT EXISTS idx_serial_log_created_at ON serial_log(created_at DESC);
-- SCALE-3: uq_serial_log_device_serial is gone. A partitioned unique index must
-- contain the partition key, so the case-insensitive serial key is registered
-- through document_identity_registry (role SERIAL) and enforced by
-- trg_serial_log_identity. idx_serial_log_device_serial stays as the lookup
-- index. The name is kept in this comment so a reader searching for it lands
-- here rather than assuming the invariant was dropped.

-- Approval Requests indexes
CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(status, branch_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_type ON approval_requests(type);
CREATE INDEX IF NOT EXISTS idx_approval_requests_date ON approval_requests(requested_at_ad DESC);
CREATE INDEX IF NOT EXISTS idx_approval_requests_fiscal_year_id ON approval_requests(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_approval_requests_demo ON approval_requests(id) WHERE is_demo = TRUE;

-- BS Calendar indexes
CREATE INDEX IF NOT EXISTS idx_bs_calendar_year ON bs_calendar_years(year_bs);
CREATE INDEX IF NOT EXISTS idx_bs_day_records_bs_date ON bs_day_records(bs_date);
CREATE INDEX IF NOT EXISTS idx_bs_day_records_bs_year_month ON bs_day_records(bs_year, bs_month);
CREATE INDEX IF NOT EXISTS idx_bs_day_records_fiscal_year ON bs_day_records(fiscal_year);
CREATE INDEX IF NOT EXISTS idx_bs_day_records_fiscal_year_id ON bs_day_records(fiscal_year_id) WHERE fiscal_year_id IS NOT NULL;

-- UOM indexes
CREATE INDEX IF NOT EXISTS idx_uom_name ON uom(name);

-- Locations indexes
CREATE INDEX IF NOT EXISTS idx_locations_branch ON locations(branch_id);
CREATE INDEX IF NOT EXISTS idx_locations_type ON locations(type);
CREATE INDEX IF NOT EXISTS idx_locations_demo ON locations(id) WHERE is_demo = TRUE;

CREATE OR REPLACE FUNCTION assign_fiscal_year_id_from_date()
RETURNS trigger AS $$
DECLARE date_value DATE;
BEGIN
    IF NEW.fiscal_year_id IS NULL THEN
        date_value := (to_jsonb(NEW) ->> TG_ARGV[0])::DATE;
        SELECT id INTO NEW.fiscal_year_id FROM fiscal_years
        WHERE start_date_ad <= date_value AND end_date_ad >= date_value
        ORDER BY start_date_ad DESC LIMIT 1;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_fixed_assets_fiscal_year BEFORE INSERT OR UPDATE ON fixed_assets FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('acquisition_date_ad');
CREATE OR REPLACE TRIGGER trg_purchase_orders_fiscal_year BEFORE INSERT OR UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('order_date_ad');
CREATE OR REPLACE TRIGGER trg_purchase_invoices_fiscal_year BEFORE INSERT OR UPDATE ON purchase_invoices FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('invoice_date_ad');
CREATE OR REPLACE TRIGGER trg_sales_invoices_fiscal_year BEFORE INSERT OR UPDATE ON sales_invoices FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('invoice_date_ad');
CREATE OR REPLACE TRIGGER trg_purchase_returns_fiscal_year BEFORE INSERT OR UPDATE ON purchase_returns FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('return_date_ad');
CREATE OR REPLACE TRIGGER trg_sales_returns_fiscal_year BEFORE INSERT OR UPDATE ON sales_returns FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('return_date_ad');
CREATE OR REPLACE TRIGGER trg_customer_payments_fiscal_year BEFORE INSERT OR UPDATE ON customer_payments FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('payment_date_ad');
CREATE OR REPLACE TRIGGER trg_shipments_fiscal_year BEFORE INSERT OR UPDATE ON shipments FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('dispatch_date_ad');
CREATE OR REPLACE TRIGGER trg_stock_operations_fiscal_year BEFORE INSERT OR UPDATE ON stock_operations FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('date_ad');
-- Log tables are partitioned by month (worklist A7): the same shape the GL
-- ledgers use. A write provisions its own month through
-- ensure_log_month_partition(); the DEFAULT child exists so an undated or
-- out-of-range insert can never fail, and check/repair:partitions report and
-- drain a dirty DEFAULT instead of letting it grow silently.
CREATE OR REPLACE FUNCTION ensure_log_month_partition(p_table TEXT, p_ts TIMESTAMPTZ)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', COALESCE(p_ts, CURRENT_TIMESTAMP))::date;
  v_end DATE := (date_trunc('month', COALESCE(p_ts, CURRENT_TIMESTAMP)) + INTERVAL '1 month')::date;
  v_name TEXT := p_table || '_' || to_char(COALESCE(p_ts, CURRENT_TIMESTAMP), 'YYYYMM');
BEGIN
  IF p_table NOT IN ('audit_logs', 'transaction_logs') THEN
    RAISE EXCEPTION 'ensure_log_month_partition: % is not a log table this function owns', p_table;
  END IF;
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
      v_name, p_table, v_start, v_end
    );
  END IF;
  IF p_table = 'audit_logs' AND NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = to_regclass(v_name)
       AND tgname = v_name || '_append_only'
  ) THEN
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation()',
      v_name || '_append_only', v_name
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

-- Month creation is its own statement on the write path (audit.service calls
-- ensure_log_month_partition before its INSERT), because PostgreSQL refuses
-- CREATE TABLE ... PARTITION OF inside the statement that inserts into the same
-- table. A row that still lands in DEFAULT never fails and is moved into its
-- month by the keeper's repair tick.

-- Audit rows are evidence: no UPDATE, no DELETE, unless the same explicit
-- switch the ledger purge uses is set for the transaction.
CREATE OR REPLACE FUNCTION reject_audit_log_mutation()
RETURNS trigger AS $$
BEGIN
  IF current_setting('inventory.allow_ledger_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only: % is not allowed. Use a sanctioned purge (SET LOCAL inventory.allow_ledger_purge = ''on'') if history must be removed.', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_audit_logs_fiscal_year
  BEFORE INSERT OR UPDATE ON audit_logs FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('timestamp_ad');
CREATE OR REPLACE TRIGGER trg_transaction_logs_fiscal_year
  BEFORE INSERT OR UPDATE ON transaction_logs FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('timestamp_ad');

CREATE TABLE IF NOT EXISTS audit_logs_default PARTITION OF audit_logs DEFAULT;
CREATE TABLE IF NOT EXISTS transaction_logs_default PARTITION OF transaction_logs DEFAULT;

CREATE OR REPLACE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();
CREATE OR REPLACE TRIGGER trg_hr_sensitive_access_logs_append_only
  BEFORE UPDATE OR DELETE ON hr_sensitive_access_logs FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();

CREATE OR REPLACE TRIGGER trg_hr_job_runs_append_only
  BEFORE UPDATE OR DELETE ON hr_job_runs FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();

-- A child-level trigger does not fire from the parent and vice versa, so every
-- audit child carries the guard too.
DO $$
DECLARE
  v_child RECORD;
BEGIN
  FOR v_child IN
    SELECT c.relname AS name
      FROM pg_class c
      JOIN pg_inherits i ON i.inhrelid = c.oid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = 'audit_logs'
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation()',
      v_child.name || '_append_only', v_child.name
    );
  END LOOP;
END $$;
CREATE OR REPLACE TRIGGER trg_customer_devices_fiscal_year BEFORE INSERT OR UPDATE ON customer_device_records FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('issued_date_ad');
CREATE OR REPLACE TRIGGER trg_approval_requests_fiscal_year BEFORE INSERT OR UPDATE ON approval_requests FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('requested_at_ad');
CREATE OR REPLACE TRIGGER trg_vendor_payments_fiscal_year BEFORE INSERT OR UPDATE ON vendor_payments FOR EACH ROW EXECUTE FUNCTION assign_fiscal_year_id_from_date('payment_date_ad');

UPDATE fixed_assets SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE acquisition_date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;
UPDATE purchase_orders SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE order_date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;
UPDATE purchase_invoices SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE invoice_date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;
UPDATE shipments SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE dispatch_date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;
UPDATE stock_operations SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;
UPDATE customer_device_records SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE issued_date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;

-- ============================================================================
-- RUNTIME PARITY SECTION (phase-2 duplication cleanup)
-- ============================================================================
-- dbBoot.ts executes THIS FILE as its schema source of truth. The statements
-- below are the dbBoot-only runtime statements (migration ALTERs, legacy index
-- aliases kept so old deployments don't accumulate orphan indexes, and the
-- serial-log legacy helper index) ported verbatim so that "apply schema.sql"
-- and "boot the server" produce byte-identical schemas. The static drift
-- guard (tests/schemaSource.parity.test.ts) fails CI if the two sources
-- diverge again.
-- ============================================================================

-- Legacy index-name aliases: these ran under the old names in dbBoot before
-- the consolidation. Kept as no-ops so upgraded deployments that only ever
-- ran dbBoot do not lose the index coverage (same columns as the canonical
-- indexes above).
CREATE INDEX IF NOT EXISTS idx_stock_prod_branch ON inventory_stock(product_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_assets_tag ON fixed_assets(tag_number);
CREATE INDEX IF NOT EXISTS idx_assets_branch ON fixed_assets(branch_id);
CREATE INDEX IF NOT EXISTS idx_assets_status ON fixed_assets(status);
CREATE INDEX IF NOT EXISTS idx_orders_num ON purchase_orders(po_number);
CREATE INDEX IF NOT EXISTS idx_orders_branch ON purchase_orders(branch_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON purchase_orders(status);
CREATE INDEX IF NOT EXISTS idx_invoices_num ON purchase_invoices(invoice_number);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON purchase_invoices(payment_status);
CREATE INDEX IF NOT EXISTS idx_shipments_track ON shipments(tracking_code);
CREATE INDEX IF NOT EXISTS idx_shipments_src_dst ON shipments(source_branch_id, destination_branch_id);

-- B2: one trigram GIN per searched table. The query builders must use
-- `search_text LIKE $n` (lower-cased patterns); an items-only index is not
-- enough because the register predicates also search header columns.
CREATE INDEX IF NOT EXISTS idx_purchase_orders_search_trgm ON purchase_orders USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_search_trgm ON purchase_invoices USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_shipments_search_trgm ON shipments USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_stock_operations_search_trgm ON stock_operations USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_search_trgm ON purchase_returns USING gin (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_sales_returns_search_trgm ON sales_returns USING gin (search_text gin_trgm_ops);

-- TRIM-1: the global quick search is a bounded server read, so the four groups
-- that have no `search_text` projection get one expression trigram index each.
-- globalSearch.repo.ts repeats these exact expressions in its WHERE clauses;
-- keep the two in lockstep or PostgreSQL falls back to a sequential scan.
CREATE INDEX IF NOT EXISTS idx_products_global_trgm ON products USING gin (
  (lower(COALESCE(name, '') || ' ' || COALESCE(sku, '') || ' ' ||
         COALESCE(barcode, '') || ' ' || COALESCE(category, ''))) gin_trgm_ops
);
CREATE INDEX IF NOT EXISTS idx_assets_global_trgm ON fixed_assets USING gin (
  (lower(COALESCE(tag_number, '') || ' ' || COALESCE(name, '') || ' ' ||
         COALESCE(category, '') || ' ' || COALESCE(assigned_customer_name, '') || ' ' ||
         COALESCE(invoice_no, '') || ' ' || COALESCE(supplier_name, ''))) gin_trgm_ops
);
CREATE INDEX IF NOT EXISTS idx_customer_devices_global_trgm ON customer_device_records USING gin (
  (lower(COALESCE(customer_code, '') || ' ' || COALESCE(customer_name, '') || ' ' ||
         COALESCE(product_name, '') || ' ' || COALESCE(device_serial, '') || ' ' ||
         COALESCE(pon_serial, '') || ' ' || COALESCE(mac_address, '') || ' ' ||
         COALESCE(contact_phone, ''))) gin_trgm_ops
);
CREATE INDEX IF NOT EXISTS idx_shipments_global_trgm ON shipments USING gin (
  (lower(COALESCE(tracking_code, '') || ' ' || COALESCE(source_branch_name, '') || ' ' ||
         COALESCE(destination_branch_name, '') || ' ' || COALESCE(status, ''))) gin_trgm_ops
);

CREATE INDEX IF NOT EXISTS idx_customers_id ON customer_records(customer_id);
CREATE INDEX IF NOT EXISTS idx_customers_branch ON customer_records(branch_id);
CREATE INDEX IF NOT EXISTS idx_device_serials ON customer_device_records(device_serial, pon_serial, mac_address);
CREATE INDEX IF NOT EXISTS idx_device_branch ON customer_device_records(branch_id, status);
CREATE INDEX IF NOT EXISTS idx_approval_status ON approval_requests(status, branch_id);
CREATE INDEX IF NOT EXISTS idx_approval_type ON approval_requests(type);
CREATE INDEX IF NOT EXISTS idx_bs_days_date ON bs_day_records(bs_date);
CREATE INDEX IF NOT EXISTS idx_bs_days_ym ON bs_day_records(bs_year, bs_month);

-- dbBoot runtime ALTERs that schema.sql did not previously carry.
ALTER TABLE categories ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE fiscal_years ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS allow_warehouse_transfer BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;

-- Serial-log backfill support columns (dbBoot runtime additions).
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS fiscal_year_id VARCHAR(50) REFERENCES fiscal_years(id) ON DELETE SET NULL;
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS created_by VARCHAR(150);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS updated_by VARCHAR(150);
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_serial_log_device_serial ON serial_log((lower(trim(device_serial))));

-- ---------------------------------------------------------------------------
-- serial_log PON/MAC uniqueness (2026-10-13, Slice 1 of the serial-register
-- plan; moved to the registry by SCALE-3).
--
-- The register is the mirror-and-verify of customer_device_records, which has
-- enforced unique PON and unique MAC since v3.2
-- (uq_customer_device_pon_serial / uq_customer_device_mac_address). The same
-- invariant still holds here, but the partial unique indexes
-- (uq_serial_log_pon_serial / uq_serial_log_mac_address) could not survive the
-- partition conversion: a partitioned unique index must contain the partition
-- key, and these keys are global. They are now registered as the PON and MAC
-- roles of document_identity_registry by trg_serial_log_identity, with the same
-- `ci` and `optional` semantics as the partial indexes: only non-empty values
-- are governed, and comparison is lower(trim(value)). A key already held by
-- another row is skipped exactly as the old `ON CONFLICT DO NOTHING` insert
-- paths were; a rename onto a held key still raises 23505.
-- ---------------------------------------------------------------------------
-- (No DDL here: the registry rows and the trigger above are the enforcement.)


-- ---------------------------------------------------------------------------
-- serial_log.status vocabulary hardening (2026-10-11): the CDR side already
-- declares its status CHECK; mirror it on the register. The vocabulary is
-- exactly what the server writes today: IN_STOCK / IN_TRANSIT (purchases &
-- shipments), CUSTOMER_ASSIGNED / POP_LOCATION_ASSIGNED (deployments & CDR
-- sync), DAMAGED (quarantine & damaged-exchange disposition), RETURNED
-- (legacy manual rows kept filterable), SOLD (sales-invoice serial flip) and
-- RETURNED_TO_VENDOR (purchase-return serial flip). Applied conditionally
-- (same degrade-gracefully pattern as the BS-date hardening below): a legacy
-- database still holding a stray manual value skips the constraint instead
-- of failing boot.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  -- SER-1: CONSUMED joins the vocabulary for an issued consumable. Re-create
  -- both historical constraint names so a fresh and an upgraded database
  -- accept every state the lifecycle writes.
  ALTER TABLE serial_log DROP CONSTRAINT IF EXISTS serial_log_status_known;
  ALTER TABLE serial_log DROP CONSTRAINT IF EXISTS serial_log_status_check;
  ALTER TABLE serial_log ADD CONSTRAINT serial_log_status_check
    CHECK (status IN ('IN_STOCK', 'IN_TRANSIT', 'CUSTOMER_ASSIGNED', 'POP_LOCATION_ASSIGNED', 'DAMAGED', 'RETURNED', 'SOLD', 'RETURNED_TO_VENDOR', 'CONSUMED', 'IN_CUSTODY', 'LOST'));
END $$;

-- Legacy shipment/stock-ops date indexes (dbBoot-only before consolidation).
CREATE INDEX IF NOT EXISTS idx_shipments_dispatch_date ON shipments(dispatch_date_ad);
CREATE INDEX IF NOT EXISTS idx_stock_ops_date ON stock_operations(date_ad);

-- company_profile currency backfill for pre-currency-config databases.
UPDATE company_profile SET
  currency_code = 'NPR',
  currency_locale = 'en-IN',
  currency_position = 'before',
  currency_decimals = 2
WHERE currency_code IS NULL OR currency_code = '';

-- stock_operations.fiscal_year: drop the stale hard-coded fiscal-year default
-- (legacy databases only; fresh installs declare no default).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'stock_operations'
               AND column_name = 'fiscal_year'
               AND column_default IS NOT NULL) THEN
    ALTER TABLE stock_operations ALTER COLUMN fiscal_year DROP DEFAULT;
  END IF;
END $$;

-- vendor_payments fiscal-year backfill (ran in dbBoot before consolidation).
UPDATE vendor_payments SET fiscal_year_id = (SELECT id FROM fiscal_years fy WHERE payment_date_ad BETWEEN fy.start_date_ad AND fy.end_date_ad ORDER BY fy.start_date_ad DESC LIMIT 1) WHERE fiscal_year_id IS NULL;


-- ---------------------------------------------------------------------------
-- Mandatory BS-date hardening (2026-10-10): every operation's BS date must be
-- persisted once its event happened -- no NULL, empty, or fallback values.
-- Step 1 backfills NULL/empty BS values from bs_day_records where the AD
-- counterpart day is seeded; step 2 tightens NOT NULL / conditional CHECK
-- constraints ONLY where the column is left clean, so calendars with gaps
-- degrade gracefully instead of breaking writes. Idempotent on every boot.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  -- The BS backfill updates posted journal/subledger rows in place. It is
  -- schema maintenance, not an accounting correction, so it runs inside the
  -- same local-only bypass as the book-adoption migration above.
  PERFORM set_config('inventory.allow_ledger_purge', 'on', true);

  -- 1. Backfills (bs_day_records.bs_date carries no ' BS' suffix).
  UPDATE vendor_payments p SET payment_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (p.payment_date_bs IS NULL OR p.payment_date_bs = '') AND b.ad_date = p.payment_date_ad;
  UPDATE customer_payments p SET payment_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (p.payment_date_bs IS NULL OR p.payment_date_bs = '') AND b.ad_date = p.payment_date_ad;
  UPDATE vendor_payments p SET cheque_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE p.cheque_date_ad IS NOT NULL AND (p.cheque_date_bs IS NULL OR p.cheque_date_bs = '') AND b.ad_date = p.cheque_date_ad;
  UPDATE customer_payments p SET cheque_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE p.cheque_date_ad IS NOT NULL AND (p.cheque_date_bs IS NULL OR p.cheque_date_bs = '') AND b.ad_date = p.cheque_date_ad;
  UPDATE shipments s SET received_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE s.received_date_bs IS NULL AND s.received_date_ad IS NOT NULL AND b.ad_date = s.received_date_ad;
  UPDATE audit_logs a SET timestamp_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (a.timestamp_bs IS NULL OR a.timestamp_bs = '') AND b.ad_date = a.timestamp_ad::date;
  UPDATE transaction_logs t SET timestamp_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (t.timestamp_bs IS NULL OR t.timestamp_bs = '') AND b.ad_date = t.timestamp_ad::date;
  UPDATE fixed_assets f SET acquisition_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (f.acquisition_date_bs IS NULL OR f.acquisition_date_bs = '') AND b.ad_date = f.acquisition_date_ad;
  UPDATE fixed_assets f SET assignment_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE f.assignment_date_ad IS NOT NULL AND (f.assignment_date_bs IS NULL OR f.assignment_date_bs = '') AND b.ad_date = f.assignment_date_ad;
  UPDATE customer_device_records c SET issued_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE c.issued_date_ad IS NOT NULL AND (c.issued_date_bs IS NULL OR c.issued_date_bs = '') AND b.ad_date = c.issued_date_ad;
  UPDATE stock_operations o SET date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (o.date_bs IS NULL OR o.date_bs = '') AND b.ad_date = o.date_ad;

  -- Finance/accounting dual dates: the GL header, its period, every control
  -- subledger row, the cash close, payroll and the remaining fixed-asset dates
  -- all persist the BS half derived from the operation's own AD date.
  UPDATE gl_periods p SET start_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (p.start_date_bs IS NULL OR p.start_date_bs = '') AND b.ad_date = p.start_date_ad;
  UPDATE gl_periods p SET end_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (p.end_date_bs IS NULL OR p.end_date_bs = '') AND b.ad_date = p.end_date_ad;
  UPDATE gl_journals j SET journal_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (j.journal_date_bs IS NULL OR j.journal_date_bs = '') AND b.ad_date = j.journal_date_ad;
  UPDATE gl_journals j SET reference_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE j.reference_date_ad IS NOT NULL AND (j.reference_date_bs IS NULL OR j.reference_date_bs = '') AND b.ad_date = j.reference_date_ad;
  UPDATE gl_journals j SET cheque_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE j.cheque_date_ad IS NOT NULL AND (j.cheque_date_bs IS NULL OR j.cheque_date_bs = '') AND b.ad_date = j.cheque_date_ad;
  UPDATE gl_subledger_entries e SET entry_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (e.entry_date_bs IS NULL OR e.entry_date_bs = '') AND b.ad_date = e.entry_date_ad;
  UPDATE daily_cash_closes c SET business_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (c.business_date_bs IS NULL OR c.business_date_bs = '') AND b.ad_date = c.business_date_ad;
  UPDATE payroll_runs r SET run_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE (r.run_date_bs IS NULL OR r.run_date_bs = '') AND b.ad_date = r.run_date_ad;
  UPDATE payroll_runs r SET paid_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE r.paid_date_ad IS NOT NULL AND (r.paid_date_bs IS NULL OR r.paid_date_bs = '') AND b.ad_date = r.paid_date_ad;
  UPDATE fixed_assets f SET capitalization_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE f.capitalization_date_ad IS NOT NULL AND (f.capitalization_date_bs IS NULL OR f.capitalization_date_bs = '') AND b.ad_date = f.capitalization_date_ad;
  UPDATE fixed_assets f SET placed_in_service_date_bs = b.bs_date || ' BS'
    FROM bs_day_records b
    WHERE f.placed_in_service_date_ad IS NOT NULL AND (f.placed_in_service_date_bs IS NULL OR f.placed_in_service_date_bs = '') AND b.ad_date = f.placed_in_service_date_ad;

  -- 2. Tighten constraints only where the backfill left the column clean.
  IF NOT EXISTS (SELECT 1 FROM vendor_payments WHERE payment_date_bs IS NULL OR payment_date_bs = '') THEN
    ALTER TABLE vendor_payments ALTER COLUMN payment_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM customer_payments WHERE payment_date_bs IS NULL OR payment_date_bs = '') THEN
    ALTER TABLE customer_payments ALTER COLUMN payment_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM audit_logs WHERE timestamp_bs IS NULL OR timestamp_bs = '') THEN
    ALTER TABLE audit_logs ALTER COLUMN timestamp_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM transaction_logs WHERE timestamp_bs IS NULL OR timestamp_bs = '') THEN
    ALTER TABLE transaction_logs ALTER COLUMN timestamp_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_operations WHERE date_bs = '') THEN
    ALTER TABLE stock_operations DROP CONSTRAINT IF EXISTS stock_operations_date_bs_not_empty;
    ALTER TABLE stock_operations ADD CONSTRAINT stock_operations_date_bs_not_empty CHECK (date_bs <> '');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fixed_assets WHERE acquisition_date_bs IS NULL OR acquisition_date_bs = '') THEN
    ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_acquisition_bs_required;
    ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_acquisition_bs_required CHECK (acquisition_date_bs <> '');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fixed_assets WHERE assignment_date_ad IS NOT NULL AND (assignment_date_bs IS NULL OR assignment_date_bs = '')) THEN
    ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_assignment_bs_required;
    ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_assignment_bs_required CHECK (assignment_date_ad IS NULL OR (assignment_date_bs IS NOT NULL AND assignment_date_bs <> ''));
  END IF;
  -- Assignment statuses are written by Assign Fixed Asset and the CPE
  -- lifecycle, but the original column CHECK only listed the register's own
  -- values, so a fresh or upgraded database rejected every deployment.
  ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_status_check;
  ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_status_check CHECK (
    -- VOIDED is the Phase-1 reversal a mistakenly capitalised asset takes
    -- (migration 0066). It was added to the migrated constraint only, so a
    -- database built from this file refused the void with 23514
    -- (fixed_assets_status_check) while a migrated one accepted it.
    status IN ('ACTIVE', 'DISPOSED', 'WRITTEN_OFF', 'MAINTENANCE', 'IN_USE', 'ASSIGNED_TO_CUSTOMER', 'ASSIGNED_TO_LOCATION', 'VOIDED')
  );
  IF NOT EXISTS (SELECT 1 FROM customer_device_records WHERE issued_date_ad IS NOT NULL AND (issued_date_bs IS NULL OR issued_date_bs = '')) THEN
    ALTER TABLE customer_device_records DROP CONSTRAINT IF EXISTS cdr_issued_bs_required;
    ALTER TABLE customer_device_records ADD CONSTRAINT cdr_issued_bs_required CHECK (issued_date_ad IS NULL OR (issued_date_bs IS NOT NULL AND issued_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM shipments WHERE status IN ('RECEIVED', 'DISCREPANCY') AND received_date_bs IS NULL) THEN
    ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_received_bs_required;
    ALTER TABLE shipments ADD CONSTRAINT shipments_received_bs_required CHECK (status NOT IN ('RECEIVED', 'DISCREPANCY') OR (received_date_bs IS NOT NULL AND received_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vendor_payments WHERE cheque_date_ad IS NOT NULL AND (cheque_date_bs IS NULL OR cheque_date_bs = '')) THEN
    ALTER TABLE vendor_payments DROP CONSTRAINT IF EXISTS vendor_payments_cheque_bs_required;
    ALTER TABLE vendor_payments ADD CONSTRAINT vendor_payments_cheque_bs_required CHECK (cheque_date_ad IS NULL OR (cheque_date_bs IS NOT NULL AND cheque_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM customer_payments WHERE cheque_date_ad IS NOT NULL AND (cheque_date_bs IS NULL OR cheque_date_bs = '')) THEN
    ALTER TABLE customer_payments DROP CONSTRAINT IF EXISTS customer_payments_cheque_bs_required;
    ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_cheque_bs_required CHECK (cheque_date_ad IS NULL OR (cheque_date_bs IS NOT NULL AND cheque_date_bs <> ''));
  END IF;

  -- Finance/accounting write-path dual dates. NOT NULL only where existing
  -- history is clean; optional AD dates use a conditional CHECK instead.
  IF NOT EXISTS (SELECT 1 FROM gl_periods WHERE start_date_bs IS NULL OR start_date_bs = '') THEN
    ALTER TABLE gl_periods ALTER COLUMN start_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_periods WHERE end_date_bs IS NULL OR end_date_bs = '') THEN
    ALTER TABLE gl_periods ALTER COLUMN end_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_journals WHERE journal_date_bs IS NULL OR journal_date_bs = '') THEN
    ALTER TABLE gl_journals ALTER COLUMN journal_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_journals WHERE reference_date_ad IS NOT NULL AND (reference_date_bs IS NULL OR reference_date_bs = '')) THEN
    ALTER TABLE gl_journals DROP CONSTRAINT IF EXISTS gl_journals_reference_bs_required;
    ALTER TABLE gl_journals ADD CONSTRAINT gl_journals_reference_bs_required CHECK (reference_date_ad IS NULL OR (reference_date_bs IS NOT NULL AND reference_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_journals WHERE cheque_date_ad IS NOT NULL AND (cheque_date_bs IS NULL OR cheque_date_bs = '')) THEN
    ALTER TABLE gl_journals DROP CONSTRAINT IF EXISTS gl_journals_cheque_bs_required;
    ALTER TABLE gl_journals ADD CONSTRAINT gl_journals_cheque_bs_required CHECK (cheque_date_ad IS NULL OR (cheque_date_bs IS NOT NULL AND cheque_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gl_subledger_entries WHERE entry_date_bs IS NULL OR entry_date_bs = '') THEN
    ALTER TABLE gl_subledger_entries ALTER COLUMN entry_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM daily_cash_closes WHERE business_date_bs IS NULL OR business_date_bs = '') THEN
    ALTER TABLE daily_cash_closes ALTER COLUMN business_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll_runs WHERE run_date_bs IS NULL OR run_date_bs = '') THEN
    ALTER TABLE payroll_runs ALTER COLUMN run_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payroll_runs WHERE paid_date_ad IS NOT NULL AND (paid_date_bs IS NULL OR paid_date_bs = '')) THEN
    ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_paid_bs_required;
    ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_paid_bs_required CHECK (paid_date_ad IS NULL OR (paid_date_bs IS NOT NULL AND paid_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fixed_assets WHERE purchase_invoice_date_ad IS NOT NULL AND (purchase_invoice_date_bs IS NULL OR purchase_invoice_date_bs = '')) THEN
    ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_purchase_invoice_bs_required;
    ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_purchase_invoice_bs_required CHECK (purchase_invoice_date_ad IS NULL OR (purchase_invoice_date_bs IS NOT NULL AND purchase_invoice_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fixed_assets WHERE capitalization_date_ad IS NOT NULL AND (capitalization_date_bs IS NULL OR capitalization_date_bs = '')) THEN
    ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_capitalization_bs_required;
    ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_capitalization_bs_required CHECK (capitalization_date_ad IS NULL OR (capitalization_date_bs IS NOT NULL AND capitalization_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fixed_assets WHERE placed_in_service_date_ad IS NOT NULL AND (placed_in_service_date_bs IS NULL OR placed_in_service_date_bs = '')) THEN
    ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_placed_in_service_bs_required;
    ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_placed_in_service_bs_required CHECK (placed_in_service_date_ad IS NULL OR (placed_in_service_date_bs IS NOT NULL AND placed_in_service_date_bs <> ''));
  END IF;

  PERFORM set_config('inventory.allow_ledger_purge', 'off', true);
END $$;

-- ---------------------------------------------------------------------------
-- WTY-1 legacy warranty backfill (idempotent).
--
-- Before this table the app DERIVED one 12-month countdown at read time:
-- CPE from issued_date, fixed assets from acquisition. The backfill preserves
-- that behaviour for existing rows, flagged LEGACY_12_MONTH so the origin is
-- visible and an operator can correct it. Deterministic ids make every re-run a
-- no-op; the NOT EXISTS guard respects a row an operator has already replaced.
-- ---------------------------------------------------------------------------
INSERT INTO warranty_coverages (
  id, coverage_type, item_category, product_id, product_name, serial_number,
  asset_id, branch_id, party_name, source_type, source_id, source_number,
  start_date_ad, start_date_bs, end_date_ad, end_date_bs, term_months, start_basis, is_demo
)
SELECT
  'wc-legacy-asset-' || a.id, 'VENDOR', 'FIXED_ASSET', a.product_id, a.name,
  UPPER(TRIM(a.tag_number)), a.id, a.branch_id, a.supplier_name,
  'FIXED_ASSET', a.id, a.invoice_no,
  a.acquisition_date_ad,
  COALESCE((SELECT b.bs_date || ' BS' FROM bs_day_records b WHERE b.ad_date = a.acquisition_date_ad), 'BS not seeded'),
  (a.acquisition_date_ad + INTERVAL '12 months')::date,
  COALESCE((SELECT b.bs_date || ' BS' FROM bs_day_records b WHERE b.ad_date = (a.acquisition_date_ad + INTERVAL '12 months')::date), 'BS not seeded'),
  12, 'LEGACY_12_MONTH', a.is_demo
FROM fixed_assets a
WHERE a.acquisition_date_ad IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM warranty_coverages w
    WHERE w.coverage_type = 'VENDOR'
      AND w.serial_number = UPPER(TRIM(a.tag_number))
      AND w.is_current = TRUE
  )
ON CONFLICT DO NOTHING;

INSERT INTO warranty_coverages (
  id, coverage_type, item_category, product_id, product_name, serial_number,
  device_record_id, branch_id, party_id, party_name, source_type, source_id,
  source_number, start_date_ad, start_date_bs, end_date_ad, end_date_bs, term_months, start_basis, is_demo
)
SELECT
  'wc-legacy-cdr-' || c.id, 'SELLER',
  CASE WHEN c.status = 'SOLD' THEN 'SOLD_PRODUCT' ELSE 'CPE' END,
  NULL, c.product_name, UPPER(TRIM(c.device_serial)),
  c.id, c.branch_id, c.customer_id, c.customer_name,
  'CUSTOMER_DEVICE', c.id, c.customer_code,
  c.issued_date_ad,
  COALESCE((SELECT b.bs_date || ' BS' FROM bs_day_records b WHERE b.ad_date = c.issued_date_ad), 'BS not seeded'),
  (c.issued_date_ad + INTERVAL '12 months')::date,
  COALESCE((SELECT b.bs_date || ' BS' FROM bs_day_records b WHERE b.ad_date = (c.issued_date_ad + INTERVAL '12 months')::date), 'BS not seeded'),
  12, 'LEGACY_12_MONTH', c.is_demo
FROM customer_device_records c
WHERE c.issued_date_ad IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM warranty_coverages w
    WHERE w.coverage_type = 'SELLER'
      AND w.serial_number = UPPER(TRIM(c.device_serial))
      AND w.is_current = TRUE
  )
ON CONFLICT DO NOTHING;

INSERT INTO warranty_coverages (
  id, coverage_type, item_category, product_id, product_name, serial_number,
  branch_id, party_name, source_type, source_id, source_number,
  start_date_ad, start_date_bs, end_date_ad, end_date_bs, term_months, start_basis, is_demo
)
SELECT
  'wc-legacy-serial-' || s.id, 'VENDOR', 'CPE', s.product_id, COALESCE(s.product_name, ''),
  UPPER(TRIM(s.device_serial)), s.branch_id, pi.supplier_name,
  'PURCHASE_INVOICE', pi.id, pi.invoice_number,
  pi.invoice_date_ad,
  COALESCE((SELECT b.bs_date || ' BS' FROM bs_day_records b WHERE b.ad_date = pi.invoice_date_ad), 'BS not seeded'),
  (pi.invoice_date_ad + INTERVAL '12 months')::date,
  COALESCE((SELECT b.bs_date || ' BS' FROM bs_day_records b WHERE b.ad_date = (pi.invoice_date_ad + INTERVAL '12 months')::date), 'BS not seeded'),
  12, 'LEGACY_12_MONTH', s.is_demo
FROM serial_log s
JOIN purchase_invoices pi ON pi.id = s.source_id
WHERE s.source_type = 'PURCHASE'
  AND s.status <> 'RETURNED_TO_VENDOR'
  AND pi.invoice_date_ad IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM warranty_coverages w
    WHERE w.coverage_type = 'VENDOR'
      AND w.serial_number = UPPER(TRIM(s.device_serial))
      AND w.is_current = TRUE
  )
ON CONFLICT DO NOTHING;

-- ============================================================================
-- Scale fixture: 100k customers for the cheap baseline. The production design
-- target is millions of customers; the recorded 1M run is under docs/performance.
-- These indexes match the actual WHERE/ORDER BY shapes of the paged registers;
-- they do not replace the older branch/date indexes, which still serve reports.
-- ============================================================================

-- Customer directory: national name paging, branch+status paging and the
-- status-only national filter. The older (branch_id, name, id) index remains
-- the best choice when a branch is selected without a status filter.
CREATE INDEX IF NOT EXISTS idx_customer_records_name_all
  ON customer_records (customer_name, customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_records_branch_status_name
  ON customer_records (branch_id, status, customer_name, customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_records_status_name
  ON customer_records (status, customer_name, customer_id);

-- CUSTOMER_DEVICE_COUNT_SQL probes customer_code and customer_id. The existing
-- (customer_id, customer_code) index covers only the second arm; this gives the
-- planner an index for the customer_code arm too.
CREATE INDEX IF NOT EXISTS idx_customer_devices_customer_code
  ON customer_device_records (customer_code);

-- Sales invoice register: the contains-search is ORed over these two columns.
-- Two trigram indexes preserve that OR (a concatenated expression would match
-- across the column boundary and change results).
CREATE INDEX IF NOT EXISTS idx_sales_invoices_number_trgm
  ON sales_invoices USING gin (lower(invoice_number) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_customer_trgm
  ON sales_invoices USING gin (lower(customer_name) gin_trgm_ops);

-- Newest-first paged registers. A concrete branch uses the composite; a global
-- user uses the created_at-only index instead of sorting the whole table.
CREATE INDEX IF NOT EXISTS idx_sales_invoices_page_all
  ON sales_invoices (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_branch_page_id
  ON sales_invoices (branch_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_page_all
  ON purchase_orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_branch_page
  ON purchase_orders (branch_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_invoices_page_all
  ON purchase_invoices (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_branch_page
  ON purchase_invoices (branch_id, created_at DESC);

-- Stock operations are read by branch OR destination warehouse. Both leading
-- columns need an index before the created_at page can be served without a sort.
CREATE INDEX IF NOT EXISTS idx_stock_ops_page_all
  ON stock_operations (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_ops_branch_page_id
  ON stock_operations (branch_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_stock_ops_destination_page
  ON stock_operations (destination_warehouse_id, created_at DESC);

-- Transaction and audit logs are append-only and grow every day. Branch-scoped
-- reads get the composite; the global transaction read keeps its existing
-- timestamp index plus the id tie-breaker in the page order.
CREATE INDEX IF NOT EXISTS idx_txn_branch_time
  ON transaction_logs (branch_id, timestamp_ad DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_branch_timestamp_id
  ON audit_logs (branch_id, timestamp_ad DESC, id DESC);

-- Performance audit (0105/0106): branch/date composites for report filters.
-- Kept in sync with migrations 0105 plus 0106 (which drops the redundant
-- subledger date index; idx_gl_subledger_account_branch already covers it
-- under monthly pruning).
CREATE INDEX IF NOT EXISTS idx_gl_journal_lines_branch_date
  ON gl_journal_lines (branch_id, journal_date_ad);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_branch_invoice_date
  ON sales_invoices (branch_id, invoice_date_ad);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_fiscal_year_id
  ON sales_invoices (fiscal_year_id)
  WHERE fiscal_year_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_ops_branch_date
  ON stock_operations (branch_id, date_ad);
CREATE INDEX IF NOT EXISTS idx_serial_log_branch_status
  ON serial_log (branch_id, status);
CREATE INDEX IF NOT EXISTS idx_txn_product_branch_time
  ON transaction_logs (product_id, branch_id, timestamp_ad);

-- ---------------------------------------------------------------------------
-- Procurement / warranty dual-date parity (2026-11-07).
--
-- expected_delivery_date_ad and the warranty coverage span are business dates
-- too, so they persist their BS half like every finance date. Columns and
-- backfill are idempotent; NOT NULL / CHECK apply only where existing history
-- is clean. This block runs after the legacy warranty backfill above, so the
-- rows it inserted are covered by the backfill as well.
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS expected_delivery_date_bs VARCHAR(20);
  ALTER TABLE warranty_coverages ADD COLUMN IF NOT EXISTS start_date_bs VARCHAR(20);
  ALTER TABLE warranty_coverages ADD COLUMN IF NOT EXISTS end_date_bs VARCHAR(20);

  UPDATE purchase_orders po
  SET expected_delivery_date_bs = b.bs_date || ' BS'
  FROM bs_day_records b
  WHERE b.ad_date = po.expected_delivery_date_ad
    AND po.expected_delivery_date_ad IS NOT NULL
    AND (po.expected_delivery_date_bs IS NULL OR po.expected_delivery_date_bs = '');

  UPDATE warranty_coverages w
  SET start_date_bs = b.bs_date || ' BS'
  FROM bs_day_records b
  WHERE b.ad_date = w.start_date_ad
    AND (w.start_date_bs IS NULL OR w.start_date_bs = '');

  UPDATE warranty_coverages w
  SET end_date_bs = b.bs_date || ' BS'
  FROM bs_day_records b
  WHERE b.ad_date = w.end_date_ad
    AND (w.end_date_bs IS NULL OR w.end_date_bs = '');

  IF NOT EXISTS (SELECT 1 FROM purchase_orders WHERE expected_delivery_date_ad IS NOT NULL AND (expected_delivery_date_bs IS NULL OR expected_delivery_date_bs = '')) THEN
    ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_expected_delivery_bs_required;
    ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_expected_delivery_bs_required CHECK (expected_delivery_date_ad IS NULL OR (expected_delivery_date_bs IS NOT NULL AND expected_delivery_date_bs <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM warranty_coverages WHERE start_date_bs IS NULL OR start_date_bs = '') THEN
    ALTER TABLE warranty_coverages ALTER COLUMN start_date_bs SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM warranty_coverages WHERE end_date_bs IS NULL OR end_date_bs = '') THEN
    ALTER TABLE warranty_coverages ALTER COLUMN end_date_bs SET NOT NULL;
  END IF;
END $$;

-- ============================================================================
-- ACC-1b: posted accounting ledgers are append-only
-- ============================================================================
-- A posted journal, its lines and its party subledger rows are the audit trail.
-- Correcting them in place destroys the evidence a later reader needs, so the
-- database itself refuses UPDATE and DELETE. The supported correction is a new
-- linked reversal journal (gl_journals.reversal_of_id) with its own posting
-- date; the original row remains visible.
--
-- The bypass is a pair of local GUCs: `inventory.allow_ledger_purge=on` for
-- schema maintenance and test fixture cleanup, and
-- `inventory.allow_ledger_delete=on` for an explicit delete granted by the
-- `gl-delete` permission. Both are session/transaction-local: the production
-- connection path has no default for either, and only the delete endpoint sets
-- the delete flag after the route permission has passed.
CREATE OR REPLACE FUNCTION reject_posted_ledger_mutation()
RETURNS trigger AS $$
BEGIN
  IF current_setting('inventory.allow_ledger_purge', true) = 'on'
     OR current_setting('inventory.allow_ledger_delete', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING
    ERRCODE = 'check_violation',
    MESSAGE = format(
      '%s is append-only: posted rows cannot be changed with %s. Post a linked reversal journal instead.',
      TG_TABLE_NAME,
      TG_OP
    ),
    HINT = 'Deleting a posted row requires the gl-delete permission. To remove test fixtures only, connect with options=-c inventory.allow_ledger_purge=on.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_gl_journals_append_only
  BEFORE UPDATE OR DELETE ON gl_journals
  FOR EACH ROW EXECUTE FUNCTION reject_posted_ledger_mutation();

CREATE OR REPLACE TRIGGER trg_gl_journal_lines_append_only
  BEFORE UPDATE OR DELETE ON gl_journal_lines
  FOR EACH ROW EXECUTE FUNCTION reject_posted_ledger_mutation();

CREATE OR REPLACE TRIGGER trg_gl_subledger_entries_append_only
  BEFORE UPDATE OR DELETE ON gl_subledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_posted_ledger_mutation();

-- Children created by provisioning get their own guard from
-- ensure_subledger_month_partition(); the DEFAULT child (and any child that
-- existed before this block) is covered here.
DO $$
DECLARE
  v_child RECORD;
BEGIN
  FOR v_child IN
    SELECT c.relname AS name
      FROM pg_class c
      JOIN pg_inherits i ON i.inhrelid = c.oid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = 'gl_subledger_entries'
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_posted_ledger_mutation()',
      v_child.name || '_append_only', v_child.name
    );
  END LOOP;
END $$;

-- The snapshot records what was closed; it is evidence, not a working table.
-- A correction belongs in a linked reversal journal inside a reopened year,
-- then a fresh close, never in an UPDATE of the closed position.
CREATE OR REPLACE FUNCTION reject_fiscal_year_balance_mutation()
RETURNS trigger AS $$
BEGIN
  IF current_setting('inventory.allow_ledger_purge', true) = 'on'
     OR current_setting('inventory.allow_ledger_delete', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING
    ERRCODE = 'check_violation',
    MESSAGE = format(
      'fiscal_year_balances is immutable: a closed year cannot be changed with %s.',
      TG_OP
    ),
    HINT = 'Reopen the year, correct the ledger with a linked reversal journal, and close it again.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_fiscal_year_balances_immutable
  BEFORE UPDATE OR DELETE ON fiscal_year_balances
  FOR EACH ROW EXECUTE FUNCTION reject_fiscal_year_balance_mutation();

-- ============================================================================
-- Monthly journal partitions: default catch-all and on-demand month creator
-- ============================================================================
CREATE TABLE IF NOT EXISTS gl_journals_default PARTITION OF gl_journals DEFAULT;
CREATE TABLE IF NOT EXISTS gl_journal_lines_default PARTITION OF gl_journal_lines DEFAULT;

CREATE OR REPLACE FUNCTION ensure_sales_invoice_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_name TEXT := 'sales_invoices_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF sales_invoices FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_serial_log_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start TIMESTAMPTZ := (date_trunc('month', p_date)::timestamp) AT TIME ZONE 'UTC';
  v_end TIMESTAMPTZ := ((date_trunc('month', p_date) + INTERVAL '1 month')::timestamp) AT TIME ZONE 'UTC';
  v_name TEXT := 'serial_log_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NOT NULL THEN
    RETURN;
  END IF;
  -- A row written before its month had a child sits in the DEFAULT catch-all,
  -- and PostgreSQL refuses to create the child while it is there: the new bound
  -- would contradict the DEFAULT partition's own constraint
  -- (check_default_partition_contents, SQLSTATE 23514). That used to be a
  -- one-way door — the month could never be provisioned again, so every later
  -- serial write for it failed and the edit endpoint answered 500.
  --
  -- The month is skipped instead: the rows stay in the catch-all, where every
  -- read still finds them and every write still lands, and the child appears on
  -- the next call once the month has been emptied (a retention purge, an
  -- archive, or the boot window passing over it again). Failing the caller to
  -- protect a partition that cannot legally be created is the worse trade.
  BEGIN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF serial_log FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  EXCEPTION
    WHEN check_violation THEN
      RETURN;
  END;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_stock_operation_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_name TEXT := 'stock_operations_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF stock_operations FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_subledger_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_name TEXT := 'gl_subledger_entries_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF gl_subledger_entries FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
  END IF;
  -- A row-level trigger on a partitioned parent does not fire for DML aimed
  -- directly at a child, so the append-only guard is attached to each month as
  -- well; otherwise DELETE FROM gl_subledger_entries_202608 would bypass it.
  -- Only create it when missing: replacing an existing trigger takes
  -- ShareRowExclusiveLock on the child even though the definition is unchanged.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = to_regclass(v_name)
       AND tgname = v_name || '_append_only'
  ) THEN
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_posted_ledger_mutation()',
      v_name || '_append_only', v_name
    );
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ensure_journal_month_partition(p_date DATE)
RETURNS void AS $$
DECLARE
  v_start DATE := date_trunc('month', p_date)::date;
  v_end DATE := (date_trunc('month', p_date) + INTERVAL '1 month')::date;
  v_journal_name TEXT := 'gl_journals_' || to_char(p_date, 'YYYYMM');
  v_lines_name TEXT := 'gl_journal_lines_' || to_char(p_date, 'YYYYMM');
BEGIN
  IF to_regclass(v_journal_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF gl_journals FOR VALUES FROM (%L) TO (%L)',
      v_journal_name, v_start, v_end
    );
  END IF;
  IF to_regclass(v_lines_name) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF gl_journal_lines FOR VALUES FROM (%L) TO (%L)',
      v_lines_name, v_start, v_end
    );
  END IF;
  -- One posting date writes all three ledger tables; provisioning them
  -- together from the one function the posting path already calls keeps a
  -- subledger row from landing in DEFAULT while its journal child exists.
  PERFORM ensure_subledger_month_partition(p_date);
END;
$$ LANGUAGE plpgsql;

/*
 * SCALE-3 — the registry protocol for a partitioned document table.
 *
 * TG_ARGV: 0 = document_type, 1 = partition-date column, then one spec per
 * globally unique key: `role:column[:flags]`, flags being `ci` (compare
 * lower(btrim(value)), the way the case-insensitive index did), `optional`
 * (a NULL/blank value is not registered, matching a partial unique index),
 * `fixed` (the column is immutable; the default is a correctable key) and
 * `refuse` (a duplicate raises 23505 instead of skipping the row).
 *
 * The trigger is attached to the partitioned parent and PostgreSQL clones it to
 * every child (existing and future), so DML aimed straight at a month is
 * covered too.
 *
 *   INSERT — register every key. A key already registered to another row is
 *            SKIPPED (the row is not inserted) unless the spec says `refuse`:
 *            that is exactly what `INSERT ... ON CONFLICT DO NOTHING` did when
 *            the unique index existed, and the register's write paths depend on
 *            it (insert-if-absent, then update the surviving row). A row id
 *            that is already registered may be re-sent only for the same keys
 *            and the same date.
 *   UPDATE — the partition date is never movable (a row must not be silently
 *            reparented into another month). A `fixed` key refuses any change;
 *            a correctable key re-claims its new value and raises 23505 if
 *            another row already holds it.
 *   DELETE — release the keys, so a month's rows can be deleted and the child
 *            detached for archival without leaving stale registry entries.
 */
CREATE OR REPLACE FUNCTION enforce_document_identity()
RETURNS trigger AS $$
DECLARE
  v_type TEXT := TG_ARGV[0];
  v_date_col TEXT := TG_ARGV[1];
  v_specs TEXT[] := TG_ARGV[2:array_upper(TG_ARGV, 1)];
  v_parts TEXT[];
  v_role TEXT;
  v_col TEXT;
  v_ci BOOLEAN;
  v_optional BOOLEAN;
  v_fixed BOOLEAN;
  v_refuse BOOLEAN;
  v_new TEXT;
  v_old TEXT;
  v_new_date DATE;
  v_old_date DATE;
  v_existing RECORD;
  v_inserted TEXT[] := '{}';
  i INT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM document_identity_registry WHERE document_type = v_type AND id = OLD.id;
    RETURN OLD;
  END IF;

  -- The partitioned tables carry a DEFAULT on their date column (serial_log:
  -- CURRENT_TIMESTAMP), because PostgreSQL applies column defaults before
  -- routing the row and a BEFORE trigger must not change the partition key.
  -- The COALESCE only keeps the registry sane if a caller ever passes NULL
  -- explicitly; it does not move the row.
  v_new_date := COALESCE((to_jsonb(NEW) ->> v_date_col)::date, CURRENT_DATE);
  IF TG_OP = 'UPDATE' THEN
    v_old_date := (to_jsonb(OLD) ->> v_date_col)::date;
    IF v_new_date IS DISTINCT FROM v_old_date THEN
      RAISE EXCEPTION 'a % row cannot move to another %: it is the partition key (row %). Reverse it and post a new document instead.', v_type, v_date_col, NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  FOR i IN 1 .. COALESCE(array_length(v_specs, 1), 0) LOOP
    v_parts := string_to_array(v_specs[i], ':');
    v_role := v_parts[1];
    v_col := v_parts[2];
    v_ci := 'ci' = ANY (v_parts[3:]);
    v_optional := 'optional' = ANY (v_parts[3:]);
    v_fixed := 'fixed' = ANY (v_parts[3:]);
    v_refuse := 'refuse' = ANY (v_parts[3:]);

    v_new := to_jsonb(NEW) ->> v_col;
    IF v_ci THEN v_new := lower(btrim(v_new)); END IF;
    IF v_optional AND (v_new IS NULL OR v_new = '') THEN v_new := NULL; END IF;

    IF TG_OP = 'UPDATE' THEN
      v_old := to_jsonb(OLD) ->> v_col;
      IF v_ci THEN v_old := lower(btrim(v_old)); END IF;
      IF v_optional AND (v_old IS NULL OR v_old = '') THEN v_old := NULL; END IF;
      IF v_new IS NOT DISTINCT FROM v_old THEN CONTINUE; END IF;
      IF v_fixed THEN
        RAISE EXCEPTION 'a % row cannot change its %: it is the registered business key (row %).', v_type, v_col, NEW.id
          USING ERRCODE = 'check_violation';
      END IF;
      DELETE FROM document_identity_registry
       WHERE document_type = v_type AND key_role = v_role AND id = NEW.id;
      IF v_new IS NOT NULL THEN
        INSERT INTO document_identity_registry (document_type, key_role, id, business_key, document_date)
        VALUES (v_type, v_role, NEW.id, v_new, v_new_date)
        ON CONFLICT (document_type, key_role, business_key) DO NOTHING;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'duplicate key value: another % document already holds % % (row %).', v_type, v_role, v_new, NEW.id
            USING ERRCODE = 'unique_violation';
        END IF;
      END IF;
      CONTINUE;
    END IF;

    IF v_new IS NULL THEN CONTINUE; END IF;

    SELECT business_key, document_date INTO v_existing
      FROM document_identity_registry
     WHERE document_type = v_type AND key_role = v_role AND id = NEW.id;
    IF FOUND THEN
      IF v_existing.business_key IS DISTINCT FROM v_new OR v_existing.document_date IS DISTINCT FROM v_new_date THEN
        IF v_fixed THEN
          RAISE EXCEPTION 'a % row cannot change its % or move to another %: both are registered (row %).', v_type, v_col, v_date_col, NEW.id
            USING ERRCODE = 'check_violation';
        END IF;
        IF array_length(v_inserted, 1) IS NOT NULL THEN
          DELETE FROM document_identity_registry
           WHERE document_type = v_type AND key_role = ANY (v_inserted) AND id = NEW.id;
        END IF;
        RETURN NULL;
      END IF;
      CONTINUE;
    END IF;

    INSERT INTO document_identity_registry (document_type, key_role, id, business_key, document_date)
    VALUES (v_type, v_role, NEW.id, v_new, v_new_date)
    ON CONFLICT (document_type, key_role, business_key) DO NOTHING;
    IF NOT FOUND THEN
      IF v_refuse THEN
        RAISE EXCEPTION 'duplicate key value: another % document already holds % % (row %).', v_type, v_role, v_new, NEW.id
          USING ERRCODE = 'unique_violation';
      END IF;
      IF array_length(v_inserted, 1) IS NOT NULL THEN
        DELETE FROM document_identity_registry
         WHERE document_type = v_type AND key_role = ANY (v_inserted) AND id = NEW.id;
      END IF;
      RETURN NULL;
    END IF;
    v_inserted := v_inserted || v_role;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_stock_operations_identity
  BEFORE INSERT OR UPDATE OR DELETE ON stock_operations
  FOR EACH ROW EXECUTE FUNCTION enforce_document_identity('STOCK_OPERATION', 'date_ad', 'PRIMARY:reference_number:fixed:refuse');

-- The register's three global keys. `ci` reproduces the lower(trim()) unique
-- index comparison, `optional` reproduces its partial predicate (blank PON/MAC
-- and a blank device serial are not governed), and no `refuse` keeps the
-- insert-if-absent contract of the write paths (a key already held skips the
-- row, exactly like their ON CONFLICT DO NOTHING).
-- The invoice key: `refuse` keeps the old UNIQUE column's behaviour (a reused
-- invoice number is an error, and the sales controller maps 23505 to a 409),
-- `fixed` because an invoice number is never renamed.
CREATE OR REPLACE TRIGGER trg_sales_invoices_identity
  BEFORE INSERT OR UPDATE OR DELETE ON sales_invoices
  FOR EACH ROW EXECUTE FUNCTION enforce_document_identity(
    'SALES_INVOICE', 'invoice_date_ad',
    'PRIMARY:invoice_number:fixed:refuse');

CREATE OR REPLACE TRIGGER trg_serial_log_identity
  BEFORE INSERT OR UPDATE OR DELETE ON serial_log
  FOR EACH ROW EXECUTE FUNCTION enforce_document_identity(
    'SERIAL_LOG', 'created_at',
    'SERIAL:device_serial:ci:optional',
    'PON:pon_serial:ci:optional',
    'MAC:mac_address:ci:optional');

CREATE OR REPLACE FUNCTION sync_gl_journal_registry()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO gl_journals_registry (id, journal_no, journal_date_ad)
    VALUES (NEW.id, NEW.journal_no, NEW.journal_date_ad);
  ELSIF TG_OP = 'DELETE' THEN
    DELETE FROM gl_journals_registry WHERE id = OLD.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_gl_journal_line_registry()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO gl_journal_line_registry (id, journal_id, line_no, journal_date_ad)
    VALUES (NEW.id, NEW.journal_id, NEW.line_no, NEW.journal_date_ad);
  ELSIF TG_OP = 'DELETE' THEN
    DELETE FROM gl_journal_line_registry WHERE id = OLD.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_gl_journals_registry_sync
  AFTER INSERT OR DELETE ON gl_journals
  FOR EACH ROW EXECUTE FUNCTION sync_gl_journal_registry();

CREATE OR REPLACE TRIGGER trg_gl_journal_lines_registry_sync
  AFTER INSERT OR DELETE ON gl_journal_lines
  FOR EACH ROW EXECUTE FUNCTION sync_gl_journal_line_registry();

-- ==========================================
-- LEND-1 — lender master and loan register
-- ==========================================
-- A lender is deliberately separate from the supplier master: an owner loan is
-- not a trade payable and must never enter AP ageing. The lender's Loan Payable
-- book is the LENDER subledger under the LOAN_PAYABLE control account; the loan
-- rows here hold the agreement terms, not a second ledger.
CREATE TABLE IF NOT EXISTS lenders (
    id VARCHAR(50) PRIMARY KEY,
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(150) NOT NULL,
    lender_type VARCHAR(20) NOT NULL DEFAULT 'OTHER'
        CHECK (lender_type IN ('OWNER', 'RELATED_PARTY', 'OTHER')),
    pan_number VARCHAR(50),
    registration_number VARCHAR(50),
    phone VARCHAR(50),
    address TEXT,
    notes TEXT,
    default_cash_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE SET NULL,
    default_interest_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE SET NULL,
    default_tds_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE SET NULL,
    default_loan_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_lenders_active ON lenders(is_active, code);

CREATE TABLE IF NOT EXISTS loans (
    id VARCHAR(50) PRIMARY KEY,
    loan_number VARCHAR(100) UNIQUE NOT NULL,
    lender_id VARCHAR(50) NOT NULL REFERENCES lenders(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    principal NUMERIC(14, 2) NOT NULL CHECK (principal > 0),
    interest_rate NUMERIC(8, 4) NOT NULL DEFAULT 0 CHECK (interest_rate >= 0),
    start_date_ad DATE NOT NULL,
    start_date_bs VARCHAR(20) NOT NULL,
    maturity_date_ad DATE,
    maturity_date_bs VARCHAR(20),
    repayment_frequency VARCHAR(20) NOT NULL DEFAULT 'LUMP_SUM'
        CHECK (repayment_frequency IN ('LUMP_SUM', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'ANNUAL')),
    installment_amount NUMERIC(14, 2) CHECK (installment_amount IS NULL OR installment_amount >= 0),
    security_type VARCHAR(20) NOT NULL DEFAULT 'UNSECURED'
        CHECK (security_type IN ('UNSECURED', 'SECURED')),
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'CLOSED', 'CANCELLED')),
    agreement_reference VARCHAR(100),
    notes TEXT,
    tds_applicable BOOLEAN NOT NULL DEFAULT TRUE,
    tds_exemption_reason VARCHAR(30),
    tds_exemption_reference TEXT,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT loans_tds_exemption_reason_check CHECK (
        tds_exemption_reason IS NULL
        OR tds_exemption_reason IN (
            'RESIDENT_BANK', 'RESIDENT_FI', 'INTER_COOP', 'NO_INTEREST',
            'TREATY', 'EXEMPT_INCOME', 'OTHER'
        )
    ),
    CONSTRAINT loans_tds_applicable_reason_check CHECK (
        (tds_applicable AND tds_exemption_reason IS NULL AND tds_exemption_reference IS NULL)
        OR (NOT tds_applicable AND tds_exemption_reason IS NOT NULL)
    ),
    CONSTRAINT loans_maturity_after_start CHECK (
        maturity_date_ad IS NULL OR maturity_date_ad >= start_date_ad
    ),
    CONSTRAINT loans_maturity_bs_pair CHECK (
        (maturity_date_ad IS NULL AND maturity_date_bs IS NULL)
        OR (maturity_date_ad IS NOT NULL AND maturity_date_bs IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_loans_lender ON loans(lender_id, status, start_date_ad);
CREATE INDEX IF NOT EXISTS idx_loans_branch ON loans(branch_id, start_date_ad);

-- A loan agreement is not money: receipts and repayments are posted documents
-- linked to their journal. The LENDER book under Loan Payable remains the
-- source of truth for the lender's balance.
CREATE TABLE IF NOT EXISTS loan_transactions (
    id VARCHAR(50) PRIMARY KEY,
    txn_number VARCHAR(100) UNIQUE NOT NULL,
    loan_id VARCHAR(50) NOT NULL REFERENCES loans(id) ON DELETE RESTRICT,
    lender_id VARCHAR(50) NOT NULL REFERENCES lenders(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    txn_type VARCHAR(20) NOT NULL CHECK (txn_type IN ('RECEIPT', 'REPAYMENT')),
    txn_date_ad DATE NOT NULL,
    txn_date_bs VARCHAR(20) NOT NULL,
    principal_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (principal_amount >= 0),
    interest_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (interest_amount >= 0),
    tds_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (tds_amount >= 0),
    interest_payable_applied NUMERIC(14, 2) NOT NULL DEFAULT 0,
    tds_exemption_reason VARCHAR(30),
    tds_exemption_reference TEXT,
    cash_amount NUMERIC(14, 2) NOT NULL CHECK (cash_amount > 0),
    cash_account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    interest_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    tds_account_id VARCHAR(50) REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    cheque_no VARCHAR(100),
    reference_no VARCHAR(100),
    notes TEXT,
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'POSTED',
    reversed_at TIMESTAMP WITH TIME ZONE,
    reversed_by VARCHAR(150),
    reversal_reason TEXT,
    reversal_journal_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT loan_transactions_status_check CHECK (status IN ('POSTED', 'REVERSED')),
    CONSTRAINT loan_transactions_reversal_shape_check CHECK (
        (status = 'POSTED' AND reversed_at IS NULL AND reversal_journal_id IS NULL AND reversal_reason IS NULL)
        OR (status = 'REVERSED' AND reversed_at IS NOT NULL AND reversal_journal_id IS NOT NULL AND reversal_reason IS NOT NULL)
    ),
    CONSTRAINT loan_transactions_interest_payable_applied_check CHECK (
        interest_payable_applied >= 0 AND interest_payable_applied <= interest_amount + 0.005
    ),
    CONSTRAINT loan_transactions_tds_exemption_reason_check CHECK (
        tds_exemption_reason IS NULL
        OR tds_exemption_reason IN (
            'RESIDENT_BANK', 'RESIDENT_FI', 'INTER_COOP', 'NO_INTEREST',
            'TREATY', 'EXEMPT_INCOME', 'OTHER'
        )
    ),
    CONSTRAINT loan_transactions_tds_withheld_reason_check CHECK (
        tds_amount = 0 OR tds_exemption_reason IS NULL
    ),
    CONSTRAINT loan_txn_receipt_shape CHECK (
        (txn_type = 'RECEIPT' AND interest_amount = 0 AND tds_amount = 0 AND cash_amount = principal_amount)
        OR (txn_type = 'REPAYMENT' AND cash_amount = principal_amount + interest_amount - tds_amount)
    )
);

CREATE INDEX IF NOT EXISTS idx_loan_transactions_loan
    ON loan_transactions(loan_id, txn_date_ad, id);
CREATE INDEX IF NOT EXISTS idx_loan_transactions_lender
    ON loan_transactions(lender_id, txn_type, txn_date_ad);
CREATE INDEX IF NOT EXISTS idx_loan_transactions_branch
    ON loan_transactions(branch_id, txn_date_ad);

-- Explicit due dates and payment allocation. A repayment fills the earliest
-- open installment, so the register and statement agree on what is overdue.
CREATE TABLE IF NOT EXISTS loan_installments (
    id VARCHAR(50) PRIMARY KEY,
    loan_id VARCHAR(50) NOT NULL REFERENCES loans(id) ON DELETE RESTRICT,
    sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
    due_date_ad DATE NOT NULL,
    due_date_bs VARCHAR(20) NOT NULL,
    principal_due NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (principal_due >= 0),
    interest_due NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (interest_due >= 0),
    principal_paid NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (principal_paid >= 0),
    interest_paid NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (interest_paid >= 0),
    tds_paid NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (tds_paid >= 0),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT loan_installments_due UNIQUE (loan_id, sequence_number),
    CONSTRAINT loan_installments_principal_paid CHECK (principal_paid <= principal_due + 0.005),
    CONSTRAINT loan_installments_interest_paid CHECK (interest_paid <= interest_due + 0.005),
    CONSTRAINT loan_installments_tds_paid CHECK (tds_paid <= interest_due + 0.005)
);

CREATE INDEX IF NOT EXISTS idx_loan_installments_loan_due
    ON loan_installments(loan_id, due_date_ad, sequence_number);

CREATE TABLE IF NOT EXISTS loan_interest_accruals (
    id VARCHAR(50) PRIMARY KEY,
    accrual_number VARCHAR(100) UNIQUE NOT NULL,
    loan_id VARCHAR(50) NOT NULL REFERENCES loans(id) ON DELETE RESTRICT,
    lender_id VARCHAR(50) NOT NULL REFERENCES lenders(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    from_date_ad DATE NOT NULL,
    from_date_bs VARCHAR(20) NOT NULL,
    to_date_ad DATE NOT NULL,
    to_date_bs VARCHAR(20) NOT NULL,
    principal_base NUMERIC(14, 2) NOT NULL CHECK (principal_base >= 0),
    annual_rate NUMERIC(8, 4) NOT NULL CHECK (annual_rate >= 0),
    days INTEGER NOT NULL CHECK (days > 0),
    interest_amount NUMERIC(14, 2) NOT NULL CHECK (interest_amount > 0),
    journal_id VARCHAR(50) NOT NULL REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL DEFAULT 'POSTED',
    reversed_at TIMESTAMP WITH TIME ZONE,
    reversed_by VARCHAR(150),
    reversal_reason TEXT,
    reversal_journal_id VARCHAR(50) REFERENCES gl_journals_registry(id) ON DELETE RESTRICT,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT loan_interest_accruals_period CHECK (to_date_ad >= from_date_ad),
    CONSTRAINT loan_interest_accruals_status_check CHECK (status IN ('POSTED', 'REVERSED')),
    CONSTRAINT loan_interest_accruals_reversal_shape_check CHECK (
        (status = 'POSTED' AND reversed_at IS NULL AND reversal_journal_id IS NULL AND reversal_reason IS NULL)
        OR (status = 'REVERSED' AND reversed_at IS NOT NULL AND reversal_journal_id IS NOT NULL AND reversal_reason IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_loan_interest_accruals_loan
    ON loan_interest_accruals(loan_id, to_date_ad, id);
CREATE INDEX IF NOT EXISTS idx_loan_transactions_status
    ON loan_transactions(loan_id, status, txn_date_ad);
CREATE INDEX IF NOT EXISTS idx_loan_interest_accruals_status
    ON loan_interest_accruals(loan_id, status, to_date_ad);
CREATE INDEX IF NOT EXISTS idx_loan_interest_accruals_lender
    ON loan_interest_accruals(lender_id, to_date_ad, id);

-- Existing installations receive one safe due row; the next term edit without
-- repayments regenerates the full schedule.
INSERT INTO loan_installments (
    id, loan_id, sequence_number, due_date_ad, due_date_bs,
    principal_due, interest_due, principal_paid, interest_paid, tds_paid
)
SELECT
    'lin-' || md5(l.id), l.id, 1,
    COALESCE(l.maturity_date_ad, l.start_date_ad),
    COALESCE(l.maturity_date_bs, l.start_date_bs),
    l.principal, 0, 0, 0, 0
FROM loans l
WHERE NOT EXISTS (SELECT 1 FROM loan_installments li WHERE li.loan_id = l.id);

-- ============================================================================
-- SCALE-3 read models (mirrors scripts/migrations/0041_read_models.sql).
-- The migration is the change; this baseline keeps a fresh install at the
-- same final shape in one pass. Idempotent, so applying both is a no-op.
-- ============================================================================
--
-- Two aggregates that reporting and the shell read instead of rescanning the
-- append-only sources:
--
--   branch_stock_balances  — the current on-hand position per (branch, product),
--                            derived from `transaction_logs`, the durable
--                            quantity ledger. The ledger stays the audit source;
--                            this table is the O(1) answer to "what is on hand".
--   fiscal_year_balances   — already exists (written atomically by the year-end
--                            close). This migration adds the ability to rebuild
--                            it from the ledger, so a snapshot can be proven
--                            equal to a from-scratch recomputation.
--
-- How the stock model stays correct:
--
--   * A trigger on `transaction_logs` applies the row's own `quantity_after`
--     (plus `unit_cost`) to the model inside the writer's transaction. A
--     rollback therefore removes the ledger row and the model change together —
--     the read model cannot gain a phantom from an aborted write.
--   * The apply is monotonic: an older ledger row that arrives late (backdated
--     import) cannot overwrite a newer position, because the row is only applied
--     when `(source_timestamp, source_txn_id)` is greater than the stored one.
--     That is exactly the ordering `rebuild_branch_stock_balances()` uses, which
--     is why the incremental table and the rebuilt table are identical.
--   * If applying fails (the model is missing, locked for maintenance, or the
--     key violates a constraint), the trigger catches the error and writes the
--     same payload to `read_model_outbox` — durable, replayable, and visible.
--     `flush_read_model_outbox()` applies pending rows and reports what is left.
--
-- Everything is idempotent (IF NOT EXISTS / CREATE OR REPLACE), so a fresh
-- install converges whether it applies schema.sql alone or schema.sql plus this
-- file, and re-running the file is a no-op.

-- 1. The stock read model: one row per branch and product.
CREATE TABLE IF NOT EXISTS branch_stock_balances (
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    quantity INT NOT NULL DEFAULT 0,
    value NUMERIC(16, 2) NOT NULL DEFAULT 0,
    -- The ledger row this position came from. Kept so the rebuild can reproduce
    -- the exact same winner and so a divergence names the row that caused it.
    source_txn_id VARCHAR(100) NOT NULL,
    source_timestamp TIMESTAMP WITH TIME ZONE NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (branch_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_branch_stock_balances_product
    ON branch_stock_balances(product_id);
CREATE INDEX IF NOT EXISTS idx_branch_stock_balances_value
    ON branch_stock_balances(branch_id, value DESC);

-- 2. Durable queue for read-model work that could not be applied inline.
CREATE TABLE IF NOT EXISTS read_model_outbox (
    id BIGSERIAL PRIMARY KEY,
    model VARCHAR(40) NOT NULL,
    key_json JSONB NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    attempts INT NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    applied_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_read_model_outbox_pending
    ON read_model_outbox(model, id)
    WHERE applied_at IS NULL;

-- 3. Apply one ledger position to the stock model. Monotonic: a late, older row
--    never overwrites a newer position. `updated_at` is the ledger row's own
--    timestamp (not now()), so an incremental row and a rebuilt row are equal
--    byte for byte.
CREATE OR REPLACE FUNCTION apply_branch_stock_balance(
    p_branch_id VARCHAR,
    p_product_id VARCHAR,
    p_quantity INT,
    p_unit_cost NUMERIC,
    p_source_txn_id VARCHAR,
    p_source_timestamp TIMESTAMP WITH TIME ZONE
) RETURNS void AS $$
BEGIN
    INSERT INTO branch_stock_balances (
        branch_id, product_id, quantity, value, source_txn_id, source_timestamp, updated_at
    ) VALUES (
        p_branch_id, p_product_id, p_quantity,
        round(COALESCE(p_unit_cost, 0) * p_quantity, 2),
        p_source_txn_id, p_source_timestamp, p_source_timestamp
    )
    ON CONFLICT (branch_id, product_id) DO UPDATE
       SET quantity = EXCLUDED.quantity,
           value = EXCLUDED.value,
           source_txn_id = EXCLUDED.source_txn_id,
           source_timestamp = EXCLUDED.source_timestamp,
           updated_at = EXCLUDED.updated_at
     WHERE (branch_stock_balances.source_timestamp, branch_stock_balances.source_txn_id)
           < (EXCLUDED.source_timestamp, EXCLUDED.source_txn_id);
END;
$$ LANGUAGE plpgsql;

-- 4. Enqueue a read-model write that could not be applied inline.
CREATE OR REPLACE FUNCTION enqueue_read_model_write(
    p_model VARCHAR,
    p_key JSONB,
    p_payload JSONB,
    p_error TEXT
) RETURNS BIGINT AS $$
DECLARE
    v_id BIGINT;
BEGIN
    INSERT INTO read_model_outbox (model, key_json, payload, last_error)
    VALUES (p_model, p_key, p_payload, p_error)
    RETURNING id INTO v_id;
    RETURN v_id;
END;
$$ LANGUAGE plpgsql;

-- 5. Keep the stock model in step with the ledger. Same transaction, so a
--    rollback takes both. A failure here is queued, never dropped.
CREATE OR REPLACE FUNCTION sync_branch_stock_balance() RETURNS trigger AS $$
BEGIN
    IF NEW.branch_id IS NULL OR NEW.product_id IS NULL THEN
        RETURN NEW;
    END IF;
    BEGIN
        PERFORM apply_branch_stock_balance(
            NEW.branch_id, NEW.product_id, NEW.quantity_after, NEW.unit_cost,
            NEW.id, NEW.timestamp_ad
        );
    EXCEPTION WHEN OTHERS THEN
        PERFORM enqueue_read_model_write(
            'stock_balance',
            jsonb_build_object('branchId', NEW.branch_id, 'productId', NEW.product_id),
            jsonb_build_object(
                'quantity', NEW.quantity_after,
                'unitCost', NEW.unit_cost,
                'sourceTxnId', NEW.id,
                'sourceTimestamp', NEW.timestamp_ad
            ),
            SQLERRM
        );
    END;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_transaction_logs_stock_balance
    AFTER INSERT ON transaction_logs
    FOR EACH ROW EXECUTE FUNCTION sync_branch_stock_balance();

-- 6. Rebuild the stock model from the ledger. The DISTINCT ON ordering is the
--    same (timestamp, id) ordering the trigger's monotonic guard converges to.
CREATE OR REPLACE FUNCTION rebuild_branch_stock_balances() RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    TRUNCATE branch_stock_balances;
    INSERT INTO branch_stock_balances (
        branch_id, product_id, quantity, value, source_txn_id, source_timestamp, updated_at
    )
    SELECT latest.branch_id,
           latest.product_id,
           latest.quantity_after,
           round(COALESCE(latest.unit_cost, 0) * latest.quantity_after, 2),
           latest.id,
           latest.timestamp_ad,
           latest.timestamp_ad
      FROM (
        SELECT DISTINCT ON (t.branch_id, t.product_id)
               t.branch_id, t.product_id, t.quantity_after, t.unit_cost, t.id, t.timestamp_ad
          FROM transaction_logs t
         WHERE t.branch_id IS NOT NULL
           AND t.product_id IS NOT NULL
         ORDER BY t.branch_id, t.product_id, t.timestamp_ad DESC, t.id DESC
      ) latest;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- 7. Rebuild a closed year's snapshot from the ledger. The close writes these
--    rows once, inside its transaction; this recomputes them with the same
--    definition: the cumulative posted position through the year end, excluding
--    that year's own closing journal, plus that closing journal's effect. The
--    immutability trigger is honoured through the documented purge switch, which
--    is transaction-local, so a failed rebuild leaves the snapshot untouched.
CREATE OR REPLACE FUNCTION rebuild_fiscal_year_balances(p_fiscal_year_id VARCHAR) RETURNS BIGINT AS $$
DECLARE
    v_start DATE;
    v_end DATE;
    v_count BIGINT;
BEGIN
    SELECT start_date_ad, end_date_ad INTO v_start, v_end
      FROM fiscal_years WHERE id = p_fiscal_year_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'fiscal year % does not exist', p_fiscal_year_id
            USING ERRCODE = 'no_data_found';
    END IF;

    PERFORM set_config('inventory.allow_ledger_purge', 'on', true);
    DELETE FROM fiscal_year_balances WHERE fiscal_year_id = p_fiscal_year_id;

    INSERT INTO fiscal_year_balances (
        fiscal_year_id, branch_id, account_id, account_code, account_name, account_type,
        opening_balance, period_debit, period_credit,
        pre_close_debit, pre_close_credit, pre_close_balance,
        close_debit, close_credit, post_close_balance
    )
    WITH opening AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.journal_date_ad < v_start
         GROUP BY l.branch_id, l.account_id
    ), pre AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.journal_date_ad <= v_end
           AND NOT (j.source_type = 'YEAR_END_CLOSE' AND j.source_id = p_fiscal_year_id)
         GROUP BY l.branch_id, l.account_id
    ), closing AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.source_type = 'YEAR_END_CLOSE'
           AND j.source_id = p_fiscal_year_id
         GROUP BY l.branch_id, l.account_id
    ), keys AS (
        SELECT branch_id, account_id FROM opening
        UNION
        SELECT branch_id, account_id FROM pre
        UNION
        SELECT branch_id, account_id FROM closing
    )
    SELECT p_fiscal_year_id,
           k.branch_id,
           k.account_id,
           a.code,
           a.name,
           g.account_type,
           round(COALESCE(op.debit, 0) - COALESCE(op.credit, 0), 2),
           round(
               COALESCE(pre.debit, 0) - COALESCE(op.debit, 0) + COALESCE(closing.debit, 0),
               2
           ),
           round(
               COALESCE(pre.credit, 0) - COALESCE(op.credit, 0) + COALESCE(closing.credit, 0),
               2
           ),
           COALESCE(pre.debit, 0),
           COALESCE(pre.credit, 0),
           round(COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0), 2),
           COALESCE(closing.debit, 0),
           COALESCE(closing.credit, 0),
           round(
               COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0)
               + COALESCE(closing.debit, 0) - COALESCE(closing.credit, 0),
               2
           )
      FROM keys k
      LEFT JOIN opening op ON op.branch_id = k.branch_id AND op.account_id = k.account_id
      LEFT JOIN pre ON pre.branch_id = k.branch_id AND pre.account_id = k.account_id
      LEFT JOIN closing ON closing.branch_id = k.branch_id AND closing.account_id = k.account_id
      JOIN gl_accounts a ON a.id = k.account_id
      JOIN gl_account_groups g ON g.id = a.group_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- 8. Replay queued read-model work. Reports how much is still pending, so a
--    stuck queue is a number an operator can watch rather than a mystery.
CREATE OR REPLACE FUNCTION flush_read_model_outbox(p_limit INT DEFAULT 100)
RETURNS TABLE (applied BIGINT, failed BIGINT, remaining BIGINT) AS $$
DECLARE
    r RECORD;
    v_applied BIGINT := 0;
    v_failed BIGINT := 0;
BEGIN
    FOR r IN
        SELECT * FROM read_model_outbox
         WHERE applied_at IS NULL
         ORDER BY id
         LIMIT GREATEST(p_limit, 1)
         FOR UPDATE SKIP LOCKED
    LOOP
        BEGIN
            IF r.model = 'stock_balance' THEN
                PERFORM apply_branch_stock_balance(
                    r.key_json->>'branchId',
                    r.key_json->>'productId',
                    (r.payload->>'quantity')::int,
                    (r.payload->>'unitCost')::numeric,
                    r.payload->>'sourceTxnId',
                    (r.payload->>'sourceTimestamp')::timestamptz
                );
            ELSIF r.model = 'fiscal_year_balances' THEN
                PERFORM rebuild_fiscal_year_balances(r.key_json->>'fiscalYearId');
            ELSE
                RAISE EXCEPTION 'unknown read model %', r.model;
            END IF;
            UPDATE read_model_outbox
               SET applied_at = CURRENT_TIMESTAMP,
                   attempts = attempts + 1,
                   last_error = NULL
             WHERE id = r.id;
            v_applied := v_applied + 1;
        EXCEPTION WHEN OTHERS THEN
            UPDATE read_model_outbox
               SET attempts = attempts + 1,
                   last_error = SQLERRM
             WHERE id = r.id;
            v_failed := v_failed + 1;
        END;
    END LOOP;

    RETURN QUERY
        SELECT v_applied,
               v_failed,
               (SELECT count(*) FROM read_model_outbox WHERE applied_at IS NULL);
END;
$$ LANGUAGE plpgsql;

-- 9. Backfill existing installs: the trigger only sees new ledger rows, so the
--    first boot after this migration (or the migration itself) must seed the
--    model from the ledger. `rebuild_branch_stock_balances()` is exactly that,
--    and it is idempotent, so it is safe here and in the rebuild command.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM branch_stock_balances) THEN
        PERFORM rebuild_branch_stock_balances();
    END IF;
END $$;

-- Round 14 Part C — partner API keys (mirrors scripts/migrations/0043_api_keys.sql).

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  key_prefix VARCHAR(40) NOT NULL UNIQUE,
  secret_hash CHAR(64) NOT NULL,
  operations TEXT[] NOT NULL,
  read_only BOOLEAN NOT NULL DEFAULT TRUE,
  branch_ids TEXT[] NOT NULL DEFAULT '{}',
  rpm_limit INTEGER CHECK (rpm_limit IS NULL OR (rpm_limit >= 1 AND rpm_limit <= 100000)),
  cidr_allowlist TEXT[] NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  revoked_at TIMESTAMPTZ,
  revoked_by VARCHAR(200),
  created_by VARCHAR(200) NOT NULL,
  created_by_email VARCHAR(200),
  rotated_from UUID REFERENCES api_keys(id),
  last_used_at TIMESTAMPTZ,
  last_used_ip VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT api_keys_operations_nonempty CHECK (cardinality(operations) > 0)
);

CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys (key_prefix);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys (is_active, expires_at);

CREATE TABLE IF NOT EXISTS api_key_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  api_key_id UUID NOT NULL,
  action VARCHAR(20) NOT NULL CHECK (action IN ('CREATE', 'ROTATE', 'REVOKE')),
  actor VARCHAR(200) NOT NULL,
  actor_email VARCHAR(200),
  ip VARCHAR(64),
  user_agent VARCHAR(400),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_api_key_audit_key ON api_key_audit_logs (api_key_id, created_at DESC);

-- The usage log is an audit trail, not mutable state: UPDATE and DELETE are
-- refused. The transaction-local purge switch the ledger tests already use is
-- the only escape (it is `on` only inside the guarded test/repair transactions).
CREATE OR REPLACE FUNCTION api_key_audit_logs_append_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('inventory.allow_ledger_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'api_key_audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_api_key_audit_logs_append_only ON api_key_audit_logs;
CREATE TRIGGER trg_api_key_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON api_key_audit_logs
  FOR EACH ROW EXECUTE FUNCTION api_key_audit_logs_append_only();

-- Field capture (migration 0044): technician work orders.
CREATE SEQUENCE IF NOT EXISTS field_work_order_no_seq;

CREATE TABLE IF NOT EXISTS field_work_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_no VARCHAR(40) NOT NULL UNIQUE,
  branch_id VARCHAR(40) NOT NULL REFERENCES branches(id),
  customer_id VARCHAR(40) NOT NULL REFERENCES customer_records(id),
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('INSTALL', 'SERVICE', 'DISCONNECT')),
  status VARCHAR(16) NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'ASSIGNED', 'COMPLETED', 'CANCELLED')),
  technician_id VARCHAR(40) REFERENCES employees(id),
  technician_name VARCHAR(200),
  scheduled_date_ad DATE NOT NULL,
  scheduled_date_bs TEXT,
  ont_serial VARCHAR(64),
  router_serial VARCHAR(64),
  ip_address VARCHAR(64),
  plan_name VARCHAR(120),
  notes VARCHAR(1000) NOT NULL DEFAULT '',
  completion_notes VARCHAR(1000),
  completed_at TIMESTAMPTZ,
  created_by VARCHAR(200) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Optimistic concurrency for the mobile offline queue: the phone downloads a
  -- row_version and must send it back to complete the job (409 when stale).
  row_version INT NOT NULL DEFAULT 1,
  -- An authorised dispatch override: the reason, who waived the rule, when, and
  -- which rules were waived (`NO_ROSTER_SEAT`, `DAILY_JOB_CAP`).
  dispatch_override_reason VARCHAR(500),
  dispatch_override_by VARCHAR(200),
  dispatch_override_at TIMESTAMPTZ,
  dispatch_override_rules TEXT[] NOT NULL DEFAULT '{}',
  CONSTRAINT field_work_orders_completion_state
    CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
  CONSTRAINT field_work_orders_assigned_needs_technician
    CHECK (status <> 'ASSIGNED' OR technician_name IS NOT NULL),
  CONSTRAINT field_work_orders_override_shape CHECK (
    (dispatch_override_reason IS NULL AND dispatch_override_by IS NULL
      AND dispatch_override_at IS NULL AND cardinality(dispatch_override_rules) = 0)
    OR (dispatch_override_reason IS NOT NULL AND dispatch_override_by IS NOT NULL
      AND dispatch_override_at IS NOT NULL AND cardinality(dispatch_override_rules) > 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_field_work_orders_branch_date
  ON field_work_orders (branch_id, scheduled_date_ad DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_field_work_orders_status
  ON field_work_orders (status, scheduled_date_ad);
CREATE INDEX IF NOT EXISTS idx_field_work_orders_technician_day
  ON field_work_orders (technician_id, scheduled_date_ad)
  WHERE technician_id IS NOT NULL;

-- Proof of work: the photo or signature a technician captured on site, stored
-- with the point and time the device reported. Content-addressed per order, so
-- a re-sent queue item is the same capture rather than a second one.
CREATE TABLE IF NOT EXISTS field_work_order_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id UUID NOT NULL REFERENCES field_work_orders(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('PHOTO', 'SIGNATURE')),
  content_type VARCHAR(60) NOT NULL
    CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size INT NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
  sha256 CHAR(64) NOT NULL,
  data_base64 TEXT NOT NULL,
  caption VARCHAR(200),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  captured_by VARCHAR(200) NOT NULL,
  latitude NUMERIC(9, 6) CHECK (latitude IS NULL OR (latitude BETWEEN -90 AND 90)),
  longitude NUMERIC(9, 6) CHECK (longitude IS NULL OR (longitude BETWEEN -180 AND 180)),
  accuracy_meters NUMERIC(8, 2) CHECK (accuracy_meters IS NULL OR accuracy_meters >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_field_work_order_evidence_capture
  ON field_work_order_evidence (work_order_id, sha256);
CREATE INDEX IF NOT EXISTS idx_field_work_order_evidence_order
  ON field_work_order_evidence (work_order_id, created_at DESC);

-- ==========================================
-- 30. Employee stock custody (per-person ledger)
-- ==========================================
-- `employee_stock_movements` is append-only and is the truth; the holdings row
-- is its projection, rebuilt in the same transaction as every movement.
CREATE TABLE IF NOT EXISTS employee_stock_movements (
    id BIGSERIAL PRIMARY KEY,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    movement_type VARCHAR(16) NOT NULL CHECK (movement_type IN ('ISSUE', 'RETURN', 'CONSUME', 'TRANSFER', 'TRANSFER_OUT', 'TRANSFER_IN', 'LOSS')),
    quantity INT NOT NULL CHECK (quantity > 0),
    work_order_id UUID REFERENCES field_work_orders(id) ON DELETE SET NULL,
    reason TEXT,
    actor VARCHAR(200) NOT NULL,
    -- The other person in a custody transfer, and the group that pairs the two
    -- appends (OUT on the giver, IN on the receiver).
    counterparty_employee_id VARCHAR(50) REFERENCES employees(id) ON DELETE RESTRICT,
    transfer_group_id UUID,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- The document that issued these units (NULL for the panel/phone
    -- movements), so a reversal names exactly the rows it returns.
    custody_group_id UUID,
    -- The cost this movement moved at (weighted average at issue, the person's
    -- moving average at every release) and whether it posted or reversed its own
    -- journal. A stock-operation issue keeps value_posted FALSE because that
    -- document posts the value; see migrations/0081.
    unit_cost NUMERIC(12, 2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
    value_posted BOOLEAN NOT NULL DEFAULT FALSE,
    CONSTRAINT employee_stock_loss_needs_reason
      CHECK (movement_type <> 'LOSS' OR (reason IS NOT NULL AND length(btrim(reason)) > 0)),
    CONSTRAINT employee_stock_transfer_shape CHECK (
      (movement_type NOT IN ('TRANSFER_OUT', 'TRANSFER_IN')
        AND counterparty_employee_id IS NULL AND transfer_group_id IS NULL)
      OR (movement_type IN ('TRANSFER_OUT', 'TRANSFER_IN')
        AND counterparty_employee_id IS NOT NULL AND transfer_group_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_employee_stock_movements_transfer
  ON employee_stock_movements (transfer_group_id)
  WHERE transfer_group_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_employee_stock_movements_employee
  ON employee_stock_movements (employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_employee_stock_movements_product
  ON employee_stock_movements (product_id, branch_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_employee_stock_movements_custody_group
  ON employee_stock_movements (custody_group_id)
  WHERE custody_group_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_employee_stock_movements_employee_type
  ON employee_stock_movements (employee_id, product_id, branch_id, movement_type);

CREATE TABLE IF NOT EXISTS employee_stock_holdings (
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    quantity INT NOT NULL DEFAULT 0 CHECK (quantity >= 0),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (employee_id, product_id, branch_id)
);

CREATE INDEX IF NOT EXISTS idx_employee_stock_holdings_branch
  ON employee_stock_holdings (branch_id, employee_id);

-- Which device serials each custody movement carried (mirror of
-- scripts/migrations/0060_serial_custody.sql). The register keeps the unit's
-- live state; this table is the document trail: "this movement moved SN-x".
CREATE TABLE IF NOT EXISTS employee_stock_movement_serials (
  movement_id BIGINT NOT NULL REFERENCES employee_stock_movements(id) ON DELETE CASCADE,
  device_serial VARCHAR(100) NOT NULL,
  product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  PRIMARY KEY (movement_id, device_serial)
);

CREATE INDEX IF NOT EXISTS idx_employee_stock_movement_serials_serial
  ON employee_stock_movement_serials (lower(device_serial));

-- ==========================================
-- Product price history
-- ==========================================
-- A price change is a business event: a quotation is honoured or a margin is
-- explained by it. The history rows are written by the product master update
-- path, one row per field that actually changed, and are never edited.
CREATE TABLE IF NOT EXISTS product_price_history (
    id VARCHAR(60) PRIMARY KEY,
    product_id VARCHAR(50) NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    field VARCHAR(20) NOT NULL CHECK (field IN ('COST_PRICE', 'SELLING_PRICE')),
    old_value NUMERIC(12, 2) NOT NULL,
    new_value NUMERIC(12, 2) NOT NULL,
    changed_by VARCHAR(150),
    changed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_product_price_history_product
  ON product_price_history (product_id, changed_at DESC);

-- ==========================================
-- Party reconciliation
-- ==========================================
-- A reconciliation session snapshots one party's posted subledger lines for a
-- period and records the balance the party's own statement claims. Matching is
-- per line; the session is locked once both sides have been compared.
CREATE TABLE IF NOT EXISTS party_reconciliation_sessions (
    id VARCHAR(60) PRIMARY KEY,
    party_type VARCHAR(10) NOT NULL CHECK (party_type IN ('CUSTOMER', 'SUPPLIER')),
    party_id VARCHAR(100) NOT NULL,
    party_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    from_date_ad DATE NOT NULL,
    from_date_bs VARCHAR(20) NOT NULL,
    to_date_ad DATE NOT NULL,
    to_date_bs VARCHAR(20) NOT NULL,
    -- The closing balance on the statement the party sent. NULL means the
    -- statement has not been received yet, not a zero balance.
    statement_closing_balance NUMERIC(14, 2),
    notes TEXT,
    status VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LOCKED')),
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    locked_at TIMESTAMP WITH TIME ZONE,
    locked_by VARCHAR(150),
    CONSTRAINT party_reconciliation_period_check CHECK (from_date_ad <= to_date_ad)
);

-- One open reconciliation per party: a second one would compare the same books
-- twice and disagree with itself.
CREATE UNIQUE INDEX IF NOT EXISTS party_reconciliation_one_open
  ON party_reconciliation_sessions (party_type, party_id)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_party_reconciliation_branch
  ON party_reconciliation_sessions (branch_id, created_at DESC);

CREATE TABLE IF NOT EXISTS party_reconciliation_lines (
    id VARCHAR(60) PRIMARY KEY,
    session_id VARCHAR(60) NOT NULL REFERENCES party_reconciliation_sessions(id) ON DELETE CASCADE,
    sort_order INT NOT NULL DEFAULT 0,
    entry_date_ad DATE NOT NULL,
    entry_date_bs VARCHAR(20) NOT NULL,
    reference VARCHAR(120),
    particulars VARCHAR(300),
    debit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    matched BOOLEAN NOT NULL DEFAULT FALSE,
    note TEXT,
    CONSTRAINT party_reconciliation_lines_one_sided CHECK (
        debit >= 0 AND credit >= 0 AND
        ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0) OR (debit = 0 AND credit = 0))
    )
);

CREATE INDEX IF NOT EXISTS idx_party_reconciliation_lines_session
  ON party_reconciliation_lines (session_id, sort_order);

-- A cheque the office records by hand: the instrument is written and handed
-- over before anything is posted, and it may never belong to an invoice at all.
-- The voucher is therefore optional by design (journal-bearing cheques are
-- derived from gl_journals, not stored here), and the row owns only what the
-- cheque book knows: number, date, payee, bank, amount and whether the bank has
-- since cleared it.
CREATE TABLE IF NOT EXISTS cheque_instruments (
    id VARCHAR(60) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    cheque_no VARCHAR(100) NOT NULL,
    cheque_date_ad DATE NOT NULL,
    cheque_date_bs VARCHAR(20) NOT NULL,
    direction VARCHAR(10) NOT NULL DEFAULT 'ISSUED'
        CHECK (direction IN ('ISSUED', 'RECEIVED')),
    party VARCHAR(200) NOT NULL,
    party_id VARCHAR(100),
    bank_name VARCHAR(120),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    -- CLEARED is the operator's record of the bank advice; PENDING is never
    -- stored, it is derived from a cheque date that is still in the future.
    -- CANCELLED keeps a cheque whose settlement turned out to be cash: the
    -- number never disappears from the book, it stops counting as money.
    status VARCHAR(10) NOT NULL DEFAULT 'UNCLEARED'
        CHECK (status IN ('UNCLEARED', 'CLEARED', 'CANCELLED')),
    memo VARCHAR(500),
    -- The credit invoice/bill this instrument arrived with, if any.
    source_doc_type VARCHAR(20)
        CHECK (source_doc_type IS NULL OR source_doc_type IN ('SALES_INVOICE', 'PURCHASE_INVOICE')),
    source_doc_id VARCHAR(50),
    source_doc_no VARCHAR(100),
    -- The day the bank cleared it, and the day an operator cancelled it.
    cleared_on DATE,
    cancel_reason VARCHAR(500),
    cancelled_on DATE,
    -- The journal that settled the invoice when the cleared cheque was posted.
    posted_journal_id VARCHAR(50),
    settlement_account_id VARCHAR(50),
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT cheque_instruments_number_unique UNIQUE (branch_id, cheque_no)
);

CREATE INDEX IF NOT EXISTS idx_cheque_instruments_date
  ON cheque_instruments (cheque_date_ad, cheque_no);
CREATE INDEX IF NOT EXISTS idx_cheque_instruments_source_doc
  ON cheque_instruments (source_doc_type, source_doc_id);
CREATE INDEX IF NOT EXISTS idx_cheque_instruments_status
  ON cheque_instruments (branch_id, status, cheque_date_ad);

-- ==========================================
-- 30b. Read-model coverage seal
-- ==========================================
-- A closed-year statement snapshot is immutable once written, but a manual
-- purge or partial restore could leave only some of its rows. The close and
-- every rebuild write the row count here in the same transaction as the rows;
-- the statement resolver refuses a snapshot whose present row count differs.
ALTER TABLE fiscal_years ADD COLUMN IF NOT EXISTS snapshot_row_count INTEGER;

CREATE OR REPLACE FUNCTION rebuild_fiscal_year_balances(p_fiscal_year_id VARCHAR) RETURNS BIGINT AS $$
DECLARE
    v_start DATE;
    v_end DATE;
    v_count BIGINT;
BEGIN
    SELECT start_date_ad, end_date_ad INTO v_start, v_end
      FROM fiscal_years WHERE id = p_fiscal_year_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'fiscal year % does not exist', p_fiscal_year_id
            USING ERRCODE = 'no_data_found';
    END IF;

    PERFORM set_config('inventory.allow_ledger_purge', 'on', true);
    DELETE FROM fiscal_year_balances WHERE fiscal_year_id = p_fiscal_year_id;

    INSERT INTO fiscal_year_balances (
        fiscal_year_id, branch_id, account_id, account_code, account_name, account_type,
        opening_balance, period_debit, period_credit,
        pre_close_debit, pre_close_credit, pre_close_balance,
        close_debit, close_credit, post_close_balance
    )
    WITH opening AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.journal_date_ad < v_start
         GROUP BY l.branch_id, l.account_id
    ), pre AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.journal_date_ad <= v_end
           AND NOT (j.source_type = 'YEAR_END_CLOSE' AND j.source_id = p_fiscal_year_id)
         GROUP BY l.branch_id, l.account_id
    ), closing AS (
        SELECT l.branch_id,
               l.account_id,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit
          FROM gl_journal_lines l
          JOIN gl_journals j ON j.id = l.journal_id
         WHERE j.status = 'POSTED'
           AND j.source_type = 'YEAR_END_CLOSE'
           AND j.source_id = p_fiscal_year_id
         GROUP BY l.branch_id, l.account_id
    ), keys AS (
        SELECT branch_id, account_id FROM opening
        UNION
        SELECT branch_id, account_id FROM pre
        UNION
        SELECT branch_id, account_id FROM closing
    )
    SELECT p_fiscal_year_id,
           k.branch_id,
           k.account_id,
           a.code,
           a.name,
           g.account_type,
           round(COALESCE(op.debit, 0) - COALESCE(op.credit, 0), 2),
           round(
               COALESCE(pre.debit, 0) - COALESCE(op.debit, 0) + COALESCE(closing.debit, 0),
               2
           ),
           round(
               COALESCE(pre.credit, 0) - COALESCE(op.credit, 0) + COALESCE(closing.credit, 0),
               2
           ),
           COALESCE(pre.debit, 0),
           COALESCE(pre.credit, 0),
           round(COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0), 2),
           COALESCE(closing.debit, 0),
           COALESCE(closing.credit, 0),
           round(
               COALESCE(pre.debit, 0) - COALESCE(pre.credit, 0)
               + COALESCE(closing.debit, 0) - COALESCE(closing.credit, 0),
               2
           )
      FROM keys k
      LEFT JOIN opening op ON op.branch_id = k.branch_id AND op.account_id = k.account_id
      LEFT JOIN pre ON pre.branch_id = k.branch_id AND pre.account_id = k.account_id
      LEFT JOIN closing ON closing.branch_id = k.branch_id AND closing.account_id = k.account_id
      JOIN gl_accounts a ON a.id = k.account_id
      JOIN gl_account_groups g ON g.id = a.group_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    UPDATE fiscal_years
       SET snapshot_row_count = v_count
     WHERE id = p_fiscal_year_id;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- ==========================================
-- 31. Accounting read models (period and party balances)
-- ==========================================
-- Mirrors scripts/migrations/0047_gl_period_balances.sql exactly: the
-- baseline and the numbered migration must produce the same install.
-- SCALE-3 follow-up: the two accounting read models the audit still listed as
-- missing — `gl_period_balances` and `gl_party_period_balances`.
--
-- Why these exist:
--
--   gl_period_balances       — one row per branch × account × period, with the
--                              signed opening balance, the period's turnover and
--                              the closing balance. Trial balance, balance sheet
--                              and P&L read this instead of scanning every
--                              `gl_journal_lines` row ever posted.
--   gl_party_period_balances — the same shape per control account × party. AR
--                              aging and dunning read it; it is NOT a second
--                              receivables ledger, it is the subledger's period
--                              projection.
--
-- How correctness is kept (the `branch_stock_balances` pattern):
--
--   * The ledger stays the only truth. Both models are recomputed FROM the
--     ledger, never accumulated in code, so a replay cannot double-count.
--   * Maintenance is a statement-level trigger on the append-only source
--     (`gl_journal_lines`, `gl_subledger_entries`), inside the writer's
--     transaction: a rollback removes the ledger rows and the model change
--     together. `REFERENCING NEW/OLD TABLE` gives one recompute per affected
--     (branch, account) instead of one per line, so a 1,141-line payroll journal
--     costs the same as a two-line one per account.
--   * One function defines the rows (`gl_period_balance_rows`,
--     `gl_party_period_balance_rows`). The incremental refresh, the rebuild and
--     the operator command all read that one definition, which is why the
--     maintained table and a from-scratch rebuild agree byte for byte including
--     `updated_at` (the last source row's `created_at`, never `now()`).
--   * If an apply fails (a row locked by a concurrent reader, maintenance, a
--     constraint), the trigger queues the key in `read_model_outbox` and
--     `flush_read_model_outbox()` replays it — durable and observable, never
--     dropped.
--
-- Sign convention is debit-positive (`debit - credit`), matching
-- `ACCOUNT_BALANCE_ROWS_SQL`; opening = everything in earlier periods for the
-- same branch/account/party, closing = opening + period_debit - period_credit.
--
-- Everything is idempotent (`IF NOT EXISTS` / `CREATE OR REPLACE`), so a fresh
-- install converges whether it applies schema.sql alone or schema.sql plus this
-- file, and re-running the file is a no-op.

-- 1. Account × branch × period.
-- 0050 mobile + partner integration mirror
-- (identical DDL to scripts/migrations/0050_mobile_and_integration.sql)

-- ==========================================
-- Fixed asset lifecycle events (Phase 4 review queue)
-- ==========================================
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
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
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
    prior_event_id UUID REFERENCES asset_lifecycle_events(id) ON DELETE SET NULL,
    original_install_date_ad DATE,
    original_install_date_bs VARCHAR(20),
    warranty_end_date_ad DATE,
    warranty_end_date_bs VARCHAR(20),
    source VARCHAR(16) NOT NULL CHECK (source IN ('MOBILE','WEB','SYSTEM')),
    source_ref VARCHAR(120) NOT NULL,
    idempotency_key VARCHAR(200) NOT NULL,
    requested_by VARCHAR(150) NOT NULL,
    reviewed_by VARCHAR(150),
    reviewed_at TIMESTAMP WITH TIME ZONE,
    review_note VARCHAR(500),
    rejection_reason VARCHAR(500),
    applied_at TIMESTAMP WITH TIME ZONE,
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
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_queue
    ON asset_lifecycle_events (branch_id, occurred_on_ad DESC)
    WHERE status = 'PENDING_REVIEW';
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_asset
    ON asset_lifecycle_events (asset_id, occurred_on_ad DESC);
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_serial
    ON asset_lifecycle_events (lower(device_serial));
CREATE INDEX IF NOT EXISTS idx_asset_lifecycle_status
    ON asset_lifecycle_events (status, occurred_on_ad DESC);

-- ==========================================
-- Custody register (Phase 4)
-- ==========================================
CREATE OR REPLACE VIEW v_serial_custody AS
SELECT
    s.device_serial,
    s.product_id,
    s.product_name,
    s.branch_id,
    s.status,
    s.location_kind,
    s.location_id,
    loc.name AS location_name,
    s.customer_id,
    s.customer_name,
    s.holder_employee_id,
    s.installed_date_ad,
    s.installed_date_bs,
    COALESCE(s.vendor_warranty_expiry_ad, vendor.end_date_ad) AS vendor_warranty_expiry_ad,
    seller.end_date_ad AS seller_warranty_expiry_ad,
    seller.start_date_ad AS seller_warranty_start_ad,
    s.updated_at
FROM serial_log s
LEFT JOIN locations loc
    ON loc.id = s.location_id
LEFT JOIN LATERAL (
    SELECT w.end_date_ad
      FROM warranty_coverages w
     WHERE w.serial_number = s.device_serial
       AND w.coverage_type = 'VENDOR'
       AND w.is_current
     LIMIT 1
) vendor ON TRUE
LEFT JOIN LATERAL (
    SELECT w.end_date_ad, w.start_date_ad
      FROM warranty_coverages w
     WHERE w.serial_number = s.device_serial
       AND w.coverage_type = 'SELLER'
       AND w.is_current
     LIMIT 1
) seller ON TRUE;

-- ==========================================
-- 0050 — mobile client backend + external partner integration spine.
--
-- Two surfaces get their storage here, and they share one rule: a write that
-- arrives from outside this application is idempotent, keeps its own identity
-- mapping, and lands in a domain table that this ERP owns. Nothing here lets a
-- partner or a phone write a ledger row directly; the services do that through
-- the same postJournal/stock paths the web UI uses.
--
-- Mobile (PulseHR /api/v1):
--   mobile_devices, mobile_refresh_tokens, mobile_fcm_tokens,
--   employee_shift_roster, hr_attendance_proofs, hr_expense_claims,
--   hr_delegations, company_announcements, employee_location_breadcrumbs,
--   mobile_change_log
--   and hr_attendance.source learns MOBILE.
--
-- Integration (/api/partner/v1):
--   integration_partners, external_refs, integration_inbox, integration_outbox,
--   integration_delivery_attempts, service_invoices, service_invoice_lines,
--   stock_consumption_events
--   plus the shared idempotency_keys table both surfaces use.
--
-- service_invoices exists because a subscription is not a stock movement:
-- sales_invoices deducts branch stock for every line (SI_DEDUCT_STOCK_SQL) and
-- refuses the document when the stock is absent, so a package sale cannot ride
-- that table without inventing inventory. These documents post AR + tax +
-- service revenue through postJournal and never touch stock.


-- ---------------------------------------------------------------------------
-- Mobile client
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS mobile_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id VARCHAR(120) NOT NULL UNIQUE,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  model_name VARCHAR(120) NOT NULL DEFAULT '',
  app_version VARCHAR(40) NOT NULL DEFAULT '',
  bound_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  approved_by VARCHAR(200)
);

CREATE INDEX IF NOT EXISTS idx_mobile_devices_employee
  ON mobile_devices (employee_id, bound_at DESC);

-- The geofence the phone's punch is checked against. `branches` carries no
-- coordinates, and putting them here keeps branch master data untouched. A
-- branch without a row has no geofence requirement (a head-office desk worker),
-- which the punch service states in its response instead of inventing a radius.
CREATE TABLE IF NOT EXISTS branch_geofences (
  branch_id VARCHAR(50) PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
  latitude NUMERIC(10, 6) NOT NULL,
  longitude NUMERIC(10, 6) NOT NULL,
  radius_meters INTEGER NOT NULL DEFAULT 150 CHECK (radius_meters BETWEEN 10 AND 20000),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mobile_refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id VARCHAR(50) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id VARCHAR(120) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mobile_refresh_tokens_user
  ON mobile_refresh_tokens (user_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS mobile_fcm_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id VARCHAR(120) NOT NULL DEFAULT '',
  fcm_token TEXT NOT NULL UNIQUE,
  platform VARCHAR(20) NOT NULL DEFAULT 'ANDROID',
  topics TEXT[] NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mobile_fcm_tokens_employee
  ON mobile_fcm_tokens (employee_id, is_active);

-- The roster the app shows on the home screen. `hr_shifts` is the shift
-- definition; this is one employee's assignment on one date.
CREATE TABLE IF NOT EXISTS employee_shift_roster (
  id VARCHAR(60) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_id VARCHAR(50) NOT NULL REFERENCES hr_shifts(id) ON DELETE RESTRICT,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  shift_date_ad DATE NOT NULL,
  -- Dual-date pairing (finance AD/BS guard): the roster row carries the BS half
  -- of its shift date, derived server-side like every other business date.
  shift_date_bs VARCHAR(20),
  source VARCHAR(20) NOT NULL DEFAULT 'ROSTER',
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (employee_id, shift_date_ad, shift_id)
);

CREATE INDEX IF NOT EXISTS idx_employee_shift_roster_date
  ON employee_shift_roster (employee_id, shift_date_ad DESC);

-- GEO proof of a mobile punch. One row per attendance row: the coordinates are
-- what the server evaluated, not what the client claimed it evaluated.
CREATE TABLE IF NOT EXISTS hr_attendance_proofs (
  attendance_id VARCHAR(50) PRIMARY KEY REFERENCES hr_attendance(id) ON DELETE CASCADE,
  latitude NUMERIC(10, 6) NOT NULL,
  longitude NUMERIC(10, 6) NOT NULL,
  distance_meters NUMERIC(10, 2) NOT NULL,
  gps_accuracy_meters NUMERIC(8, 2),
  wifi_bssid VARCHAR(64),
  device_id VARCHAR(120),
  device_time_epoch_ms BIGINT,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  inside_geofence BOOLEAN NOT NULL DEFAULT TRUE,
  integrity_status VARCHAR(20) NOT NULL DEFAULT 'VERIFIED'
    CHECK (integrity_status IN ('VERIFIED', 'SUSPECT', 'REJECTED', 'HELD')),
  risk_score INT NOT NULL DEFAULT 0 CHECK (risk_score BETWEEN 0 AND 100),
  integrity_notes VARCHAR(500),
  -- v2: the verdict the server returned, and its reason when a supervisor must
  -- look at the punch. A punch is never deleted for being suspicious.
  verdict VARCHAR(20) NOT NULL DEFAULT 'ACCEPTED'
    CHECK (verdict IN ('ACCEPTED', 'FLAGGED', 'HELD')),
  held_reason VARCHAR(200),
  clock_skew_ms BIGINT,
  reviewed_at TIMESTAMPTZ,
  reviewed_by VARCHAR(200),
  review_note VARCHAR(500)
);

CREATE TABLE IF NOT EXISTS hr_expense_claims (
  id VARCHAR(60) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  category VARCHAR(60) NOT NULL,
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'NPR',
  ticket_code VARCHAR(60),
  description VARCHAR(500) NOT NULL DEFAULT '',
  receipt_attached BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(20) NOT NULL DEFAULT 'SUBMITTED'
    CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED', 'PAID')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by VARCHAR(200),
  decision_note VARCHAR(500),
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT hr_expense_claims_decision_state
    CHECK ((status = 'SUBMITTED') = (decided_at IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_hr_expense_claims_employee
  ON hr_expense_claims (employee_id, submitted_at DESC);

-- The durable accounting queue behind `accountingOutboxStatus`: PENDING_APPROVAL
-- until a supervisor approves, QUEUED for the flusher, POSTED with its journal,
-- FAILED with the reason it raised. One row per claim (unique source), so a
-- claim can never owe two postings.
CREATE TABLE IF NOT EXISTS accounting_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type VARCHAR(40) NOT NULL CHECK (source_type IN ('EXPENSE_CLAIM')),
  source_id VARCHAR(60) NOT NULL,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING_APPROVAL'
    CHECK (status IN ('PENDING_APPROVAL', 'QUEUED', 'POSTED', 'FAILED', 'CANCELLED')),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'NPR',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error VARCHAR(500),
  journal_id VARCHAR(50),
  journal_no VARCHAR(40),
  queued_at TIMESTAMPTZ,
  posted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT accounting_outbox_posted_state CHECK (
    (status = 'POSTED') = (posted_at IS NOT NULL AND journal_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_accounting_outbox_source
  ON accounting_outbox (source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_accounting_outbox_queued
  ON accounting_outbox (queued_at)
  WHERE status IN ('QUEUED', 'FAILED');

CREATE TABLE IF NOT EXISTS hr_delegations (
  id VARCHAR(60) PRIMARY KEY,
  delegator_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  delegate_employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  capabilities TEXT[] NOT NULL DEFAULT '{}',
  start_date_ad DATE NOT NULL,
  end_date_ad DATE NOT NULL,
  start_date_bs VARCHAR(20),
  end_date_bs VARCHAR(20),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT hr_delegations_window CHECK (end_date_ad >= start_date_ad),
  CONSTRAINT hr_delegations_not_self CHECK (delegator_employee_id <> delegate_employee_id)
);

CREATE INDEX IF NOT EXISTS idx_hr_delegations_delegator
  ON hr_delegations (delegator_employee_id, end_date_ad DESC);

CREATE TABLE IF NOT EXISTS company_announcements (
  id VARCHAR(60) PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  summary VARCHAR(1000) NOT NULL DEFAULT '',
  category VARCHAR(60) NOT NULL DEFAULT 'GENERAL',
  branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE CASCADE,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_urgent BOOLEAN NOT NULL DEFAULT FALSE,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_company_announcements_published
  ON company_announcements (published_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS employee_location_breadcrumbs (
  id VARCHAR(80) PRIMARY KEY,
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id VARCHAR(120) NOT NULL DEFAULT '',
  route_session_id VARCHAR(80) NOT NULL,
  event_type VARCHAR(20) NOT NULL DEFAULT 'WAYPOINT'
    CHECK (event_type IN ('CHECK_IN', 'WAYPOINT', 'MANUAL_PUSH', 'CHECK_OUT')),
  latitude NUMERIC(10, 6) NOT NULL,
  longitude NUMERIC(10, 6) NOT NULL,
  accuracy_meters NUMERIC(8, 2),
  site_label VARCHAR(120) NOT NULL DEFAULT '',
  distance_from_branch_meters NUMERIC(10, 2),
  is_inside_geofence BOOLEAN NOT NULL DEFAULT FALSE,
  captured_at_epoch_ms BIGINT NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_employee_location_breadcrumbs_employee
  ON employee_location_breadcrumbs (employee_id, captured_at DESC);

-- The sync cursor: one append-only row per change the mobile client may need to
-- pull. `seq` is monotonic (BIGSERIAL), so `/sync/pull?updated_since=` is a
-- range scan, not a union over every table's updated_at.
CREATE TABLE IF NOT EXISTS mobile_change_log (
  seq BIGSERIAL PRIMARY KEY,
  entity VARCHAR(40) NOT NULL,
  entity_id VARCHAR(80) NOT NULL,
  operation VARCHAR(10) NOT NULL CHECK (operation IN ('UPSERT', 'DELETE')),
  branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
  employee_id VARCHAR(50) REFERENCES employees(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_mobile_change_log_employee
  ON mobile_change_log (employee_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_mobile_change_log_branch
  ON mobile_change_log (branch_id, seq DESC);

-- A phone can re-send a queued action after a timeout; the server answers with
-- the first response instead of applying it twice. The scope keeps the mobile
-- and partner surfaces from colliding on a key.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope VARCHAR(40) NOT NULL,
  idempotency_key VARCHAR(160) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  response_status INT,
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created
  ON idempotency_keys (created_at DESC);

-- ---------------------------------------------------------------------------
-- MyWorkplace v2 (migrations 0052–0054): a punch is judged and reviewable, and
-- the offline push queue retains what it refuses.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mobile_sync_rejections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id VARCHAR(120) NOT NULL,
  action_kind VARCHAR(40) NOT NULL
    CHECK (action_kind IN ('PUNCH', 'CLAIM', 'WORK_ORDER_COMPLETE')),
  employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
  idempotency_key VARCHAR(160),
  code VARCHAR(60) NOT NULL,
  message VARCHAR(500) NOT NULL,
  retryable BOOLEAN NOT NULL DEFAULT FALSE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolution VARCHAR(20) CHECK (resolution IN ('REPLAYED', 'DISCARDED')),
  resolved_by VARCHAR(200)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_sync_rejections_client
  ON mobile_sync_rejections (employee_id, client_id);
CREATE INDEX IF NOT EXISTS idx_mobile_sync_rejections_open
  ON mobile_sync_rejections (employee_id, captured_at DESC)
  WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mobile_devices_active
  ON mobile_devices (employee_id)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_hr_attendance_proofs_needs_review
  ON hr_attendance_proofs (integrity_status)
  WHERE reviewed_at IS NULL AND integrity_status IN ('SUSPECT', 'HELD');
CREATE INDEX IF NOT EXISTS idx_hr_expense_claims_branch_pending
  ON hr_expense_claims (branch_id, submitted_at)
  WHERE status = 'SUBMITTED';
CREATE INDEX IF NOT EXISTS idx_hr_delegations_delegate
  ON hr_delegations (delegate_employee_id, end_date_ad DESC);

-- hr_attendance.source is a CHECK vocabulary; 'MOBILE' is the phone's punch. A
-- plain ADD COLUMN would not change an existing CHECK, so the constraint is
-- replaced by name and the new predicate is a superset of the old one.
-- Idempotent: a fresh install from schema.sql carries the inline CHECK under
-- the same generated name, and a re-run of this migration must not fail on an
-- already-present constraint. Both paths converge on one named constraint.
DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'hr_attendance'
      AND con.contype = 'c'
      AND (
        pg_get_constraintdef(con.oid) LIKE '%MANUAL%IMPORT%'
        OR con.conname = 'hr_attendance_source_check'
      )
  LOOP
    EXECUTE format('ALTER TABLE hr_attendance DROP CONSTRAINT %I', constraint_name);
  END LOOP;
  ALTER TABLE hr_attendance
    ADD CONSTRAINT hr_attendance_source_check
    CHECK (source IN ('MANUAL', 'IMPORT', 'MOBILE'));
END
$$;

-- ---------------------------------------------------------------------------
-- External partner integration
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS integration_partners (
  id VARCHAR(50) PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL,
  contract_version VARCHAR(20) NOT NULL DEFAULT 'v1',
  api_key_id UUID REFERENCES api_keys(id) ON DELETE SET NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  allowed_events TEXT[] NOT NULL DEFAULT '{}',
  -- Where this partner receives event callbacks, and the shared secret its
  -- deliveries are signed with (`X-ISP-Signature: sha256=<hmac>`). A partner
  -- without a URL keeps its events queued; nothing is dropped.
  webhook_url VARCHAR(500),
  webhook_secret VARCHAR(200),
  created_by VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_partners_api_key
  ON integration_partners (api_key_id) WHERE api_key_id IS NOT NULL;

-- The webhook target arrived after the first shape of this table; ADD COLUMN IF
-- NOT EXISTS keeps a re-run idempotent on an install that already has the table.
ALTER TABLE integration_partners ADD COLUMN IF NOT EXISTS webhook_url VARCHAR(500);
ALTER TABLE integration_partners ADD COLUMN IF NOT EXISTS webhook_secret VARCHAR(200);

-- The identity bridge. One row per (partner, entity, external id) and per
-- (partner, entity, internal id), so a re-sync cannot create a second copy and a
-- partner cannot claim an internal row that another partner already owns.
CREATE TABLE IF NOT EXISTS external_refs (
  id BIGSERIAL PRIMARY KEY,
  partner_id VARCHAR(50) NOT NULL REFERENCES integration_partners(id) ON DELETE CASCADE,
  entity VARCHAR(40) NOT NULL,
  external_id VARCHAR(160) NOT NULL,
  internal_id VARCHAR(80) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (partner_id, entity, external_id),
  UNIQUE (partner_id, entity, internal_id)
);

CREATE TABLE IF NOT EXISTS integration_inbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id VARCHAR(50) NOT NULL REFERENCES integration_partners(id) ON DELETE CASCADE,
  kind VARCHAR(40) NOT NULL,
  idempotency_key VARCHAR(160) NOT NULL DEFAULT '',
  payload JSONB NOT NULL,
  verdict VARCHAR(20) NOT NULL DEFAULT 'ACCEPTED'
    CHECK (verdict IN ('ACCEPTED', 'REFUSED', 'FAILED')),
  error_code VARCHAR(60),
  error_message VARCHAR(500),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_integration_inbox_partner
  ON integration_inbox (partner_id, received_at DESC);

CREATE TABLE IF NOT EXISTS integration_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id VARCHAR(50) NOT NULL REFERENCES integration_partners(id) ON DELETE CASCADE,
  event VARCHAR(60) NOT NULL,
  entity VARCHAR(40) NOT NULL DEFAULT '',
  entity_id VARCHAR(80) NOT NULL DEFAULT '',
  payload JSONB NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'DELIVERED', 'FAILED', 'DEAD')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_integration_outbox_pending
  ON integration_outbox (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS integration_delivery_attempts (
  id BIGSERIAL PRIMARY KEY,
  outbox_id UUID NOT NULL REFERENCES integration_outbox(id) ON DELETE CASCADE,
  attempt_no INT NOT NULL,
  endpoint TEXT,
  signature VARCHAR(200),
  response_status INT,
  response_body VARCHAR(2000),
  latency_ms INT,
  error_message VARCHAR(500),
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_integration_delivery_attempts_outbox
  ON integration_delivery_attempts (outbox_id, attempted_at DESC);

-- A service document: the subscription portal's package sale, posted to AR
-- without touching stock. `invoice_number` is unique because this table is not
-- partitioned; when it is, the number moves to document_identity_registry the
-- way sales_invoices did.
-- One series for partner-sourced service documents. A sequence (not a MAX+1)
-- keeps concurrent ingests from minting the same number.
CREATE SEQUENCE IF NOT EXISTS service_invoice_number_seq START WITH 1;

CREATE TABLE IF NOT EXISTS service_invoices (
  id VARCHAR(60) PRIMARY KEY,
  invoice_number VARCHAR(100) NOT NULL UNIQUE,
  customer_id VARCHAR(50) REFERENCES customer_records(id) ON DELETE SET NULL,
  customer_name VARCHAR(200) NOT NULL,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  partner_id VARCHAR(50) REFERENCES integration_partners(id) ON DELETE SET NULL,
  external_subscription_id VARCHAR(160),
  plan_name VARCHAR(150) NOT NULL,
  duration_days INT NOT NULL CHECK (duration_days > 0),
  service_from_ad DATE NOT NULL,
  service_to_ad DATE NOT NULL,
  invoice_date_ad DATE NOT NULL,
  -- Dual-date pairing (finance AD/BS guard): the document date carries its BS
  -- half, derived server-side, like every other business date.
  invoice_date_bs VARCHAR(20),
  subtotal NUMERIC(14, 2) NOT NULL CHECK (subtotal >= 0),
  tax_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  total NUMERIC(14, 2) NOT NULL CHECK (total >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'POSTED'
    CHECK (status IN ('DRAFT', 'POSTED', 'VOID')),
  journal_id VARCHAR(60),
  notes VARCHAR(500),
  created_by VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at TIMESTAMPTZ,
  CONSTRAINT service_invoices_period CHECK (service_to_ad >= service_from_ad),
  CONSTRAINT service_invoices_total CHECK (total = subtotal + tax_amount + tsc_amount)
);

CREATE INDEX IF NOT EXISTS idx_service_invoices_customer
  ON service_invoices (customer_id, invoice_date_ad DESC);
CREATE INDEX IF NOT EXISTS idx_service_invoices_partner_period
  ON service_invoices (partner_id, external_subscription_id, service_from_ad);

CREATE TABLE IF NOT EXISTS service_invoice_lines (
  id VARCHAR(60) PRIMARY KEY,
  invoice_id VARCHAR(60) NOT NULL REFERENCES service_invoices(id) ON DELETE CASCADE,
  line_no INT NOT NULL,
  description VARCHAR(300) NOT NULL,
  quantity NUMERIC(12, 2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price NUMERIC(14, 2) NOT NULL CHECK (unit_price >= 0),
  tax_rate NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  -- Phase 1 tax applicability per line, mirrored from the product.
  tax_category VARCHAR(20) NOT NULL DEFAULT 'STANDARD_VAT',
  amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 0),
  UNIQUE (invoice_id, line_no)
);

-- What the portal says it consumed. APPLIED rows already moved branch stock and
-- posted their journal; CONFLICT rows are queued for a human instead of being
-- dropped, because a silent drop is how two systems drift apart.
CREATE TABLE IF NOT EXISTS stock_consumption_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id VARCHAR(50) NOT NULL REFERENCES integration_partners(id) ON DELETE CASCADE,
  external_id VARCHAR(160) NOT NULL,
  product_id VARCHAR(50) REFERENCES products(id) ON DELETE SET NULL,
  branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  quantity INT NOT NULL CHECK (quantity > 0),
  status VARCHAR(20) NOT NULL DEFAULT 'APPLIED'
    CHECK (status IN ('APPLIED', 'CONFLICT')),
  conflict_reason VARCHAR(300),
  idempotency_key VARCHAR(160) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (partner_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_stock_consumption_events_status
  ON stock_consumption_events (status, created_at DESC);

-- Optimistic concurrency for the phone's queue: a completion carries the
-- baseVersion it read, so a second device cannot overwrite the first.
ALTER TABLE field_work_orders
  ADD COLUMN IF NOT EXISTS row_version INT NOT NULL DEFAULT 1;



-- 0051 mobile date pairing (mirror of scripts/migrations/0051_mobile_date_pairing.sql)
-- The finance AD/BS guard requires every stored business date to carry its BS
-- half; these are the columns 0050 introduced with the pair missing.
ALTER TABLE service_invoices ADD COLUMN IF NOT EXISTS invoice_date_bs VARCHAR(20);
ALTER TABLE employee_shift_roster ADD COLUMN IF NOT EXISTS shift_date_bs VARCHAR(20);
ALTER TABLE hr_delegations ADD COLUMN IF NOT EXISTS start_date_bs VARCHAR(20);
ALTER TABLE hr_delegations ADD COLUMN IF NOT EXISTS end_date_bs VARCHAR(20);

-- `stock_operations` is created before `employees`, so the custody employee FK
-- (mirrored from scripts/migrations/0059_stock_operation_custody.sql) is added
-- here once the referenced table exists, and before §31 — that section must stay
-- the 0047 migration body verbatim. The guard keeps re-running the schema
-- idempotent, and the constraint keeps the migration's auto-generated name so
-- the upgrade path and a fresh install compare equal.
ALTER TABLE stock_operations ADD COLUMN IF NOT EXISTS employee_id VARCHAR(50);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'stock_operations_employee_id_fkey'
  ) THEN
    ALTER TABLE stock_operations
      ADD CONSTRAINT stock_operations_employee_id_fkey
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL;
  END IF;
END $$;

-- `serial_log` is created before `employees` too: the holder FK (mirrored from
-- scripts/migrations/0060_serial_custody.sql) is added here once the referenced
-- table exists. An issued device names the person holding it; deleting that
-- person must not delete the register row, so the FK clears the holder.
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS holder_employee_id VARCHAR(50);

-- Phase 4 custody columns: declared in the CREATE block above for a fresh
-- install, repeated here for a database that already has serial_log.
ALTER TABLE serial_log ADD COLUMN IF NOT EXISTS location_kind VARCHAR(16);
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
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'serial_log_holder_employee_id_fkey'
  ) THEN
    ALTER TABLE serial_log
      ADD CONSTRAINT serial_log_holder_employee_id_fkey
      FOREIGN KEY (holder_employee_id) REFERENCES employees(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_serial_log_holder
  ON serial_log (holder_employee_id)
  WHERE holder_employee_id IS NOT NULL;

-- 0085 TSC on end-user telecom service (mirror of
-- scripts/migrations/0085_tsc_and_tax_category.sql). Additive: every existing
-- row keeps tsc_amount 0, so a filed or draft VAT return does not move.
ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE service_invoices
  ADD COLUMN IF NOT EXISTS tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE service_invoices DROP CONSTRAINT IF EXISTS service_invoices_total;
ALTER TABLE service_invoices
  ADD CONSTRAINT service_invoices_total CHECK (total = subtotal + tax_amount + tsc_amount);
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS tax_category VARCHAR(20) NOT NULL DEFAULT 'STANDARD_VAT';
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_tax_category_check;
ALTER TABLE products
  ADD CONSTRAINT products_tax_category_check
  CHECK (tax_category IN ('TELECOM_SERVICE', 'STANDARD_VAT', 'EXEMPT'));
ALTER TABLE service_invoice_lines
  ADD COLUMN IF NOT EXISTS tax_category VARCHAR(20) NOT NULL DEFAULT 'STANDARD_VAT';
ALTER TABLE service_invoice_lines DROP CONSTRAINT IF EXISTS service_invoice_lines_tax_category_check;
ALTER TABLE service_invoice_lines
  ADD CONSTRAINT service_invoice_lines_tax_category_check
  CHECK (tax_category IN ('TELECOM_SERVICE', 'STANDARD_VAT', 'EXEMPT'));
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_posting_role_check;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_posting_role_check CHECK (posting_role IN (
    'AR_CONTROL', 'AP_CONTROL', 'CASH', 'BANK', 'INVENTORY', 'SALES', 'COGS',
    'TAX_OUTPUT', 'TAX_INPUT', 'RETAINED_EARNINGS', 'SALARY_PAYABLE', 'INTER_BRANCH_CLEARING',
    'STOCK_EXPENSE', 'STOCK_LOSS', 'CPE_ASSET', 'DUE_FROM_HO', 'DUE_TO_HO',
    'FIXED_ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE',
    'GAIN_ON_DISPOSAL', 'LOSS_ON_DISPOSAL',
    'SALARY_EXPENSE', 'TDS_PAYABLE', 'SSF_PAYABLE', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_LOAN', 'LOAN_PAYABLE',
    'PAYMENT_FEE_EXPENSE', 'SALES_RETURNS', 'TSC_PAYABLE', 'PAYROLL_DEDUCTION_PAYABLE'
));
CREATE INDEX IF NOT EXISTS idx_sales_invoices_tsc
  ON sales_invoices (invoice_date_ad) WHERE tsc_amount > 0;
CREATE INDEX IF NOT EXISTS idx_service_invoices_tsc
  ON service_invoices (invoice_date_ad) WHERE tsc_amount > 0;

-- 0086 a credit note reverses TSC too (mirror of
-- scripts/migrations/0086_sales_return_tsc.sql). Additive: historical returns
-- keep tsc_amount 0 and their stored totals still satisfy the check.
ALTER TABLE sales_returns
  ADD COLUMN IF NOT EXISTS tsc_amount NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE sales_returns DROP CONSTRAINT IF EXISTS sales_returns_total_check;
ALTER TABLE sales_returns
  ADD CONSTRAINT sales_returns_total_check
  CHECK (grand_total = taxable_amount + non_taxable_amount + vat_amount + tsc_amount);
CREATE INDEX IF NOT EXISTS idx_sales_returns_tsc
  ON sales_returns (return_date_ad) WHERE tsc_amount > 0;

CREATE TABLE IF NOT EXISTS gl_period_balances (
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,
    -- Denormalised so the opening window can order periods without a join.
    period_start_ad DATE NOT NULL,
    opening_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    period_debit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    period_credit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    closing_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (branch_id, account_id, period_id)
);

-- Two readers are known and indexed: one account's history (the history index)
-- and a year-scoped statement (the year index). A period-only index served no
-- reader and cost every posting an insert, so it is deliberately absent.
CREATE INDEX IF NOT EXISTS idx_gl_period_balances_year
    ON gl_period_balances(fiscal_year_id, account_id);
CREATE INDEX IF NOT EXISTS idx_gl_period_balances_history
    ON gl_period_balances(branch_id, account_id, period_start_ad);

-- 2. Control account × party × period. `party_id` is part of the key and is
--    never NULL: a subledger row without a party is not a party balance.
CREATE TABLE IF NOT EXISTS gl_party_period_balances (
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    account_id VARCHAR(50) NOT NULL REFERENCES gl_accounts(id) ON DELETE RESTRICT,
    subledger_type VARCHAR(30) NOT NULL,
    party_id VARCHAR(100) NOT NULL,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,
    period_start_ad DATE NOT NULL,
    opening_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    period_debit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    period_credit NUMERIC(16, 2) NOT NULL DEFAULT 0,
    closing_balance NUMERIC(16, 2) NOT NULL DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (branch_id, account_id, subledger_type, party_id, period_id)
);

CREATE INDEX IF NOT EXISTS idx_gl_party_period_balances_party
    ON gl_party_period_balances(subledger_type, party_id, period_start_ad);

-- 3. The single row definition both the refresh and the rebuild read. Only
--    POSTED journals count, matching the statements and the closed-year
--    snapshot. The journal join carries `journal_date_ad` so the partitioned
--    parent prunes through its composite key instead of scanning every month.
--
--    `updated_at` is the newest source row's `created_at`. `created_at` is
--    nullable and a writer may supply NULL, so when no row in the group carries
--    one the group's posting date at UTC stands in: the model's NOT NULL column
--    can then never reject the refresh, which would queue the key and retry the
--    same failure forever. The fallback is a function of the ledger rows only, so
--    the incremental path and a from-scratch rebuild still agree byte for byte.
CREATE OR REPLACE FUNCTION gl_period_balance_rows(
    p_branch_id VARCHAR DEFAULT NULL,
    p_account_id VARCHAR DEFAULT NULL
) RETURNS TABLE (
    branch_id VARCHAR,
    account_id VARCHAR,
    period_id VARCHAR,
    fiscal_year_id VARCHAR,
    period_key VARCHAR,
    period_start_ad DATE,
    opening_balance NUMERIC,
    period_debit NUMERIC,
    period_credit NUMERIC,
    closing_balance NUMERIC,
    updated_at TIMESTAMP WITH TIME ZONE
) AS $$
    WITH totals AS (
        SELECT l.branch_id,
               l.account_id,
               j.period_id,
               j.fiscal_year_id,
               p.period_key,
               p.start_date_ad AS period_start_ad,
               SUM(l.debit)::numeric(16, 2) AS debit,
               SUM(l.credit)::numeric(16, 2) AS credit,
               COALESCE(MAX(l.created_at),
                        MAX((l.journal_date_ad::timestamp) AT TIME ZONE 'UTC')) AS last_line_at
          FROM gl_journal_lines l
          JOIN gl_journals j
            ON j.id = l.journal_id
           AND j.journal_date_ad = l.journal_date_ad
          JOIN gl_periods p ON p.id = j.period_id
         WHERE j.status = 'POSTED'
           AND (p_branch_id IS NULL OR l.branch_id = p_branch_id)
           AND (p_account_id IS NULL OR l.account_id = p_account_id)
         GROUP BY l.branch_id, l.account_id, j.period_id, j.fiscal_year_id,
                  p.period_key, p.start_date_ad
    )
    SELECT t.branch_id,
           t.account_id,
           t.period_id,
           t.fiscal_year_id,
           t.period_key,
           t.period_start_ad,
           round(COALESCE(SUM(t.debit - t.credit) OVER (
               PARTITION BY t.branch_id, t.account_id
               ORDER BY t.period_start_ad, t.period_id
               ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0), 2),
           t.debit,
           t.credit,
           round(COALESCE(SUM(t.debit - t.credit) OVER (
               PARTITION BY t.branch_id, t.account_id
               ORDER BY t.period_start_ad, t.period_id
               ROWS UNBOUNDED PRECEDING), 0), 2),
           t.last_line_at
      FROM totals t
     ORDER BY t.branch_id, t.account_id, t.period_start_ad, t.period_id;
$$ LANGUAGE sql STABLE;

-- 4. The same definition for parties. The subledger row's journal is reached
--    through the journal registry, which is the FK target the partitioned
--    ledger actually exposes. `updated_at` falls back to `entry_date_ad` at UTC
--    for the same reason as the period model.
CREATE OR REPLACE FUNCTION gl_party_period_balance_rows(
    p_branch_id VARCHAR DEFAULT NULL,
    p_account_id VARCHAR DEFAULT NULL,
    p_party_id VARCHAR DEFAULT NULL,
    p_subledger_type VARCHAR DEFAULT NULL
) RETURNS TABLE (
    branch_id VARCHAR,
    account_id VARCHAR,
    subledger_type VARCHAR,
    party_id VARCHAR,
    period_id VARCHAR,
    fiscal_year_id VARCHAR,
    period_key VARCHAR,
    period_start_ad DATE,
    opening_balance NUMERIC,
    period_debit NUMERIC,
    period_credit NUMERIC,
    closing_balance NUMERIC,
    updated_at TIMESTAMP WITH TIME ZONE
) AS $$
    WITH totals AS (
        SELECT s.branch_id,
               s.account_id,
               s.subledger_type,
               s.party_id,
               j.period_id,
               j.fiscal_year_id,
               p.period_key,
               p.start_date_ad AS period_start_ad,
               SUM(s.debit)::numeric(16, 2) AS debit,
               SUM(s.credit)::numeric(16, 2) AS credit,
               COALESCE(MAX(s.created_at),
                        MAX((s.entry_date_ad::timestamp) AT TIME ZONE 'UTC')) AS last_entry_at
          FROM gl_subledger_entries s
          JOIN gl_journals_registry r ON r.id = s.journal_id
          JOIN gl_journals j
            ON j.id = r.id
           AND j.journal_date_ad = r.journal_date_ad
          JOIN gl_periods p ON p.id = j.period_id
         WHERE j.status = 'POSTED'
           AND s.party_id IS NOT NULL
           AND (p_branch_id IS NULL OR s.branch_id = p_branch_id)
           AND (p_account_id IS NULL OR s.account_id = p_account_id)
           AND (p_party_id IS NULL OR s.party_id = p_party_id)
           AND (p_subledger_type IS NULL OR s.subledger_type = p_subledger_type)
         GROUP BY s.branch_id, s.account_id, s.subledger_type, s.party_id,
                  j.period_id, j.fiscal_year_id, p.period_key, p.start_date_ad
    )
    SELECT t.branch_id,
           t.account_id,
           t.subledger_type,
           t.party_id,
           t.period_id,
           t.fiscal_year_id,
           t.period_key,
           t.period_start_ad,
           round(COALESCE(SUM(t.debit - t.credit) OVER (
               PARTITION BY t.branch_id, t.account_id, t.subledger_type, t.party_id
               ORDER BY t.period_start_ad, t.period_id
               ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0), 2),
           t.debit,
           t.credit,
           round(COALESCE(SUM(t.debit - t.credit) OVER (
               PARTITION BY t.branch_id, t.account_id, t.subledger_type, t.party_id
               ORDER BY t.period_start_ad, t.period_id
               ROWS UNBOUNDED PRECEDING), 0), 2),
           t.last_entry_at
      FROM totals t
     ORDER BY t.branch_id, t.account_id, t.subledger_type, t.party_id,
              t.period_start_ad, t.period_id;
$$ LANGUAGE sql STABLE;

-- 5. Refresh one branch/account (or everything when both arguments are NULL)
--    from the ledger. The delete-then-insert is what makes a replay idempotent:
--    the result is a function of the ledger, not of how many times it ran.
CREATE OR REPLACE FUNCTION refresh_gl_period_balances(
    p_branch_id VARCHAR DEFAULT NULL,
    p_account_id VARCHAR DEFAULT NULL
) RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    DELETE FROM gl_period_balances m
     WHERE (p_branch_id IS NULL OR m.branch_id = p_branch_id)
       AND (p_account_id IS NULL OR m.account_id = p_account_id);

    INSERT INTO gl_period_balances (
        branch_id, account_id, period_id, fiscal_year_id, period_key,
        period_start_ad, opening_balance, period_debit, period_credit,
        closing_balance, updated_at
    )
    SELECT branch_id, account_id, period_id, fiscal_year_id, period_key,
           period_start_ad, opening_balance, period_debit, period_credit,
           closing_balance, updated_at
      FROM gl_period_balance_rows(p_branch_id, p_account_id);

    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION refresh_gl_party_period_balances(
    p_branch_id VARCHAR DEFAULT NULL,
    p_account_id VARCHAR DEFAULT NULL,
    p_party_id VARCHAR DEFAULT NULL,
    p_subledger_type VARCHAR DEFAULT NULL
) RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    DELETE FROM gl_party_period_balances m
     WHERE (p_branch_id IS NULL OR m.branch_id = p_branch_id)
       AND (p_account_id IS NULL OR m.account_id = p_account_id)
       AND (p_party_id IS NULL OR m.party_id = p_party_id)
       AND (p_subledger_type IS NULL OR m.subledger_type = p_subledger_type);

    INSERT INTO gl_party_period_balances (
        branch_id, account_id, subledger_type, party_id, period_id,
        fiscal_year_id, period_key, period_start_ad, opening_balance,
        period_debit, period_credit, closing_balance, updated_at
    )
    SELECT branch_id, account_id, subledger_type, party_id, period_id,
           fiscal_year_id, period_key, period_start_ad, opening_balance,
           period_debit, period_credit, closing_balance, updated_at
      FROM gl_party_period_balance_rows(
             p_branch_id, p_account_id, p_party_id, p_subledger_type);

    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- 6. From-scratch rebuilds. `TRUNCATE` + the same row function: identical to the
--    incremental path by construction, and it is what `--verify` compares.
--
--    TRUNCATE, not DELETE-everything: a full rebuild rewrites every row anyway,
--    so TRUNCATE's ACCESS EXCLUSIVE lock buys no dead tuples and no scan of the
--    old table. That lock is exactly why this stays the operator path and the
--    triggers use the incremental refresh instead.
CREATE OR REPLACE FUNCTION rebuild_gl_period_balances() RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    TRUNCATE gl_period_balances;
    INSERT INTO gl_period_balances (
        branch_id, account_id, period_id, fiscal_year_id, period_key,
        period_start_ad, opening_balance, period_debit, period_credit,
        closing_balance, updated_at
    )
    SELECT branch_id, account_id, period_id, fiscal_year_id, period_key,
           period_start_ad, opening_balance, period_debit, period_credit,
           closing_balance, updated_at
      FROM gl_period_balance_rows(NULL, NULL);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION rebuild_gl_party_period_balances() RETURNS BIGINT AS $$
DECLARE
    v_count BIGINT;
BEGIN
    TRUNCATE gl_party_period_balances;
    INSERT INTO gl_party_period_balances (
        branch_id, account_id, subledger_type, party_id, period_id,
        fiscal_year_id, period_key, period_start_ad, opening_balance,
        period_debit, period_credit, closing_balance, updated_at
    )
    SELECT branch_id, account_id, subledger_type, party_id, period_id,
           fiscal_year_id, period_key, period_start_ad, opening_balance,
           period_debit, period_credit, closing_balance, updated_at
      FROM gl_party_period_balance_rows(NULL, NULL, NULL, NULL);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- 7. Statement-level maintenance. One recompute per affected (branch, account)
--    per statement, not per line. A failure is queued, never dropped.
CREATE OR REPLACE FUNCTION sync_gl_period_balances() RETURNS trigger AS $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT DISTINCT l.branch_id, l.account_id
          FROM changed_lines l
    LOOP
        BEGIN
            PERFORM refresh_gl_period_balances(r.branch_id, r.account_id);
        EXCEPTION WHEN OTHERS THEN
            PERFORM enqueue_read_model_write(
                'gl_period_balances',
                jsonb_build_object('branchId', r.branch_id, 'accountId', r.account_id),
                '{}'::jsonb,
                SQLERRM
            );
        END;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- One function, two triggers: each aliases its transition table to the same
-- name, so the insert and the delete path cannot drift apart. No NULL guard is
-- needed on the key — branch_id and account_id are NOT NULL on the ledger, and
-- a NULL branch would turn one refresh into an every-branch rewrite.
CREATE OR REPLACE TRIGGER trg_gl_journal_lines_period_balances_ins
    AFTER INSERT ON gl_journal_lines
    REFERENCING NEW TABLE AS changed_lines
    FOR EACH STATEMENT EXECUTE FUNCTION sync_gl_period_balances();

CREATE OR REPLACE TRIGGER trg_gl_journal_lines_period_balances_del
    AFTER DELETE ON gl_journal_lines
    REFERENCING OLD TABLE AS changed_lines
    FOR EACH STATEMENT EXECUTE FUNCTION sync_gl_period_balances();

CREATE OR REPLACE FUNCTION sync_gl_party_period_balances() RETURNS trigger AS $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT DISTINCT s.branch_id, s.account_id, s.subledger_type, s.party_id
          FROM changed_entries s
         WHERE s.party_id IS NOT NULL
    LOOP
        BEGIN
            PERFORM refresh_gl_party_period_balances(
                r.branch_id, r.account_id, r.party_id, r.subledger_type);
        EXCEPTION WHEN OTHERS THEN
            PERFORM enqueue_read_model_write(
                'gl_party_period_balances',
                jsonb_build_object(
                    'branchId', r.branch_id,
                    'accountId', r.account_id,
                    'subledgerType', r.subledger_type,
                    'partyId', r.party_id
                ),
                '{}'::jsonb,
                SQLERRM
            );
        END;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Same function on both directions, for the same reason as the period model.
-- `party_id` is the one key column that is genuinely nullable: a shared
-- subledger line carries no party and is not a party balance.
CREATE OR REPLACE TRIGGER trg_gl_subledger_period_balances_ins
    AFTER INSERT ON gl_subledger_entries
    REFERENCING NEW TABLE AS changed_entries
    FOR EACH STATEMENT EXECUTE FUNCTION sync_gl_party_period_balances();

CREATE OR REPLACE TRIGGER trg_gl_subledger_period_balances_del
    AFTER DELETE ON gl_subledger_entries
    REFERENCING OLD TABLE AS changed_entries
    FOR EACH STATEMENT EXECUTE FUNCTION sync_gl_party_period_balances();

-- 8. Teach the replay command the two new models. Everything else about the
--    outbox is unchanged: pending rows are observable and replayable.
CREATE OR REPLACE FUNCTION flush_read_model_outbox(p_limit INT DEFAULT 100)
RETURNS TABLE (applied BIGINT, failed BIGINT, remaining BIGINT) AS $$
DECLARE
    r RECORD;
    v_applied BIGINT := 0;
    v_failed BIGINT := 0;
BEGIN
    FOR r IN
        SELECT * FROM read_model_outbox
         WHERE applied_at IS NULL
         ORDER BY id
         LIMIT GREATEST(p_limit, 1)
         FOR UPDATE SKIP LOCKED
    LOOP
        BEGIN
            IF r.model = 'stock_balance' THEN
                PERFORM apply_branch_stock_balance(
                    r.key_json->>'branchId',
                    r.key_json->>'productId',
                    (r.payload->>'quantity')::int,
                    (r.payload->>'unitCost')::numeric,
                    r.payload->>'sourceTxnId',
                    (r.payload->>'sourceTimestamp')::timestamptz
                );
            ELSIF r.model = 'fiscal_year_balances' THEN
                PERFORM rebuild_fiscal_year_balances(r.key_json->>'fiscalYearId');
            ELSIF r.model = 'gl_period_balances' THEN
                PERFORM refresh_gl_period_balances(
                    r.key_json->>'branchId', r.key_json->>'accountId');
            ELSIF r.model = 'gl_party_period_balances' THEN
                PERFORM refresh_gl_party_period_balances(
                    r.key_json->>'branchId',
                    r.key_json->>'accountId',
                    r.key_json->>'partyId',
                    r.key_json->>'subledgerType');
            ELSE
                RAISE EXCEPTION 'unknown read model %', r.model;
            END IF;
            UPDATE read_model_outbox
               SET applied_at = CURRENT_TIMESTAMP,
                   attempts = attempts + 1,
                   last_error = NULL
             WHERE id = r.id;
            v_applied := v_applied + 1;
        EXCEPTION WHEN OTHERS THEN
            UPDATE read_model_outbox
               SET attempts = attempts + 1,
                   last_error = SQLERRM
             WHERE id = r.id;
            v_failed := v_failed + 1;
        END;
    END LOOP;

    RETURN QUERY
        SELECT v_applied,
               v_failed,
               (SELECT count(*) FROM read_model_outbox WHERE applied_at IS NULL);
END;
$$ LANGUAGE plpgsql;

-- 9. Backfill existing installs. The triggers only see new ledger rows, so the
--    first install of this migration seeds both models from the ledger. Both
--    rebuilds are idempotent and safe to re-run.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM gl_period_balances) THEN
        PERFORM rebuild_gl_period_balances();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM gl_party_period_balances) THEN
        PERFORM rebuild_gl_party_period_balances();
    END IF;
END $$;
