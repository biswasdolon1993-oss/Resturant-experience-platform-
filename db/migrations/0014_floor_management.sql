-- Migration: 0014_floor_management
-- Outlet-scoped floor layout and many-to-many waiter section assignments.
-- Coordinates use a normalized 0..10000 canvas; they are presentation geometry,
-- not measurements and never represent physical occupancy.

BEGIN;

CREATE TABLE floor_sections (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  section_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT floor_sections_pkey PRIMARY KEY (tenant_id,outlet_id,section_id),
  CONSTRAINT floor_sections_id_unique UNIQUE (section_id),
  CONSTRAINT floor_sections_outlet_fk FOREIGN KEY (tenant_id,outlet_id)
    REFERENCES outlets (tenant_id,outlet_id) ON DELETE RESTRICT,
  CONSTRAINT floor_sections_name_nonblank CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT floor_sections_sort_order_check CHECK (sort_order BETWEEN 0 AND 1000000)
);

CREATE UNIQUE INDEX floor_sections_active_name_unique
  ON floor_sections (tenant_id,outlet_id,lower(name)) WHERE active=TRUE;

CREATE TABLE floor_areas (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  area_id UUID NOT NULL DEFAULT gen_random_uuid(),
  section_id UUID NOT NULL,
  name VARCHAR(120) NOT NULL,
  level_name VARCHAR(120) NOT NULL DEFAULT 'MAIN',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT floor_areas_pkey PRIMARY KEY (tenant_id,outlet_id,area_id),
  CONSTRAINT floor_areas_id_unique UNIQUE (area_id),
  CONSTRAINT floor_areas_section_fk FOREIGN KEY (tenant_id,outlet_id,section_id)
    REFERENCES floor_sections (tenant_id,outlet_id,section_id) ON DELETE RESTRICT,
  CONSTRAINT floor_areas_name_nonblank CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT floor_areas_level_nonblank CHECK (length(btrim(level_name)) BETWEEN 1 AND 120),
  CONSTRAINT floor_areas_sort_order_check CHECK (sort_order BETWEEN 0 AND 1000000)
);

CREATE TABLE floor_table_positions (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  service_unit_id UUID NOT NULL,
  area_id UUID NOT NULL,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  width INTEGER NOT NULL DEFAULT 800,
  height INTEGER NOT NULL DEFAULT 800,
  rotation_degrees SMALLINT NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT floor_table_positions_pkey PRIMARY KEY (tenant_id,outlet_id,service_unit_id),
  CONSTRAINT floor_table_positions_unit_fk FOREIGN KEY (tenant_id,outlet_id,service_unit_id)
    REFERENCES service_units (tenant_id,outlet_id,service_unit_id) ON DELETE RESTRICT,
  CONSTRAINT floor_table_positions_area_fk FOREIGN KEY (tenant_id,outlet_id,area_id)
    REFERENCES floor_areas (tenant_id,outlet_id,area_id) ON DELETE RESTRICT,
  CONSTRAINT floor_table_positions_x_check CHECK (x BETWEEN 0 AND 10000),
  CONSTRAINT floor_table_positions_y_check CHECK (y BETWEEN 0 AND 10000),
  CONSTRAINT floor_table_positions_width_check CHECK (width BETWEEN 100 AND 10000),
  CONSTRAINT floor_table_positions_height_check CHECK (height BETWEEN 100 AND 10000),
  CONSTRAINT floor_table_positions_rotation_check CHECK (rotation_degrees IN (0,90,180,270)),
  CONSTRAINT floor_table_positions_sort_check CHECK (sort_order BETWEEN 0 AND 1000000)
);

CREATE INDEX floor_table_positions_area_order_idx
  ON floor_table_positions (tenant_id,outlet_id,area_id,sort_order,service_unit_id);

