-- 0072 — a branch removal takes its lifecycle events with it.
--
-- 0069 declared `branch_id ... ON DELETE RESTRICT`, which made deleting a branch
-- fail once any install had been staged against it — including the throwaway
-- branches every fixture creates and removes. The serial register this queue
-- feeds already cascades with its branch (`serial_log.branch_id`), and an event
-- about a deleted branch has no meaning on its own. Custody history that must
-- survive belongs to the unit (asset/serial), which are SET NULL, not to the
-- branch row.
--
-- Idempotent: drops the named constraint first, so a re-run re-creates the same
-- rule.

ALTER TABLE asset_lifecycle_events
  DROP CONSTRAINT IF EXISTS asset_lifecycle_events_branch_id_fkey;

ALTER TABLE asset_lifecycle_events
  ADD CONSTRAINT asset_lifecycle_events_branch_id_fkey
  FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE CASCADE;
