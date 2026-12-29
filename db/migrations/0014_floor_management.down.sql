BEGIN;
DROP TABLE IF EXISTS floor_outlet_versions;
DROP TABLE IF EXISTS floor_management_events;
DROP FUNCTION IF EXISTS reject_floor_management_event_mutation();
DROP TABLE IF EXISTS floor_section_waiter_assignments;
DROP TABLE IF EXISTS floor_table_positions;
DROP TABLE IF EXISTS floor_areas;
DROP TABLE IF EXISTS floor_sections;
COMMIT;
