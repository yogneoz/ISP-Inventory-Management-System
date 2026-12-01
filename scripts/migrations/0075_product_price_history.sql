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
