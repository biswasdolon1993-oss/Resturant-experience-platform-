-- Migration: 0007_outbox_next_attempt_nullable
-- Aligns the schedule column nullability with the terminal delivery states
-- already enforced by 0005: DELIVERED and FAILED_DELIVERY have no next retry.

BEGIN;

ALTER TABLE outbox_events
  ALTER COLUMN next_attempt_at DROP NOT NULL;

COMMIT;
