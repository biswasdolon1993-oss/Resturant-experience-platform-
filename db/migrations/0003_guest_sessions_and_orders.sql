-- Migration: 0003_guest_sessions_and_orders
-- MVP service-unit registry, guest service-unit sessions, and customer orders.
-- Service units are TABLE-only in this phase; ROOM/LOUNGE remain future extensions.
-- Guest session rows establish database ownership references, not authentication by themselves.
-- Prices are integer minor currency units; currency code/scale remain separately configured.

BEGIN;

CREATE TABLE service_units (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  service_unit_id UUID NOT NULL DEFAULT gen_random_uuid(),
  unit_type TEXT NOT NULL DEFAULT 'TABLE',
  display_name VARCHAR(120) NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT service_units_pkey PRIMARY KEY (tenant_id, outlet_id, service_unit_id),
  CONSTRAINT service_units_id_unique UNIQUE (service_unit_id),
  CONSTRAINT service_units_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT service_units_type_mvp_check CHECK (unit_type = 'TABLE'),
  CONSTRAINT service_units_name_nonblank
    CHECK (length(btrim(display_name)) BETWEEN 1 AND 120),
  CONSTRAINT service_units_status_check CHECK (status IN ('ACTIVE', 'INACTIVE'))
);

CREATE INDEX service_units_outlet_status_name_idx
  ON service_units (tenant_id, outlet_id, status, display_name, service_unit_id);

CREATE TABLE service_unit_sessions (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  service_unit_id UUID NOT NULL,
  service_unit_session_id UUID NOT NULL DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'OPEN',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT service_unit_sessions_pkey
    PRIMARY KEY (tenant_id, outlet_id, service_unit_id, service_unit_session_id),
  CONSTRAINT service_unit_sessions_session_id_unique
    UNIQUE (service_unit_session_id),
  CONSTRAINT service_unit_sessions_unit_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id)
    REFERENCES service_units (tenant_id, outlet_id, service_unit_id) ON DELETE RESTRICT,
  CONSTRAINT service_unit_sessions_status_check CHECK (status IN ('OPEN', 'CLOSED')),
  CONSTRAINT service_unit_sessions_state_check
    CHECK (
      (status = 'OPEN' AND closed_at IS NULL)
      OR (status = 'CLOSED' AND closed_at IS NOT NULL AND closed_at >= opened_at)
    )
);

CREATE UNIQUE INDEX service_unit_sessions_one_open_per_unit_idx
  ON service_unit_sessions (tenant_id, outlet_id, service_unit_id)
  WHERE status = 'OPEN';

CREATE INDEX service_unit_sessions_history_idx
  ON service_unit_sessions (tenant_id, outlet_id, service_unit_id, opened_at DESC);

CREATE TABLE customer_orders (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  order_id UUID NOT NULL DEFAULT gen_random_uuid(),
  service_unit_id UUID NOT NULL,
  service_unit_session_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  version BIGINT NOT NULL DEFAULT 1,
  subtotal_minor_units BIGINT NOT NULL DEFAULT 0,
  customer_instructions VARCHAR(1000) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ,
  CONSTRAINT customer_orders_pkey PRIMARY KEY (tenant_id, outlet_id, order_id),
  CONSTRAINT customer_orders_id_unique UNIQUE (order_id),
  CONSTRAINT customer_orders_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT customer_orders_service_unit_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id)
    REFERENCES service_units (tenant_id, outlet_id, service_unit_id) ON DELETE RESTRICT,
  CONSTRAINT customer_orders_service_session_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id, service_unit_session_id)
    REFERENCES service_unit_sessions
      (tenant_id, outlet_id, service_unit_id, service_unit_session_id)
    ON DELETE RESTRICT,
  CONSTRAINT customer_orders_status_check
    CHECK (status IN ('DRAFT', 'SUBMITTED', 'CANCELLED')),
  CONSTRAINT customer_orders_version_positive CHECK (version > 0),
  CONSTRAINT customer_orders_subtotal_safe_integer
    CHECK (subtotal_minor_units BETWEEN 0 AND 9007199254740991),
  CONSTRAINT customer_orders_instructions_length
    CHECK (length(customer_instructions) <= 1000),
  CONSTRAINT customer_orders_submission_state_check
    CHECK (
      (status = 'DRAFT' AND submitted_at IS NULL)
      OR (status = 'SUBMITTED' AND submitted_at IS NOT NULL AND submitted_at >= created_at)
      OR (status = 'CANCELLED' AND submitted_at IS NULL)
    ),
  CONSTRAINT customer_orders_updated_after_created CHECK (updated_at >= created_at)
);