CREATE TABLE floor_section_waiter_assignments (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  section_id UUID NOT NULL,
  waiter_account_id UUID NOT NULL,
  assigned_by_account_id UUID NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT floor_section_waiter_assignments_pkey
    PRIMARY KEY (tenant_id,outlet_id,section_id,waiter_account_id),
  CONSTRAINT floor_section_waiter_assignments_section_fk
    FOREIGN KEY (tenant_id,outlet_id,section_id)
    REFERENCES floor_sections (tenant_id,outlet_id,section_id) ON DELETE RESTRICT,
  CONSTRAINT floor_section_waiter_assignments_waiter_fk
    FOREIGN KEY (tenant_id,outlet_id,waiter_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT,
  CONSTRAINT floor_section_waiter_assignments_actor_fk
    FOREIGN KEY (tenant_id,outlet_id,assigned_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT
);

CREATE INDEX floor_section_waiter_assignments_waiter_idx
  ON floor_section_waiter_assignments (tenant_id,outlet_id,waiter_account_id,section_id)
  WHERE active=TRUE;


CREATE TABLE floor_management_events (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  actor_account_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  previous_version BIGINT NOT NULL,
  next_version BIGINT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT floor_management_events_pkey PRIMARY KEY (tenant_id,outlet_id,event_id),
  CONSTRAINT floor_management_events_outlet_fk FOREIGN KEY (tenant_id,outlet_id)
    REFERENCES outlets (tenant_id,outlet_id) ON DELETE RESTRICT,
  CONSTRAINT floor_management_events_actor_fk FOREIGN KEY (tenant_id,outlet_id,actor_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT,
  CONSTRAINT floor_management_events_type_check CHECK (event_type IN ('LAYOUT_SAVED','SECTION_ASSIGNMENTS_REPLACED')),
  CONSTRAINT floor_management_events_version_check CHECK (previous_version > 0 AND next_version = previous_version + 1),
  CONSTRAINT floor_management_events_details_object CHECK (jsonb_typeof(details) = 'object')
);

CREATE FUNCTION reject_floor_management_event_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'floor management history is append-only' USING ERRCODE = '55000';
END;
$function$;
CREATE TRIGGER floor_management_events_no_mutation
  BEFORE UPDATE OR DELETE ON floor_management_events
  FOR EACH ROW EXECUTE FUNCTION reject_floor_management_event_mutation();
CREATE TRIGGER floor_management_events_no_truncate
  BEFORE TRUNCATE ON floor_management_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_floor_management_event_mutation();

CREATE INDEX floor_management_events_history_idx
  ON floor_management_events (tenant_id,outlet_id,occurred_at DESC,event_id);

COMMENT ON TABLE floor_management_events IS
  'Append-only record of human floor layout and waiter assignment changes. Details contain identifiers and versions only, never guest content.';

CREATE TABLE floor_outlet_versions (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  layout_version BIGINT NOT NULL DEFAULT 1,
  assignment_version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT floor_outlet_versions_pkey PRIMARY KEY (tenant_id,outlet_id),
  CONSTRAINT floor_outlet_versions_outlet_fk FOREIGN KEY (tenant_id,outlet_id)
    REFERENCES outlets (tenant_id,outlet_id) ON DELETE RESTRICT,
  CONSTRAINT floor_outlet_versions_layout_positive CHECK (layout_version > 0),
  CONSTRAINT floor_outlet_versions_assignment_positive CHECK (assignment_version > 0)
);

COMMENT ON TABLE floor_sections IS
  'Human-managed waiter service sections. A waiter may serve multiple sections and a section may have multiple waiters; no primary-waiter or handoff semantics are implied.';
COMMENT ON TABLE floor_areas IS
  'Visual floor areas grouped under a service section. level_name is a display label, not a physical-floor model.';
COMMENT ON TABLE floor_table_positions IS
  'Normalized 0..10000 floor-canvas geometry. Coordinates are visual layout only and do not imply table dimensions or guest occupancy.';
COMMENT ON TABLE floor_section_waiter_assignments IS
  'Active many-to-many section assignments. Only waiter memberships may be assigned by the service layer; database membership FK enforces outlet scope.';
COMMENT ON TABLE floor_outlet_versions IS
  'Independent optimistic-concurrency counters for layout and waiter-section assignments.';

COMMIT;
