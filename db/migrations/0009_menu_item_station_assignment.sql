-- Adds an optional outlet-scoped primary kitchen station reference to menu items.
-- NULL is retained for existing rows; ordering enforcement is introduced by the
-- catalog/order application batches after stations have been assigned.
BEGIN;

ALTER TABLE menu_items
  ADD COLUMN station_id UUID;

ALTER TABLE menu_items
  ADD CONSTRAINT menu_items_kitchen_station_fk
  FOREIGN KEY (tenant_id, outlet_id, station_id)
  REFERENCES kitchen_stations (tenant_id, outlet_id, station_id)
  ON DELETE RESTRICT;

CREATE INDEX menu_items_outlet_station_idx
  ON menu_items (tenant_id, outlet_id, station_id)
  WHERE station_id IS NOT NULL;

COMMENT ON COLUMN menu_items.station_id IS
  'Primary outlet-scoped kitchen station. NULL is allowed for legacy/unassigned items; orderability is enforced by application workflow until assignment.';

COMMIT;
