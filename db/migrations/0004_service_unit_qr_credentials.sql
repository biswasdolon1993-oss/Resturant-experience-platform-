-- Migration: 0004_service_unit_qr_credentials
-- Stores hashes of per-table QR credentials; raw QR secrets are never persisted.
-- Credential issuance, validation, rotation policy and rate limiting remain application responsibilities.

BEGIN;

CREATE TABLE service_unit_qr_credentials (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  service_unit_id UUID NOT NULL,
  credential_id UUID NOT NULL DEFAULT gen_random_uuid(),
  credential_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT service_unit_qr_credentials_pkey
    PRIMARY KEY (tenant_id, outlet_id, service_unit_id, credential_id),
  CONSTRAINT service_unit_qr_credentials_id_unique
    UNIQUE (credential_id),
  CONSTRAINT service_unit_qr_credentials_hash_unique
    UNIQUE (credential_hash),
  CONSTRAINT service_unit_qr_credentials_service_unit_fk
    FOREIGN KEY (tenant_id, outlet_id, service_unit_id)
    REFERENCES service_units (tenant_id, outlet_id, service_unit_id)
    ON DELETE RESTRICT,
  CONSTRAINT service_unit_qr_credentials_hash_format
    CHECK (credential_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT service_unit_qr_credentials_status_check
    CHECK (status IN ('ACTIVE', 'REVOKED')),
  CONSTRAINT service_unit_qr_credentials_revocation_state_check
    CHECK (
      (status = 'ACTIVE' AND revoked_at IS NULL)
      OR (status = 'REVOKED' AND revoked_at IS NOT NULL AND revoked_at >= created_at)
    )
);

-- At most one currently valid QR credential per table. Rotation must revoke the
-- previous credential and insert its replacement in the same transaction.
CREATE UNIQUE INDEX service_unit_qr_credentials_one_active_per_unit_idx
  ON service_unit_qr_credentials (tenant_id, outlet_id, service_unit_id)
  WHERE status = 'ACTIVE';

CREATE INDEX service_unit_qr_credentials_history_idx
  ON service_unit_qr_credentials
    (tenant_id, outlet_id, service_unit_id, created_at DESC, credential_id);

COMMENT ON TABLE service_unit_qr_credentials IS
  'Stores only SHA-256 hex hashes of high-entropy QR credentials. Raw QR secrets are issued once and must never be stored or logged. A QR credential is a table-entry credential, not proof of a particular person identity.';
COMMENT ON COLUMN service_unit_qr_credentials.credential_hash IS
  'Lowercase SHA-256 hex digest of a cryptographically random QR credential; never store the raw credential.';
COMMENT ON COLUMN service_unit_qr_credentials.status IS
  'ACTIVE credentials can initialize table sessions; REVOKED credentials cannot. Application validation must also verify active table and session policy.';

COMMIT;
