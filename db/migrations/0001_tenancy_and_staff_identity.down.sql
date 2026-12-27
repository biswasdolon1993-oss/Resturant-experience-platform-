-- Rollback: 0001_tenancy_and_staff_identity
-- Drops only objects created by the matching up migration.
-- This is destructive and must only be used when the migration is safe to reverse.

BEGIN;

DROP TABLE IF EXISTS staff_security_events;
DROP TABLE IF EXISTS staff_shifts;
DROP TABLE IF EXISTS staff_outlet_memberships;
DROP TABLE IF EXISTS staff_sessions;
DROP TABLE IF EXISTS staff_accounts;
DROP TABLE IF EXISTS outlets;
DROP TABLE IF EXISTS tenants;

COMMIT;
