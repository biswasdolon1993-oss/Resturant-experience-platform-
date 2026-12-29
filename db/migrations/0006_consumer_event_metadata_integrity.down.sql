-- Rollback for migration 0006_consumer_event_metadata_integrity.
-- Restores the original scope/event reference from migration 0005.

BEGIN;

ALTER TABLE consumer_processed_events
  DROP CONSTRAINT consumer_processed_events_event_metadata_fk;

ALTER TABLE consumer_processed_events
  ADD CONSTRAINT consumer_processed_events_event_fk
  FOREIGN KEY (tenant_id, outlet_id, event_id)
  REFERENCES outbox_events (tenant_id, outlet_id, event_id)
  ON DELETE RESTRICT;

ALTER TABLE outbox_events
  DROP CONSTRAINT outbox_events_consumer_metadata_unique;

COMMIT;
