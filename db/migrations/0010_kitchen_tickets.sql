-- Migration: 0010_kitchen_tickets
-- Durable, outlet-scoped kitchen ticket aggregates and immutable order-line snapshots.
-- One ticket is created for each (order, primary kitchen station) pair.

BEGIN;

CREATE TABLE kitchen_tickets (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  ticket_id UUID NOT NULL DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  station_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  queued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT kitchen_tickets_pkey
    PRIMARY KEY (tenant_id, outlet_id, ticket_id),
  CONSTRAINT kitchen_tickets_ticket_order_unique
    UNIQUE (tenant_id, outlet_id, ticket_id, order_id),
  CONSTRAINT kitchen_tickets_order_station_unique
    UNIQUE (tenant_id, outlet_id, order_id, station_id),
  CONSTRAINT kitchen_tickets_ticket_id_unique
    UNIQUE (ticket_id),
  CONSTRAINT kitchen_tickets_order_fk
    FOREIGN KEY (tenant_id, outlet_id, order_id)
    REFERENCES customer_orders (tenant_id, outlet_id, order_id)
    ON DELETE RESTRICT,
  CONSTRAINT kitchen_tickets_station_fk
    FOREIGN KEY (tenant_id, outlet_id, station_id)
    REFERENCES kitchen_stations (tenant_id, outlet_id, station_id)
    ON DELETE RESTRICT,
  CONSTRAINT kitchen_tickets_status_check
    CHECK (status IN ('QUEUED', 'IN_PREPARATION', 'READY', 'CANCELLED')),
  CONSTRAINT kitchen_tickets_state_timestamps_check
    CHECK (
      (status = 'QUEUED'
        AND started_at IS NULL AND ready_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'IN_PREPARATION'
        AND started_at IS NOT NULL AND ready_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'READY'
        AND started_at IS NOT NULL AND ready_at IS NOT NULL AND cancelled_at IS NULL)
      OR
      (status = 'CANCELLED'
        AND ready_at IS NULL AND cancelled_at IS NOT NULL)
    ),
  CONSTRAINT kitchen_tickets_started_after_queued
    CHECK (started_at IS NULL OR started_at >= queued_at),
  CONSTRAINT kitchen_tickets_ready_after_started
    CHECK (ready_at IS NULL OR (started_at IS NOT NULL AND ready_at >= started_at)),
  CONSTRAINT kitchen_tickets_cancelled_after_queued
    CHECK (cancelled_at IS NULL OR cancelled_at >= queued_at),
  CONSTRAINT kitchen_tickets_updated_after_created
    CHECK (updated_at >= created_at)
);

CREATE INDEX kitchen_tickets_station_queue_idx
  ON kitchen_tickets
    (tenant_id, outlet_id, station_id, status, queued_at, ticket_id);

CREATE INDEX kitchen_tickets_order_history_idx
  ON kitchen_tickets
    (tenant_id, outlet_id, order_id, created_at, ticket_id);

CREATE TABLE kitchen_ticket_items (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  ticket_id UUID NOT NULL,
  order_id UUID NOT NULL,
  ticket_item_id UUID NOT NULL DEFAULT gen_random_uuid(),
  line_id UUID NOT NULL,
  quantity SMALLINT NOT NULL,
  unit_price_minor_units BIGINT NOT NULL,
  line_total_minor_units BIGINT NOT NULL,
  customer_instructions VARCHAR(1000) NOT NULL DEFAULT '',
  item_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT kitchen_ticket_items_pkey
    PRIMARY KEY (tenant_id, outlet_id, ticket_id, ticket_item_id),
  CONSTRAINT kitchen_ticket_items_ticket_order_fk
    FOREIGN KEY (tenant_id, outlet_id, ticket_id, order_id)
    REFERENCES kitchen_tickets (tenant_id, outlet_id, ticket_id, order_id)
    ON DELETE RESTRICT,
  CONSTRAINT kitchen_ticket_items_order_line_fk
    FOREIGN KEY (tenant_id, outlet_id, order_id, line_id)
    REFERENCES order_lines (tenant_id, outlet_id, order_id, line_id)
    ON DELETE RESTRICT,
  CONSTRAINT kitchen_ticket_items_order_line_unique
    UNIQUE (tenant_id, outlet_id, order_id, line_id),
  CONSTRAINT kitchen_ticket_items_ticket_item_id_unique
    UNIQUE (ticket_item_id),
  CONSTRAINT kitchen_ticket_items_quantity_check
    CHECK (quantity BETWEEN 1 AND 99),
  CONSTRAINT kitchen_ticket_items_unit_price_safe_integer
    CHECK (unit_price_minor_units BETWEEN 0 AND 9007199254740991),
  CONSTRAINT kitchen_ticket_items_total_safe_integer
    CHECK (line_total_minor_units BETWEEN 0 AND 9007199254740991),
  CONSTRAINT kitchen_ticket_items_total_matches_quantity
    CHECK (line_total_minor_units = unit_price_minor_units * quantity),
  CONSTRAINT kitchen_ticket_items_instructions_length
    CHECK (length(customer_instructions) <= 1000),
  CONSTRAINT kitchen_ticket_items_snapshot_object
    CHECK (jsonb_typeof(item_snapshot) = 'object')
);

CREATE INDEX kitchen_ticket_items_ticket_idx
  ON kitchen_ticket_items
    (tenant_id, outlet_id, ticket_id, created_at, ticket_item_id);

CREATE INDEX kitchen_ticket_items_order_line_idx
  ON kitchen_ticket_items
    (tenant_id, outlet_id, order_id, line_id);

COMMENT ON TABLE kitchen_tickets IS
  'Kitchen-owned ticket aggregate. One ticket per submitted order and primary station; status transitions are enforced by the kitchen domain and repository.';
COMMENT ON COLUMN kitchen_tickets.station_id IS
  'Immutable station selected from the OrderSubmitted line snapshot; historical tickets do not follow later menu-item station changes.';
COMMENT ON TABLE kitchen_ticket_items IS
  'Kitchen-owned copies of submitted order-line data. Consumers route from OrderSubmitted payloads and never reconstruct historical items from the live catalog.';
COMMENT ON COLUMN kitchen_ticket_items.item_snapshot IS
  'Immutable order-time item and customization snapshot copied from OrderSubmitted; JSON object only, never a live catalog reference.';

COMMIT;
