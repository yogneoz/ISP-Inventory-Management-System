-- 0117 - wall-clock recording timestamp for transaction_logs ordering.
--
-- timestamp_ad is the Nepal business date: stock operations stamp it at
-- midnight UTC while a direct correction uses the current time, so near Nepal
-- midnight the business date can sort after a later real movement. Backfill
-- recorded_at from timestamp_ad to keep historical order, then default every
-- new row to the wall clock.
ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;
UPDATE transaction_logs SET recorded_at = timestamp_ad WHERE recorded_at IS NULL;
ALTER TABLE transaction_logs ALTER COLUMN recorded_at SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE transaction_logs ALTER COLUMN recorded_at SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transaction_logs_recorded ON transaction_logs(recorded_at DESC, id DESC);
