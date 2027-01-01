-- Migration: 0015_kitchen_station_staff_assignments
-- Durable outlet-scoped kitchen station assignments and append-only history.

BEGIN;

CREATE TABLE kitchen_station_staff_assignments (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  station_id UUID NOT NULL,
  staff_account_id UUID NOT NULL,
  assigned_by_account_id UUID NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT kitchen_station_staff_assignments_pkey
    PRIMARY KEY (tenant_id,outlet_id,station_id,staff_account_id),
  CONSTRAINT kitchen_station_staff_assignments_station_fk
    FOREIGN KEY (tenant_id,outlet_id,station_id)
    REFERENCES kitchen_stations (tenant_id,outlet_id,station_id) ON DELETE RESTRICT,
  CONSTRAINT kitchen_station_staff_assignments_staff_fk
    FOREIGN KEY (tenant_id,outlet_id,staff_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT,
  CONSTRAINT kitchen_station_staff_assignments_actor_fk
    FOREIGN KEY (tenant_id,outlet_id,assigned_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT
);

CREATE INDEX kitchen_station_staff_assignments_staff_idx
  ON kitchen_station_staff_assignments (tenant_id,outlet_id,staff_account_id,station_id)
  WHERE active=TRUE;

CREATE TABLE kitchen_station_assignment_events (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  station_id UUID NOT NULL,
  staff_account_id UUID NOT NULL,
  actor_account_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kitchen_station_assignment_events_pkey PRIMARY KEY (tenant_id,outlet_id,event_id),
  CONSTRAINT kitchen_station_assignment_events_station_fk
    FOREIGN KEY (tenant_id,outlet_id,station_id)
    REFERENCES kitchen_stations (tenant_id,outlet_id,station_id) ON DELETE RESTRICT,
  CONSTRAINT kitchen_station_assignment_events_staff_fk
    FOREIGN KEY (tenant_id,outlet_id,staff_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT,
  CONSTRAINT kitchen_station_assignment_events_actor_fk
    FOREIGN KEY (tenant_id,outlet_id,actor_account_id)
    REFERENCES staff_outlet_memberships (tenant_id,outlet_id,account_id) ON DELETE RESTRICT,
  CONSTRAINT kitchen_station_assignment_events_type_check
    CHECK (event_type IN ('ASSIGNED','UNASSIGNED'))
);

CREATE FUNCTION reject_kitchen_station_assignment_event_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'kitchen station assignment history is append-only' USING ERRCODE = '55000';
END;
$function$;

CREATE TRIGGER kitchen_station_assignment_events_no_mutation
  BEFORE UPDATE OR DELETE ON kitchen_station_assignment_events
  FOR EACH ROW EXECUTE FUNCTION reject_kitchen_station_assignment_event_mutation();
CREATE TRIGGER kitchen_station_assignment_events_no_truncate
  BEFORE TRUNCATE ON kitchen_station_assignment_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_kitchen_station_assignment_event_mutation();

COMMENT ON TABLE kitchen_station_staff_assignments IS
  'Active staff-to-station assignments. The application verifies the membership role is kitchen on every assignment and access check.';
COMMENT ON TABLE kitchen_station_assignment_events IS
  'Append-only history of kitchen station assignment changes.';

COMMIT;
