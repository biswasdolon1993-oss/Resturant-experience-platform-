BEGIN;
DROP TABLE IF EXISTS kitchen_station_assignment_events;
DROP FUNCTION IF EXISTS reject_kitchen_station_assignment_event_mutation();
DROP TABLE IF EXISTS kitchen_station_staff_assignments;
COMMIT;
