-- Removes menu-item kitchen station assignment support.
BEGIN;

DROP INDEX IF EXISTS menu_items_outlet_station_idx;

ALTER TABLE menu_items
  DROP CONSTRAINT IF EXISTS menu_items_kitchen_station_fk;

ALTER TABLE menu_items
  DROP COLUMN IF EXISTS station_id;

COMMIT;
