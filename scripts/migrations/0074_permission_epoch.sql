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
