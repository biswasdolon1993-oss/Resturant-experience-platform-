-- Migration: 0006_consumer_event_metadata_integrity
-- Ensure consumer idempotency metadata matches the exact referenced outbox event.
-- This is a forward-only correction to the already-applied migration 0005.

BEGIN;

-- PostgreSQL requires a unique key matching the complete referenced column list.
-- event_id is globally unique already; this composite key makes the full event
-- identity and aggregate sequence referenceable as one integrity boundary.
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_consumer_metadata_unique
  UNIQUE (
    tenant_id,
    outlet_id,
    event_id,
    aggregate_type,
    aggregate_id,
    aggregate_sequence
  );

-- Replace the scope/event-only reference with a reference that also verifies
-- every aggregate identity and ordering field stored by the consumer.
ALTER TABLE consumer_processed_events
  DROP CONSTRAINT consumer_processed_events_event_fk;

ALTER TABLE consumer_processed_events
  ADD CONSTRAINT consumer_processed_events_event_metadata_fk
  FOREIGN KEY (
    tenant_id,
    outlet_id,
    event_id,
    aggregate_type,
    aggregate_id,
    aggregate_sequence
  )
  REFERENCES outbox_events (
    tenant_id,
    outlet_id,
    event_id,
    aggregate_type,
    aggregate_id,
    aggregate_sequence
  )
  ON DELETE RESTRICT;

COMMIT;
