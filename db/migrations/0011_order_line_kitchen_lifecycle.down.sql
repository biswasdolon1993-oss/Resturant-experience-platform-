-- Rollback: 0011_order_line_kitchen_lifecycle
-- Refuse rollback if lifecycle states or serving audit records would be lost.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM order_lines
    WHERE status IN ('IN_PREPARATION', 'READY', 'SERVED')
  ) THEN
    RAISE EXCEPTION 'Cannot roll back 0011 while order lines use kitchen or served states.';
  END IF;
  IF EXISTS (SELECT 1 FROM order_line_serving_audit) THEN
    RAISE EXCEPTION 'Cannot roll back 0011 while serving audit records exist.';
  END IF;
END
$$;

DROP TABLE order_line_serving_audit;

ALTER TABLE order_lines
  DROP CONSTRAINT order_lines_status_check;

ALTER TABLE order_lines
  ADD CONSTRAINT order_lines_status_check
  CHECK (status IN ('DRAFT', 'SUBMITTED', 'CANCELLED'));

COMMIT;
