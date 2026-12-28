-- Migration: 0005_transactional_outbox
-- Durable, tenant/outlet-scoped event publication and consumer idempotency.
-- Producers must insert the outbox row in the same transaction as their module state.
-- Retry/backoff limits remain configuration decisions under O-20.

BEGIN;

CREATE TABLE outbox_events (
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  aggregate_type VARCHAR(80) NOT NULL,
  aggregate_id UUID NOT NULL,
  aggregate_sequence BIGINT NOT NULL,
  event_type VARCHAR(120) NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_attempt_at TIMESTAMPTZ,
  first_failed_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  last_error_code VARCHAR(100),
  claim_token UUID,
  claim_expires_at TIMESTAMPTZ,
  row_version BIGINT NOT NULL DEFAULT 1,
  CONSTRAINT outbox_events_pkey PRIMARY KEY (event_id),
  CONSTRAINT outbox_events_scope_event_unique
    UNIQUE (tenant_id, outlet_id, event_id),
  CONSTRAINT outbox_events_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT outbox_events_aggregate_type_nonblank
    CHECK (length(btrim(aggregate_type)) BETWEEN 1 AND 80),
  CONSTRAINT outbox_events_aggregate_sequence_positive
    CHECK (aggregate_sequence > 0),
  CONSTRAINT outbox_events_event_type_nonblank
    CHECK (length(btrim(event_type)) BETWEEN 1 AND 120),
  CONSTRAINT outbox_events_payload_object
    CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT outbox_events_status_check
    CHECK (status IN ('PENDING', 'PENDING_REDELIVERY', 'FAILED_DELIVERY', 'DELIVERED')),
  CONSTRAINT outbox_events_attempt_count_nonnegative
    CHECK (attempt_count >= 0),
  CONSTRAINT outbox_events_row_version_positive
    CHECK (row_version > 0),
  CONSTRAINT outbox_events_error_code_nonblank
    CHECK (last_error_code IS NULL OR length(btrim(last_error_code)) BETWEEN 1 AND 100),
  CONSTRAINT outbox_events_claim_pair
    CHECK ((claim_token IS NULL) = (claim_expires_at IS NULL)),
  CONSTRAINT outbox_events_claim_state
    CHECK (claim_token IS NULL OR status IN ('PENDING', 'PENDING_REDELIVERY')),
  CONSTRAINT outbox_events_timestamps
    CHECK (
      (last_attempt_at IS NULL OR last_attempt_at >= created_at)
      AND (first_failed_at IS NULL OR first_failed_at >= created_at)
      AND (delivered_at IS NULL OR delivered_at >= created_at)
    ),
  CONSTRAINT outbox_events_delivery_state
    CHECK (
      (status = 'PENDING'
        AND first_failed_at IS NULL
        AND delivered_at IS NULL
        AND next_attempt_at IS NOT NULL)
      OR
      (status = 'PENDING_REDELIVERY'
        AND first_failed_at IS NOT NULL
        AND delivered_at IS NULL
        AND next_attempt_at IS NOT NULL)
      OR
      (status = 'FAILED_DELIVERY'
        AND first_failed_at IS NOT NULL
        AND delivered_at IS NULL
        AND next_attempt_at IS NULL
        AND claim_token IS NULL)
      OR
      (status = 'DELIVERED'
        AND delivered_at IS NOT NULL
        AND next_attempt_at IS NULL
        AND claim_token IS NULL)
    )
);

-- A producer assigns a strictly increasing sequence within each aggregate.
CREATE UNIQUE INDEX outbox_events_aggregate_sequence_unique_idx
  ON outbox_events
    (tenant_id, outlet_id, aggregate_type, aggregate_id, aggregate_sequence);

-- Supports bounded relay polling. Workers must also hold later events while an
-- earlier event for the same aggregate is not DELIVERED.
CREATE INDEX outbox_events_ready_idx
  ON outbox_events (next_attempt_at, created_at, event_id)
  WHERE status IN ('PENDING', 'PENDING_REDELIVERY');

