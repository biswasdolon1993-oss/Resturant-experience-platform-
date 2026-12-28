-- Rollback for migration 0004_service_unit_qr_credentials.
-- Drops only the QR credential table and indexes introduced by 0004.

BEGIN;

DROP TABLE IF EXISTS service_unit_qr_credentials;

COMMIT;
