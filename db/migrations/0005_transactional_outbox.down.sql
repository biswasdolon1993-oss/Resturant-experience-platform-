-- Rollback for migration 0005_transactional_outbox.
-- Drops only the outbox and consumer-delivery structures introduced by 0005.

BEGIN;

DROP TABLE IF EXISTS consumer_aggregate_offsets;
DROP TABLE IF EXISTS consumer_processed_events;
DROP TABLE IF EXISTS outbox_events;

COMMIT;