CREATE INDEX outbox_events_aggregate_order_idx
  ON outbox_events
    (tenant_id, outlet_id, aggregate_type, aggregate_id, aggregate_sequence, status);

CREATE INDEX outbox_events_failed_attention_idx
  ON outbox_events (tenant_id, outlet_id, first_failed_at DESC, event_id)
  WHERE status = 'FAILED_DELIVERY';

CREATE TABLE consumer_processed_events (
  consumer_name VARCHAR(100) NOT NULL,
  event_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  aggregate_type VARCHAR(80) NOT NULL,
  aggregate_id UUID NOT NULL,
  aggregate_sequence BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT consumer_processed_events_pkey
    PRIMARY KEY (consumer_name, event_id),
  CONSTRAINT consumer_processed_events_scope_sequence_unique
    UNIQUE (
      consumer_name,
      tenant_id,
      outlet_id,
      aggregate_type,
      aggregate_id,
      aggregate_sequence
    ),
  CONSTRAINT consumer_processed_events_event_fk
    FOREIGN KEY (tenant_id, outlet_id, event_id)
    REFERENCES outbox_events (tenant_id, outlet_id, event_id)
    ON DELETE RESTRICT,
  CONSTRAINT consumer_processed_events_consumer_name
    CHECK (length(btrim(consumer_name)) BETWEEN 1 AND 100),
  CONSTRAINT consumer_processed_events_aggregate_type
    CHECK (length(btrim(aggregate_type)) BETWEEN 1 AND 80),
  CONSTRAINT consumer_processed_events_sequence_positive
    CHECK (aggregate_sequence > 0)
);

CREATE INDEX consumer_processed_events_scope_history_idx
  ON consumer_processed_events
    (tenant_id, outlet_id, consumer_name, processed_at DESC);

-- Each consumer advances one aggregate cursor in the same transaction as its
-- business side effects and processed-event insert.
CREATE TABLE consumer_aggregate_offsets (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  consumer_name VARCHAR(100) NOT NULL,
  aggregate_type VARCHAR(80) NOT NULL,
  aggregate_id UUID NOT NULL,
  last_processed_sequence BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT consumer_aggregate_offsets_pkey
    PRIMARY KEY (
      tenant_id,
      outlet_id,
      consumer_name,
      aggregate_type,
      aggregate_id
    ),
  CONSTRAINT consumer_aggregate_offsets_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT consumer_aggregate_offsets_consumer_name
    CHECK (length(btrim(consumer_name)) BETWEEN 1 AND 100),
  CONSTRAINT consumer_aggregate_offsets_aggregate_type
    CHECK (length(btrim(aggregate_type)) BETWEEN 1 AND 80),
  CONSTRAINT consumer_aggregate_offsets_sequence_nonnegative
    CHECK (last_processed_sequence >= 0)
);

CREATE INDEX consumer_aggregate_offsets_updated_idx
  ON consumer_aggregate_offsets (tenant_id, outlet_id, updated_at DESC);

COMMENT ON TABLE outbox_events IS
  'Durable module events. Insert with the producer state change in one transaction; event payload and identity are immutable after insertion by application contract. Delivery is at least once.';
COMMENT ON COLUMN outbox_events.aggregate_sequence IS
  'Strictly increasing sequence scoped to tenant, outlet, aggregate type and aggregate ID. Consumers must not apply a later sequence before the next expected sequence.';
COMMENT ON COLUMN outbox_events.claim_token IS
  'Opaque relay lease token. A worker may complete or release a claim only while presenting the current token; expired leases can be reclaimed.';
COMMENT ON TABLE consumer_processed_events IS
  'Consumer idempotency ledger. Insert in the same transaction as consumer side effects so duplicate delivery cannot repeat those effects.';
COMMENT ON TABLE consumer_aggregate_offsets IS
  'Last contiguous event sequence applied by one consumer for one aggregate. Advance atomically with consumer side effects and processed-event insertion.';

COMMIT;
