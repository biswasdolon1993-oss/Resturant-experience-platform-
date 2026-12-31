-- Migration: 0019_staff_id_registry
-- Stores only keyed fingerprints of memorable IDs and Argon2id hashes of activation secrets.
-- Original Staff IDs and activation secrets are never persisted.

BEGIN;

CREATE TABLE staff_id_registry (
  registry_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  invitation_kind TEXT NOT NULL,
  identifier_fingerprint CHAR(64) NOT NULL,
  fingerprint_key_version SMALLINT NOT NULL DEFAULT 1,
  activation_secret_hash TEXT NOT NULL,
  permitted_role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ISSUED',
  expires_at TIMESTAMPTZ NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  issued_by_account_id UUID,
  redeemed_account_id UUID,
  redeemed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT staff_id_registry_registry_scope_unique UNIQUE (registry_id, tenant_id, outlet_id),
  CONSTRAINT staff_id_registry_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES tenants (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_issuer_fk
    FOREIGN KEY (tenant_id, issued_by_account_id) REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_redeemer_fk
    FOREIGN KEY (tenant_id, redeemed_account_id) REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_kind_check
    CHECK (invitation_kind IN ('STAFF', 'OWNER_ACTIVATION')),
  CONSTRAINT staff_id_registry_fingerprint_check
    CHECK (identifier_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT staff_id_registry_key_version_check
    CHECK (fingerprint_key_version BETWEEN 1 AND 32767),
  CONSTRAINT staff_id_registry_secret_hash_check
    CHECK (length(activation_secret_hash) BETWEEN 80 AND 512),
  CONSTRAINT staff_id_registry_role_check
    CHECK (
      (invitation_kind = 'OWNER_ACTIVATION' AND permitted_role = 'owner')
      OR
      (invitation_kind = 'STAFF' AND permitted_role IN ('manager', 'waiter', 'kitchen'))
    ),
  CONSTRAINT staff_id_registry_status_check
    CHECK (status IN ('ISSUED', 'DISTRIBUTED', 'REDEEMED', 'REVOKED', 'EXPIRED')),
  CONSTRAINT staff_id_registry_expiry_check CHECK (expires_at > issued_at),
  CONSTRAINT staff_id_registry_redemption_state_check
    CHECK (
      (status = 'REDEEMED' AND redeemed_account_id IS NOT NULL AND redeemed_at IS NOT NULL)
      OR
      (status <> 'REDEEMED' AND redeemed_account_id IS NULL AND redeemed_at IS NULL)
    ),
  CONSTRAINT staff_id_registry_revocation_state_check
    CHECK ((status = 'REVOKED' AND revoked_at IS NOT NULL) OR (status <> 'REVOKED' AND revoked_at IS NULL))
);

CREATE UNIQUE INDEX staff_id_registry_fingerprint_unique_idx
  ON staff_id_registry (tenant_id, fingerprint_key_version, identifier_fingerprint);

CREATE UNIQUE INDEX staff_id_registry_single_owner_activation_idx
  ON staff_id_registry (tenant_id)
  WHERE invitation_kind = 'OWNER_ACTIVATION' AND status IN ('ISSUED', 'DISTRIBUTED', 'REDEEMED');

CREATE INDEX staff_id_registry_outlet_status_idx
  ON staff_id_registry (tenant_id, outlet_id, status, issued_at DESC);

CREATE INDEX staff_id_registry_expiry_idx
  ON staff_id_registry (expires_at)
  WHERE status IN ('ISSUED', 'DISTRIBUTED');

CREATE INDEX staff_id_registry_redeemer_idx
  ON staff_id_registry (tenant_id, redeemed_account_id)
  WHERE redeemed_account_id IS NOT NULL;

CREATE TABLE staff_id_registry_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registry_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  actor_account_id UUID,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT staff_id_registry_events_registry_fk
    FOREIGN KEY (registry_id, tenant_id, outlet_id)
    REFERENCES staff_id_registry (registry_id, tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_events_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES tenants (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_events_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_events_actor_fk
    FOREIGN KEY (tenant_id, actor_account_id) REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_id_registry_events_type_check
    CHECK (event_type IN ('ISSUED', 'DISTRIBUTED', 'REDEEMED', 'REVOKED', 'EXPIRED')),
  CONSTRAINT staff_id_registry_events_details_object
    CHECK (jsonb_typeof(details) = 'object')
);

CREATE INDEX staff_id_registry_events_tenant_time_idx
  ON staff_id_registry_events (tenant_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION prevent_staff_id_registry_event_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'staff ID registry events are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER staff_id_registry_events_no_update
  BEFORE UPDATE OR DELETE ON staff_id_registry_events
  FOR EACH ROW EXECUTE FUNCTION prevent_staff_id_registry_event_mutation();

COMMENT ON TABLE staff_id_registry IS
  'Privacy-preserving Vyora invitation registry. It stores tenant-scoped keyed fingerprints, never original Staff IDs or activation secrets.';
COMMENT ON COLUMN staff_id_registry.identifier_fingerprint IS
  'HMAC-SHA-256 fingerprint over tenant ID and canonical identifier; original identifier is intentionally unrecoverable.';
COMMENT ON COLUMN staff_id_registry.activation_secret_hash IS
  'Argon2id hash of a high-entropy one-time activation secret; never store the plaintext secret.';
COMMENT ON TABLE staff_id_registry_events IS
  'Append-only audit history for Staff ID and Owner Activation ID lifecycle events. Event details must never contain identifiers or secrets.';

COMMIT;
