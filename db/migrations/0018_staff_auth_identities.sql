-- Migration: 0018_staff_auth_identities
-- Links verified external identity-provider subjects to existing staff accounts.
-- Provider identity is never used to create an account or grant outlet membership.

BEGIN;

CREATE TABLE staff_auth_identities (
  identity_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  account_id UUID NOT NULL,
  provider TEXT NOT NULL,
  provider_subject TEXT NOT NULL,
  provider_email VARCHAR(254),
  provider_email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_authenticated_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT staff_auth_identities_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_auth_identities_provider_check
    CHECK (provider IN ('GOOGLE', 'APPLE')),
  CONSTRAINT staff_auth_identities_subject_nonblank
    CHECK (length(btrim(provider_subject)) BETWEEN 1 AND 255),
  CONSTRAINT staff_auth_identities_email_canonical
    CHECK (provider_email IS NULL OR
      (provider_email = lower(btrim(provider_email))
       AND length(provider_email) BETWEEN 3 AND 254)),
  CONSTRAINT staff_auth_identities_revocation_after_link
    CHECK (revoked_at IS NULL OR revoked_at >= linked_at),
  CONSTRAINT staff_auth_identities_last_auth_after_link
    CHECK (last_authenticated_at IS NULL OR last_authenticated_at >= linked_at)
);

CREATE UNIQUE INDEX staff_auth_identities_active_subject_unique_idx
  ON staff_auth_identities (provider, provider_subject)
  WHERE revoked_at IS NULL;

CREATE UNIQUE INDEX staff_auth_identities_active_account_provider_unique_idx
  ON staff_auth_identities (tenant_id, account_id, provider)
  WHERE revoked_at IS NULL;

CREATE INDEX staff_auth_identities_account_history_idx
  ON staff_auth_identities (tenant_id, account_id, linked_at DESC);

COMMENT ON TABLE staff_auth_identities IS
  'Verified Google/Apple subjects explicitly linked by an already authenticated staff member. Provider email is metadata only and never grants account access.';
COMMENT ON COLUMN staff_auth_identities.provider_subject IS
  'Stable opaque subject from the verified provider ID token; never an email address.';

COMMIT;
