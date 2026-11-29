-- Phase 4 review queue: the event's preserved warranty window needs its BS half.
-- original_install_date_ad / warranty_end_date_ad are carried across a swap so the
-- replacement keeps the customer's original coverage; the finance dual-date guard
-- requires every AD business date to have a BS sibling.
ALTER TABLE asset_lifecycle_events
  ADD COLUMN IF NOT EXISTS original_install_date_bs VARCHAR(20);

ALTER TABLE asset_lifecycle_events
  ADD COLUMN IF NOT EXISTS warranty_end_date_bs VARCHAR(20);
