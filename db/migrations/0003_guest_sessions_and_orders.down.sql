-- Rollback for migration 0003_guest_sessions_and_orders.
-- Drops only objects introduced by 0003, in reverse dependency order.

BEGIN;

DROP TABLE IF EXISTS order_lines;
DROP TABLE IF EXISTS customer_orders;
DROP TABLE IF EXISTS service_unit_sessions;
DROP TABLE IF EXISTS service_units;

COMMIT;
