-- Migration: 0001_tenancy_and_staff_identity
-- PostgreSQL baseline for tenant/outlet registry and staff identity.
-- Requires PostgreSQL 13+ for built-in gen_random_uuid().
-- This migration intentionally does not enable RLS or create runtime roles/grants.
-- Application services must still enforce authorization and tenant/outlet scope.

BEGIN;

CREATE TABLE tenants (
  tenant_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name VARCHAR(200) NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenants_display_name_nonblank CHECK (length(btrim(display_name)) > 0),
  CONSTRAINT tenants_status_check CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DISABLED'))
);

CREATE TABLE outlets (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL DEFAULT gen_random_uuid(),
  display_name VARCHAR(200) NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT outlets_pkey PRIMARY KEY (tenant_id, outlet_id),
  CONSTRAINT outlets_tenant_fk FOREIGN KEY (tenant_id)
    REFERENCES tenants (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT outlets_display_name_nonblank CHECK (length(btrim(display_name)) > 0),
  CONSTRAINT outlets_status_check CHECK (status IN ('ACTIVE', 'SUSPENDED', 'CLOSED'))
);

CREATE INDEX outlets_tenant_status_name_idx
  ON outlets (tenant_id, status, display_name);

CREATE TABLE staff_accounts (
  tenant_id UUID NOT NULL,
  account_id UUID NOT NULL DEFAULT gen_random_uuid(),
  email_normalized VARCHAR(254),
  phone_e164 VARCHAR(16),
  password_hash TEXT NOT NULL,
  email_verified_at TIMESTAMPTZ,
  phone_verified_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  credential_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT staff_accounts_pkey PRIMARY KEY (tenant_id, account_id),
  CONSTRAINT staff_accounts_account_id_unique UNIQUE (account_id),
  CONSTRAINT staff_accounts_tenant_fk FOREIGN KEY (tenant_id)
    REFERENCES tenants (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT staff_accounts_identifier_required
    CHECK (email_normalized IS NOT NULL OR phone_e164 IS NOT NULL),
  CONSTRAINT staff_accounts_email_canonical
    CHECK (email_normalized IS NULL OR
      (email_normalized = lower(btrim(email_normalized))
       AND length(email_normalized) BETWEEN 3 AND 254)),
  CONSTRAINT staff_accounts_phone_e164
    CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  CONSTRAINT staff_accounts_password_hash_nonblank
    CHECK (length(password_hash) > 0),
  CONSTRAINT staff_accounts_status_check
    CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DISABLED')),
  CONSTRAINT staff_accounts_credential_version_positive
    CHECK (credential_version > 0)
);

-- Identifier uniqueness is SaaS-wide, not tenant-scoped.
CREATE UNIQUE INDEX staff_accounts_email_global_unique_idx
  ON staff_accounts (email_normalized)
  WHERE email_normalized IS NOT NULL;

CREATE UNIQUE INDEX staff_accounts_phone_global_unique_idx
  ON staff_accounts (phone_e164)
  WHERE phone_e164 IS NOT NULL;

CREATE TABLE staff_sessions (
  tenant_id UUID NOT NULL,
  session_id UUID NOT NULL DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  token_hash TEXT NOT NULL,
  credential_version BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  idle_expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  CONSTRAINT staff_sessions_pkey PRIMARY KEY (tenant_id, session_id),
  CONSTRAINT staff_sessions_session_id_unique UNIQUE (session_id),
  CONSTRAINT staff_sessions_session_account_unique
    UNIQUE (tenant_id, session_id, account_id),
  CONSTRAINT staff_sessions_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_sessions_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT staff_sessions_token_hash_format
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT staff_sessions_credential_version_positive
    CHECK (credential_version > 0),
  CONSTRAINT staff_sessions_timestamps_check
    CHECK (
      created_at <= last_seen_at
      AND created_at < absolute_expires_at
      AND idle_expires_at <= absolute_expires_at
    ),
  CONSTRAINT staff_sessions_revocation_reason_length
    CHECK (revocation_reason IS NULL OR length(revocation_reason) <= 100)
);

CREATE INDEX staff_sessions_active_account_idx
  ON staff_sessions (tenant_id, account_id)
  WHERE revoked_at IS NULL;

CREATE INDEX staff_sessions_active_idle_expiry_idx
  ON staff_sessions (idle_expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX staff_sessions_active_absolute_expiry_idx
  ON staff_sessions (absolute_expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE staff_outlet_memberships (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  account_id UUID NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  authorization_version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT staff_outlet_memberships_pkey
    PRIMARY KEY (tenant_id, outlet_id, account_id),
  CONSTRAINT staff_outlet_memberships_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT staff_outlet_memberships_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_outlet_memberships_role_check
    CHECK (role IN ('waiter', 'kitchen', 'manager', 'owner')),
  CONSTRAINT staff_outlet_memberships_status_check
    CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REMOVED')),
  CONSTRAINT staff_outlet_memberships_authorization_version_positive
    CHECK (authorization_version > 0)
);

CREATE INDEX staff_outlet_memberships_account_discovery_idx
  ON staff_outlet_memberships (tenant_id, account_id, status, outlet_id);

CREATE INDEX staff_outlet_memberships_roster_idx
  ON staff_outlet_memberships (tenant_id, outlet_id, status, role);

CREATE TABLE staff_shifts (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  shift_id UUID NOT NULL DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  started_by_account_id UUID NOT NULL,
  ended_by_account_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT staff_shifts_pkey PRIMARY KEY (tenant_id, outlet_id, shift_id),
  CONSTRAINT staff_shifts_membership_fk
    FOREIGN KEY (tenant_id, outlet_id, account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id)
    ON DELETE RESTRICT,
  CONSTRAINT staff_shifts_started_by_membership_fk
    FOREIGN KEY (tenant_id, outlet_id, started_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id)
    ON DELETE RESTRICT,
  CONSTRAINT staff_shifts_ended_by_membership_fk
    FOREIGN KEY (tenant_id, outlet_id, ended_by_account_id)
    REFERENCES staff_outlet_memberships (tenant_id, outlet_id, account_id)
    ON DELETE RESTRICT,
  CONSTRAINT staff_shifts_status_check CHECK (status IN ('ACTIVE', 'ENDED')),
  CONSTRAINT staff_shifts_end_state_check
    CHECK (
      (status = 'ACTIVE' AND ended_at IS NULL AND ended_by_account_id IS NULL)
      OR
      (status = 'ENDED' AND ended_at IS NOT NULL AND ended_by_account_id IS NOT NULL)
    ),
  CONSTRAINT staff_shifts_end_after_start CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE UNIQUE INDEX staff_shifts_one_active_per_staff_outlet_idx
  ON staff_shifts (tenant_id, outlet_id, account_id)
  WHERE status = 'ACTIVE';

CREATE INDEX staff_shifts_outlet_history_idx
  ON staff_shifts (tenant_id, outlet_id, started_at DESC);

CREATE TABLE staff_security_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  outlet_id UUID,
  account_id UUID,
  session_id UUID,
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  correlation_id UUID,
  details JSONB,
  CONSTRAINT staff_security_events_tenant_fk
    FOREIGN KEY (tenant_id)
    REFERENCES tenants (tenant_id) ON DELETE RESTRICT,
  CONSTRAINT staff_security_events_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT staff_security_events_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_security_events_session_account_fk
    FOREIGN KEY (tenant_id, session_id, account_id)
    REFERENCES staff_sessions (tenant_id, session_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT staff_security_events_session_requires_account
    CHECK (session_id IS NULL OR account_id IS NOT NULL),
  CONSTRAINT staff_security_events_event_type_nonblank
    CHECK (length(btrim(event_type)) BETWEEN 1 AND 100),
  CONSTRAINT staff_security_events_outcome_check
    CHECK (outcome IN ('SUCCESS', 'DENIED', 'FAILURE')),
  CONSTRAINT staff_security_events_details_object
    CHECK (details IS NULL OR jsonb_typeof(details) = 'object')
);

CREATE INDEX staff_security_events_tenant_time_idx
  ON staff_security_events (tenant_id, occurred_at DESC);

CREATE INDEX staff_security_events_account_time_idx
  ON staff_security_events (tenant_id, account_id, occurred_at DESC)
  WHERE account_id IS NOT NULL;

CREATE INDEX staff_security_events_outlet_time_idx
  ON staff_security_events (tenant_id, outlet_id, occurred_at DESC)
  WHERE outlet_id IS NOT NULL;

COMMENT ON TABLE staff_security_events IS
  'Tenant-known identity security events. Runtime append-only grants and retention controls must be configured separately. Unknown-identifier failures belong in a separately designed platform-scoped stream.';

COMMENT ON COLUMN staff_accounts.email_normalized IS
  'Canonical lowercase email. Application normalization and verification policy remain mandatory.';

COMMENT ON COLUMN staff_accounts.phone_e164 IS
  'Canonical E.164 phone number. Application normalization and verification policy remain mandatory.';

COMMENT ON COLUMN staff_sessions.token_hash IS
  'SHA-256 hex digest of the opaque random session token; never store the raw token.';

COMMENT ON COLUMN staff_sessions.idle_expires_at IS
  'Current idle expiry, renewed atomically and always capped by absolute_expires_at.';

COMMENT ON COLUMN staff_outlet_memberships.authorization_version IS
  'Increment on role, status, or authorization-binding changes; permissions are derived from the canonical role map.';

COMMENT ON COLUMN staff_shifts.started_by_account_id IS
  'Staff actor who started the shift; must have a membership in the same outlet.';

COMMENT ON COLUMN staff_shifts.ended_by_account_id IS
  'Staff actor who ended the shift; must have a membership in the same outlet.';

COMMIT;
