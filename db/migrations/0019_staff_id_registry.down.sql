-- Rollback: 0019_staff_id_registry
BEGIN;
DROP TRIGGER IF EXISTS staff_id_registry_events_no_update ON staff_id_registry_events;
DROP FUNCTION IF EXISTS prevent_staff_id_registry_event_mutation();
DROP TABLE IF EXISTS staff_id_registry_events;
DROP TABLE IF EXISTS staff_id_registry;
COMMIT;
