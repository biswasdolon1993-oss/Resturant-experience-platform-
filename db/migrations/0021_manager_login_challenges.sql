-- Migration: 0021_manager_login_challenges
-- One-time, device-bound challenges for strict Manager multi-factor login.

BEGIN;

CREATE TABLE manager_login_challenges (
  challenge_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  manager_id VARCHAR(20) NOT NULL,
  device_id_hash CHAR(64) NOT NULL,
  nonce_hash CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT manager_login_challenges_manager_fk
    FOREIGN KEY (manager_id)
    REFERENCES staff_manager_profiles (manager_id) ON DELETE RESTRICT,
  CONSTRAINT manager_login_challenges_device_hash_check
    CHECK (device_id_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT manager_login_challenges_nonce_hash_check
    CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT manager_login_challenges_expiry_check
    CHECK (expires_at > created_at),
  CONSTRAINT manager_login_challenges_consumption_check
    CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX manager_login_challenges_manager_expiry_idx
  ON manager_login_challenges (manager_id, expires_at DESC);

CREATE INDEX manager_login_challenges_expiry_idx
  ON manager_login_challenges (expires_at)
  WHERE consumed_at IS NULL;

COMMENT ON TABLE manager_login_challenges IS
  'Short-lived, single-use challenges for Manager authentication. Only hashes of device identifiers and nonces are stored.';

COMMIT;
