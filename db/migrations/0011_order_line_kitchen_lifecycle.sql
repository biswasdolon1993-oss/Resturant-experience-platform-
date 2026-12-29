-- Migration: 0011_order_line_kitchen_lifecycle
-- Extends order-line state for kitchen progress and records waiter-confirmed serving.
-- Post-submission cancellation policy remains governed by O-19 and is not changed here.

BEGIN;

ALTER TABLE order_lines
  DROP CONSTRAINT order_lines_status_check;

ALTER TABLE order_lines
  ADD CONSTRAINT order_lines_status_check
  CHECK (status IN (
    'DRAFT', 'SUBMITTED', 'IN_PREPARATION', 'READY', 'SERVED', 'CANCELLED'
  ));

CREATE TABLE order_line_serving_audit (
  audit_id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  service_unit_id UUID NOT NULL,
  order_id UUID NOT NULL,
  line_id UUID NOT NULL,
  actor_account_id UUID NOT NULL,
  actor_role TEXT NOT NULL,
  previous_state TEXT NOT NULL DEFAULT 'READY',
  new_state TEXT NOT NULL DEFAULT 'SERVED',
  occurred_at TIMESTAMPTZ NOT NULL,
  client_request_id UUID NOT NULL,
  CONSTRAINT order_line_serving_audit_pkey PRIMARY KEY (audit_id),
  CONSTRAINT order_line_serving_audit_request_unique
    UNIQUE (tenant_id, outlet_id, client_request_id),
  CONSTRAINT order_line_serving_audit_service_unit_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id)
    REFERENCES service_units (tenant_id, outlet_id, service_unit_id)
    ON DELETE RESTRICT,
  CONSTRAINT order_line_serving_audit_line_fk
    FOREIGN KEY (tenant_id, outlet_id, order_id, line_id)
    REFERENCES order_lines (tenant_id, outlet_id, order_id, line_id)
    ON DELETE RESTRICT,
  CONSTRAINT order_line_serving_audit_actor_role_check
    CHECK (actor_role IN ('waiter', 'manager', 'owner')),
  CONSTRAINT order_line_serving_audit_transition_check
    CHECK (previous_state = 'READY' AND new_state = 'SERVED'),
  CONSTRAINT order_line_serving_audit_timestamp_check
    CHECK (occurred_at IS NOT NULL)
);

CREATE INDEX order_line_serving_audit_line_history_idx
  ON order_line_serving_audit
    (tenant_id, outlet_id, order_id, line_id, occurred_at DESC);

COMMENT ON TABLE order_line_serving_audit IS
  'Immutable record of staff-confirmed READY-to-SERVED transitions. Kitchen, guest and AI actors cannot create serving records.';

COMMIT;
