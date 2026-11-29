-- 0071 — locations gain the tower type.
--
-- The custody requirement names four places a unit can sit: POP, tower, branch
-- and customer site. `locations` modelled nodes as FIBER_NETWORK_NODE, which
-- covered POP rooms and sites but had no value for a tower, so a tower-mounted
-- unit could only be recorded as a generic node and no report could count tower
-- occupancy.
--
-- Existing node rows keep their value; `TOWER` is additive and a node that is
-- not a tower stays FIBER_NETWORK_NODE.
--
-- Idempotent: the constraint is dropped and re-added with the same name.

ALTER TABLE locations DROP CONSTRAINT IF EXISTS locations_type_check;
ALTER TABLE locations ADD CONSTRAINT locations_type_check
  CHECK (type IN (
    'POP_SERVER_ROOM', 'FIBER_NETWORK_NODE', 'CUSTOMER_SITE', 'WAREHOUSE',
    'BRANCH_OFFICE', 'STORE', 'OFFICE', 'DEPOT', 'TOWER'
  ));
