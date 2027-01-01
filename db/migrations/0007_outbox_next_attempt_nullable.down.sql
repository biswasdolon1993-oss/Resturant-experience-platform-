-- Rollback for 0007_outbox_next_attempt_nullable.
-- Refuse rollback while terminal events rely on a NULL retry timestamp.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM outbox_events
    WHERE next_attempt_at IS NULL
  ) THEN
    RAISE EXCEPTION
      'Cannot restore NOT NULL on outbox_events.next_attempt_at: terminal events have NULL retry timestamps. Resolve or archive those events before rollback.';
  END IF;
END;
$$;

ALTER TABLE outbox_events
  ALTER COLUMN next_attempt_at SET NOT NULL;

COMMIT;
