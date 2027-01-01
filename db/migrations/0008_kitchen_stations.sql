-- Migration: 0008_kitchen_stations
-- Outlet-scoped kitchen station registry.
-- Menu-item assignment is intentionally introduced in a later migration so
-- existing catalog rows are not silently assigned to an invented station.

BEGIN;

CREATE TABLE kitchen_stations (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  station_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kitchen_stations_pkey
    PRIMARY KEY (tenant_id, outlet_id, station_id),
  CONSTRAINT kitchen_stations_station_id_unique
    UNIQUE (station_id),
  CONSTRAINT kitchen_stations_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT kitchen_stations_name_nonblank
    CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT kitchen_stations_updated_after_created
    CHECK (updated_at >= created_at)
);

CREATE UNIQUE INDEX kitchen_stations_outlet_name_unique_idx
  ON kitchen_stations (tenant_id, outlet_id, lower(name));

CREATE INDEX kitchen_stations_outlet_active_name_idx
  ON kitchen_stations (tenant_id, outlet_id, active, name, station_id);

COMMENT ON TABLE kitchen_stations IS
  'Outlet-owned preparation stations. Menu-item assignment and the rule that orderable items require one active primary station are introduced by a later migration.';

COMMENT ON COLUMN kitchen_stations.active IS
  'Inactive stations cannot receive new menu-item assignments or new kitchen routing; historical order snapshots retain their station ID.';

COMMIT;
