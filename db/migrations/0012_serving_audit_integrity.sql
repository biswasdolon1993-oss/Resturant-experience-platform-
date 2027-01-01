-- Migration: 0012_serving_audit_integrity
-- Enforces staff-account ownership, one serving audit per order line,
-- and append-only behavior for serving audit records.

BEGIN;

ALTER TABLE order_line_serving_audit
  ADD CONSTRAINT order_line_serving_audit_actor_fk
    FOREIGN KEY (tenant_id, actor_account_id)
    REFERENCES staff_accounts (tenant_id, account_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT order_line_serving_audit_line_once
    UNIQUE (tenant_id, outlet_id, order_id, line_id);

CREATE FUNCTION reject_order_line_serving_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'order_line_serving_audit is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER order_line_serving_audit_no_update
  BEFORE UPDATE OR DELETE ON order_line_serving_audit
  FOR EACH ROW
  EXECUTE FUNCTION reject_order_line_serving_audit_mutation();

CREATE TRIGGER order_line_serving_audit_no_truncate
  BEFORE TRUNCATE ON order_line_serving_audit
  FOR EACH STATEMENT
  EXECUTE FUNCTION reject_order_line_serving_audit_mutation();

COMMENT ON CONSTRAINT order_line_serving_audit_actor_fk
  ON order_line_serving_audit IS
  'Serving audit actors must be real staff accounts in the same tenant.';
COMMENT ON CONSTRAINT order_line_serving_audit_line_once
  ON order_line_serving_audit IS
  'Each order line can have only one READY-to-SERVED audit record.';
COMMENT ON FUNCTION reject_order_line_serving_audit_mutation() IS
  'Prevents updates and deletes of serving audit records.';

COMMIT;