CREATE INDEX customer_orders_guest_session_history_idx
  ON customer_orders
    (tenant_id, outlet_id, service_unit_id, service_unit_session_id, created_at DESC);

CREATE INDEX customer_orders_outlet_status_time_idx
  ON customer_orders (tenant_id, outlet_id, status, created_at DESC);

CREATE TABLE order_lines (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  order_id UUID NOT NULL,
  line_id UUID NOT NULL DEFAULT gen_random_uuid(),
  quantity SMALLINT NOT NULL,
  unit_price_minor_units BIGINT NOT NULL,
  line_total_minor_units BIGINT NOT NULL,
  customer_instructions VARCHAR(1000) NOT NULL DEFAULT '',
  item_snapshot JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT order_lines_pkey PRIMARY KEY (tenant_id, outlet_id, order_id, line_id),
  CONSTRAINT order_lines_line_id_unique UNIQUE (line_id),
  CONSTRAINT order_lines_order_fk
    FOREIGN KEY (tenant_id, outlet_id, order_id)
    REFERENCES customer_orders (tenant_id, outlet_id, order_id) ON DELETE RESTRICT,
  CONSTRAINT order_lines_quantity_check CHECK (quantity BETWEEN 1 AND 99),
  CONSTRAINT order_lines_unit_price_safe_integer
    CHECK (unit_price_minor_units BETWEEN 0 AND 9007199254740991),
  CONSTRAINT order_lines_total_safe_integer
    CHECK (line_total_minor_units BETWEEN 0 AND 9007199254740991),
  CONSTRAINT order_lines_total_matches_quantity
    CHECK (line_total_minor_units = unit_price_minor_units * quantity),
  CONSTRAINT order_lines_instructions_length
    CHECK (length(customer_instructions) <= 1000),
  CONSTRAINT order_lines_snapshot_object
    CHECK (jsonb_typeof(item_snapshot) = 'object'),
  CONSTRAINT order_lines_status_check
    CHECK (status IN ('DRAFT', 'SUBMITTED', 'CANCELLED'))
);

CREATE INDEX order_lines_order_idx
  ON order_lines (tenant_id, outlet_id, order_id, created_at, line_id);

COMMENT ON TABLE service_units IS
  'MVP service-unit registry. TABLE is the only enabled type; future hospitality types require a separately approved extension.';
COMMENT ON TABLE service_unit_sessions IS
  'Guest-facing service-unit session ownership reference. This row is not proof of QR authenticity or guest authentication.';
COMMENT ON TABLE customer_orders IS
  'Guest order aggregate. Repository transactions must lock the order, enforce expected version/state, and maintain subtotal atomically.';
COMMENT ON TABLE order_lines IS
  'Order-time item/customization snapshot. Snapshot content is historical display data, not a source of current menu pricing.';
COMMENT ON COLUMN order_lines.item_snapshot IS
  'JSON object containing item and customization IDs, labels, base price and selected price adjustments as accepted at order time.';
COMMENT ON COLUMN customer_orders.subtotal_minor_units IS
  'Maintained by the repository in the same transaction as line inserts; currency identity and scale are configured separately.';

COMMIT;
