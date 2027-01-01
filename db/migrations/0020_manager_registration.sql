-- Migration: 0020_manager_registration
-- Owner-authorized, email-bound Manager registration with one-time WebAuthn enrollment.
-- Invitation tokens and OTPs are stored only as keyed digests; account activation is transactional.

BEGIN;

CREATE TABLE manager_registration_invitations (
  invitation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registry_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  issued_by_account_id UUID NOT NULL,
  invitation_token_hash CHAR(64) NOT NULL,
  manager_id VARCHAR(20) NOT NULL,
  authorized_email_normalized VARCHAR(254) NOT NULL,
  status TEXT NOT NULL DEFAULT 'ISSUED',
  expires_at TIMESTAMPTZ NOT NULL,
  full_name VARCHAR(120),
  otp_hash CHAR(64),
  otp_expires_at TIMESTAMPTZ,
  otp_failed_attempts SMALLINT NOT NULL DEFAULT 0,
  otp_last_sent_at TIMESTAMPTZ,
  email_verified_at TIMESTAMPTZ,
  webauthn_challenge VARCHAR(128),
  webauthn_challenge_expires_at TIMESTAMPTZ,
  webauthn_credential_id VARCHAR(1024),
  webauthn_public_key BYTEA,
  webauthn_sign_count BIGINT,
  webauthn_transports TEXT[] NOT NULL DEFAULT '{}',
  webauthn_verified_at TIMESTAMPTZ,
  redeemed_account_id UUID,
  redeemed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT manager_registration_invites_scope_unique
    UNIQUE (invitation_id, tenant_id, outlet_id),
  CONSTRAINT manager_registration_invites_registry_fk
    FOREIGN KEY (registry_id, tenant_id, outlet_id)
    REFERENCES staff_id_registry (registry_id, tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT manager_registration_invites_registry_unique UNIQUE (registry_id),
  CONSTRAINT manager_registration_invites_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT manager_registration_invites_issuer_membership_fk
    FOREIGN KEY (tenant_id, outlet_id, issued_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT manager_registration_invites_redeemer_fk
    FOREIGN KEY (tenant_id, redeemed_account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT manager_registration_invites_token_hash_check
    CHECK (invitation_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT manager_registration_invites_manager_id_check
    CHECK (manager_id ~ '^VYR-MGR-[A-Z0-9]{4,8}$'),
  CONSTRAINT manager_registration_invites_email_check
    CHECK (
      authorized_email_normalized = lower(btrim(authorized_email_normalized))
      AND length(authorized_email_normalized) BETWEEN 3 AND 254
    ),
  CONSTRAINT manager_registration_invites_status_check
    CHECK (status IN ('ISSUED','OTP_SENT','EMAIL_VERIFIED','WEBAUTHN_VERIFIED','REDEEMED','REVOKED','EXPIRED')),
  CONSTRAINT manager_registration_invites_expiry_check
    CHECK (expires_at > created_at),
  CONSTRAINT manager_registration_invites_attempts_check
    CHECK (otp_failed_attempts BETWEEN 0 AND 5),
  CONSTRAINT manager_registration_invites_otp_state_check
    CHECK (
      (otp_hash IS NULL AND otp_expires_at IS NULL)
      OR (otp_hash ~ '^[0-9a-f]{64}$' AND otp_expires_at IS NOT NULL)
    ),
  CONSTRAINT manager_registration_invites_webauthn_state_check
    CHECK (
      (webauthn_challenge IS NULL AND webauthn_challenge_expires_at IS NULL)
      OR (webauthn_challenge ~ '^[A-Za-z0-9_-]{32,128}$' AND webauthn_challenge_expires_at IS NOT NULL)
    ),
  CONSTRAINT manager_registration_invites_credential_state_check
    CHECK (
      (webauthn_credential_id IS NULL AND webauthn_public_key IS NULL
        AND webauthn_sign_count IS NULL AND webauthn_verified_at IS NULL)
      OR (webauthn_credential_id IS NOT NULL AND webauthn_public_key IS NOT NULL
        AND webauthn_sign_count >= 0 AND webauthn_verified_at IS NOT NULL)
    ),
  CONSTRAINT manager_registration_invites_redemption_state_check
    CHECK (
      (status = 'REDEEMED' AND redeemed_account_id IS NOT NULL AND redeemed_at IS NOT NULL)
      OR (status <> 'REDEEMED' AND redeemed_account_id IS NULL AND redeemed_at IS NULL)
    ),
  CONSTRAINT manager_registration_invites_revocation_state_check
    CHECK ((status = 'REVOKED' AND revoked_at IS NOT NULL) OR (status <> 'REVOKED' AND revoked_at IS NULL))
);

CREATE UNIQUE INDEX manager_registration_invites_token_hash_unique
  ON manager_registration_invitations (invitation_token_hash);
CREATE UNIQUE INDEX manager_registration_invites_manager_id_unique
  ON manager_registration_invitations (manager_id);
CREATE INDEX manager_registration_invites_scope_status_idx
  ON manager_registration_invitations (tenant_id, outlet_id, status, created_at DESC);
CREATE INDEX manager_registration_invites_expiry_idx
  ON manager_registration_invitations (expires_at)
  WHERE status IN ('ISSUED','OTP_SENT','EMAIL_VERIFIED','WEBAUTHN_VERIFIED');

CREATE TABLE staff_manager_profiles (
  tenant_id UUID NOT NULL,
  account_id UUID NOT NULL,
  manager_id VARCHAR(20) NOT NULL,
  full_name VARCHAR(120) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT staff_manager_profiles_pkey PRIMARY KEY (tenant_id, account_id),
  CONSTRAINT staff_manager_profiles_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_manager_profiles_manager_id_unique UNIQUE (manager_id),
  CONSTRAINT staff_manager_profiles_manager_id_check
    CHECK (manager_id ~ '^VYR-MGR-[A-Z0-9]{4,8}$'),
  CONSTRAINT staff_manager_profiles_name_check
    CHECK (length(btrim(full_name)) BETWEEN 2 AND 120)
);

CREATE TABLE staff_webauthn_credentials (
  credential_id VARCHAR(1024) PRIMARY KEY,
  tenant_id UUID NOT NULL,
  account_id UUID NOT NULL,
  public_key BYTEA NOT NULL,
  sign_count BIGINT NOT NULL DEFAULT 0,
  transports TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  CONSTRAINT staff_webauthn_credentials_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_webauthn_credentials_public_key_check
    CHECK (octet_length(public_key) BETWEEN 32 AND 4096),
  CONSTRAINT staff_webauthn_credentials_sign_count_check
    CHECK (sign_count >= 0)
);

CREATE INDEX staff_webauthn_credentials_account_idx
  ON staff_webauthn_credentials (tenant_id, account_id);

COMMENT ON TABLE manager_registration_invitations IS
  'Owner-issued Manager invitations. The authorized email, tenant, outlet and Manager ID are server-bound and cannot be supplied by the registrant.';
COMMENT ON COLUMN manager_registration_invitations.invitation_token_hash IS
  'SHA-256 digest of a 256-bit random invitation token; plaintext token is returned once and never persisted.';
COMMENT ON TABLE staff_webauthn_credentials IS
  'Verified WebAuthn credential material for staff authentication. Public keys only; never store authenticator private keys.';

COMMIT;
