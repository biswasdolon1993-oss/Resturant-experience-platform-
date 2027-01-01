-- Rollback: 0012_serving_audit_integrity

BEGIN;

DROP TRIGGER order_line_serving_audit_no_truncate
  ON order_line_serving_audit;

DROP TRIGGER order_line_serving_audit_no_update
  ON order_line_serving_audit;

DROP FUNCTION reject_order_line_serving_audit_mutation();

ALTER TABLE order_line_serving_audit
  DROP CONSTRAINT order_line_serving_audit_line_once,
  DROP CONSTRAINT order_line_serving_audit_actor_fk;

COMMIT;
