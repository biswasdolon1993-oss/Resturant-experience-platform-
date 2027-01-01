-- Rollback: 0008_kitchen_stations
-- Safe because this migration creates only the station registry. Later
-- migrations that reference it must be rolled back first.

BEGIN;

DROP TABLE kitchen_stations;

COMMIT;
