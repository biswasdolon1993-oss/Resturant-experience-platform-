-- Migration: 0013_assistance_and_waiter_tasks
-- Durable guest assistance requests and deterministic waiter task records.
-- Task ownership/section assignment is intentionally not modeled until O-24/O-36 are decided.

BEGIN;

CREATE TABLE assistance_requests (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  request_id UUID NOT NULL DEFAULT gen_random_uuid(),
  service_unit_id UUID NOT NULL,
  service_unit_session_id UUID NOT NULL,
  request_type TEXT NOT NULL,
  customer_message VARCHAR(1000) NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by_account_id UUID,
  resolved_at TIMESTAMPTZ,
  resolved_by_account_id UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT assistance_requests_pkey PRIMARY KEY (tenant_id, outlet_id, request_id),
  CONSTRAINT assistance_requests_id_unique UNIQUE (request_id),
  CONSTRAINT assistance_requests_session_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id, service_unit_session_id)
    REFERENCES service_unit_sessions (tenant_id, outlet_id, service_unit_id, service_unit_session_id)
    ON DELETE RESTRICT,
  CONSTRAINT assistance_requests_type_check
    CHECK (request_type IN ('WAITER', 'WATER', 'BILL', 'GENERAL')),
  CONSTRAINT assistance_requests_status_check
    CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
  CONSTRAINT assistance_requests_message_length
    CHECK (length(customer_message) <= 1000),
  CONSTRAINT assistance_requests_state_timestamps_check CHECK (
    (status = 'OPEN' AND acknowledged_at IS NULL AND acknowledged_by_account_id IS NULL
      AND resolved_at IS NULL AND resolved_by_account_id IS NULL)
    OR
    (status = 'ACKNOWLEDGED' AND acknowledged_at IS NOT NULL AND acknowledged_by_account_id IS NOT NULL
      AND resolved_at IS NULL AND resolved_by_account_id IS NULL)
    OR
    (status = 'RESOLVED' AND resolved_at IS NOT NULL AND resolved_by_account_id IS NOT NULL
      AND ((acknowledged_at IS NULL AND acknowledged_by_account_id IS NULL)
        OR (acknowledged_at IS NOT NULL AND acknowledged_by_account_id IS NOT NULL)))
  ),
  CONSTRAINT assistance_requests_updated_after_created CHECK (updated_at >= created_at),
  CONSTRAINT assistance_requests_ack_after_created CHECK (acknowledged_at IS NULL OR acknowledged_at >= created_at),
  CONSTRAINT assistance_requests_resolved_after_created CHECK (resolved_at IS NULL OR resolved_at >= created_at),
  CONSTRAINT assistance_requests_ack_actor_fk
    FOREIGN KEY (tenant_id, outlet_id, acknowledged_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT assistance_requests_resolve_actor_fk
    FOREIGN KEY (tenant_id, outlet_id, resolved_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT
);

-- Collapse duplicate active requests of the same type in the same guest session.
CREATE UNIQUE INDEX assistance_requests_one_unresolved_type_idx
  ON assistance_requests (tenant_id, outlet_id, service_unit_session_id, request_type)
  WHERE status IN ('OPEN', 'ACKNOWLEDGED');

CREATE INDEX assistance_requests_floor_queue_idx
  ON assistance_requests (tenant_id, outlet_id, service_unit_id, status, created_at);

CREATE INDEX assistance_requests_session_history_idx
  ON assistance_requests (tenant_id, outlet_id, service_unit_session_id, created_at DESC);

CREATE TABLE waiter_tasks (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  task_id UUID NOT NULL DEFAULT gen_random_uuid(),
  service_unit_id UUID NOT NULL,
  service_unit_session_id UUID NOT NULL,
  source_type TEXT NOT NULL,
  source_id UUID NOT NULL,
  task_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,
  confirmed_by_account_id UUID,
  completed_at TIMESTAMPTZ,
  completed_by_account_id UUID,
  cancelled_at TIMESTAMPTZ,
  cancelled_by_account_id UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT waiter_tasks_pkey PRIMARY KEY (tenant_id, outlet_id, task_id),
  CONSTRAINT waiter_tasks_id_unique UNIQUE (task_id),
  CONSTRAINT waiter_tasks_service_session_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id, service_unit_session_id)
    REFERENCES service_unit_sessions (tenant_id, outlet_id, service_unit_id, service_unit_session_id)
    ON DELETE RESTRICT,
  CONSTRAINT waiter_tasks_source_type_check
    CHECK (source_type IN ('ASSISTANCE_REQUEST')),
  CONSTRAINT waiter_tasks_task_type_check
    CHECK (task_type IN ('ASSISTANCE', 'BILL')),
  CONSTRAINT waiter_tasks_status_check
    CHECK (status IN ('OPEN', 'CONFIRMED', 'DONE', 'CANCELLED')),
  CONSTRAINT waiter_tasks_state_timestamps_check CHECK (
    (status = 'OPEN' AND confirmed_at IS NULL AND confirmed_by_account_id IS NULL
      AND completed_at IS NULL AND completed_by_account_id IS NULL
      AND cancelled_at IS NULL AND cancelled_by_account_id IS NULL)
    OR
    (status = 'CONFIRMED' AND confirmed_at IS NOT NULL AND confirmed_by_account_id IS NOT NULL
      AND completed_at IS NULL AND completed_by_account_id IS NULL
      AND cancelled_at IS NULL AND cancelled_by_account_id IS NULL)
    OR
    (status = 'DONE' AND confirmed_at IS NOT NULL AND confirmed_by_account_id IS NOT NULL
      AND completed_at IS NOT NULL AND completed_by_account_id IS NOT NULL
      AND cancelled_at IS NULL AND cancelled_by_account_id IS NULL)
    OR
    (status = 'CANCELLED' AND cancelled_at IS NOT NULL AND cancelled_by_account_id IS NOT NULL
      AND completed_at IS NULL AND completed_by_account_id IS NULL)
  ),
  CONSTRAINT waiter_tasks_updated_after_created CHECK (updated_at >= created_at),
  CONSTRAINT waiter_tasks_confirm_after_created CHECK (confirmed_at IS NULL OR confirmed_at >= created_at),
  CONSTRAINT waiter_tasks_complete_after_confirm CHECK (completed_at IS NULL OR (confirmed_at IS NOT NULL AND completed_at >= confirmed_at)),
  CONSTRAINT waiter_tasks_cancel_after_created CHECK (cancelled_at IS NULL OR cancelled_at >= created_at),
  CONSTRAINT waiter_tasks_confirm_actor_fk
    FOREIGN KEY (tenant_id, outlet_id, confirmed_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT waiter_tasks_complete_actor_fk
    FOREIGN KEY (tenant_id, outlet_id, completed_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT waiter_tasks_cancel_actor_fk
    FOREIGN KEY (tenant_id, outlet_id, cancelled_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT waiter_tasks_assistance_source_fk
    FOREIGN KEY (tenant_id, outlet_id, source_id)
    REFERENCES assistance_requests (tenant_id, outlet_id, request_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX waiter_tasks_one_per_source_idx
  ON waiter_tasks (tenant_id, outlet_id, source_type, source_id);

-- Append-only operational history; current-state rows are optimized for queues.
CREATE TABLE assistance_request_events (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL,
  actor_type TEXT NOT NULL,
  actor_account_id UUID,
  event_type TEXT NOT NULL,
  previous_status TEXT,
  next_status TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT assistance_request_events_pkey PRIMARY KEY (tenant_id, outlet_id, event_id),
  CONSTRAINT assistance_request_events_request_fk
    FOREIGN KEY (tenant_id, outlet_id, request_id)
    REFERENCES assistance_requests (tenant_id, outlet_id, request_id) ON DELETE RESTRICT,
  CONSTRAINT assistance_request_events_actor_type_check
    CHECK (actor_type IN ('GUEST', 'STAFF', 'SYSTEM')),
  CONSTRAINT assistance_request_events_actor_check
    CHECK ((actor_type = 'STAFF' AND actor_account_id IS NOT NULL)
      OR (actor_type <> 'STAFF' AND actor_account_id IS NULL)),
  CONSTRAINT assistance_request_events_staff_fk
    FOREIGN KEY (tenant_id, outlet_id, actor_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT assistance_request_events_type_check
    CHECK (event_type IN ('CREATED', 'ACKNOWLEDGED', 'RESOLVED')),
  CONSTRAINT assistance_request_events_status_check
    CHECK (next_status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED'))
);

CREATE TABLE waiter_task_events (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  actor_type TEXT NOT NULL,
  actor_account_id UUID,
  event_type TEXT NOT NULL,
  previous_status TEXT,
  next_status TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT waiter_task_events_pkey PRIMARY KEY (tenant_id, outlet_id, event_id),
  CONSTRAINT waiter_task_events_task_fk
    FOREIGN KEY (tenant_id, outlet_id, task_id)
    REFERENCES waiter_tasks (tenant_id, outlet_id, task_id) ON DELETE RESTRICT,
  CONSTRAINT waiter_task_events_actor_type_check
    CHECK (actor_type IN ('STAFF', 'SYSTEM')),
  CONSTRAINT waiter_task_events_actor_check
    CHECK ((actor_type = 'STAFF' AND actor_account_id IS NOT NULL)
      OR (actor_type = 'SYSTEM' AND actor_account_id IS NULL)),
  CONSTRAINT waiter_task_events_staff_fk
    FOREIGN KEY (tenant_id, outlet_id, actor_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT waiter_task_events_type_check
    CHECK (event_type IN ('CREATED', 'CONFIRMED', 'DONE', 'CANCELLED')),
  CONSTRAINT waiter_task_events_status_check
    CHECK (next_status IN ('OPEN', 'CONFIRMED', 'DONE', 'CANCELLED'))
);

CREATE FUNCTION reject_assistance_task_history_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'assistance and waiter task history is append-only'
    USING ERRCODE = '55000';
END;
$function$;

CREATE TRIGGER assistance_request_events_no_mutation
  BEFORE UPDATE OR DELETE ON assistance_request_events
  FOR EACH ROW EXECUTE FUNCTION reject_assistance_task_history_mutation();
CREATE TRIGGER assistance_request_events_no_truncate
  BEFORE TRUNCATE ON assistance_request_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_assistance_task_history_mutation();
CREATE TRIGGER waiter_task_events_no_mutation
  BEFORE UPDATE OR DELETE ON waiter_task_events
  FOR EACH ROW EXECUTE FUNCTION reject_assistance_task_history_mutation();
CREATE TRIGGER waiter_task_events_no_truncate
  BEFORE TRUNCATE ON waiter_task_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_assistance_task_history_mutation();

CREATE INDEX assistance_request_events_history_idx
  ON assistance_request_events (tenant_id, outlet_id, request_id, occurred_at, event_id);
CREATE INDEX waiter_task_events_history_idx
  ON waiter_task_events (tenant_id, outlet_id, task_id, occurred_at, event_id);

CREATE INDEX waiter_tasks_open_queue_idx
  ON waiter_tasks (tenant_id, outlet_id, status, created_at, task_id);

CREATE INDEX waiter_tasks_service_unit_idx
  ON waiter_tasks (tenant_id, outlet_id, service_unit_id, status, created_at);

COMMENT ON TABLE assistance_requests IS
  'Guest-originated requests remain visible until staff resolves them, including after their originating session ends.';
COMMENT ON TABLE waiter_tasks IS
  'Deterministic operational work items. AI recommendations are not stored as tasks; section assignment remains deferred under O-24/O-36.';

COMMIT;
