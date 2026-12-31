-- Migration: 0020_tenant_level_owner
-- Enforces one immutable initial Owner identity per tenant and grants that
-- Owner an outlet membership for every current and future outlet.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT tenant_id
    FROM staff_outlet_memberships
    WHERE role = 'owner' AND status = 'ACTIVE'
    GROUP BY tenant_id
    HAVING COUNT(DISTINCT account_id) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot establish tenant-level ownership: a tenant has multiple active Owner accounts. Resolve ownership explicitly before applying migration 0020.';
  END IF;

  IF EXISTS (
    WITH canonical_owners AS (
      SELECT tenant_id, min(account_id::text)::uuid AS account_id
      FROM staff_outlet_memberships
      WHERE role = 'owner' AND status = 'ACTIVE'
      GROUP BY tenant_id
    )
    SELECT 1
    FROM canonical_owners owner
    INNER JOIN staff_outlet_memberships membership
      ON membership.tenant_id = owner.tenant_id
     AND membership.account_id = owner.account_id
    WHERE membership.status <> 'ACTIVE'
  ) THEN
    RAISE EXCEPTION
      'Cannot establish tenant-level ownership: a current Owner has a suspended or removed outlet membership. Resolve the membership explicitly before applying migration 0020.';
  END IF;
END;
$-- Migration: 0020_tenant_level_owner
-- Enforces one immutable initial Owner identity per tenant and grants that
-- Owner an outlet membership for every current and future outlet.

BEGIN;

DO $
BEGIN
  IF EXISTS (
    SELECT tenant_id
    FROM staff_outlet_memberships
    WHERE role = 'owner' AND status = 'ACTIVE'
    GROUP BY tenant_id
    HAVING COUNT(DISTINCT account_id) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot establish tenant-level ownership: a tenant has multiple active Owner accounts. Resolve ownership explicitly before applying migration 0020.';
  END IF;

  IF EXISTS (
    WITH canonical_owners AS (
      SELECT tenant_id, min(account_id::text)::uuid AS account_id
      FROM staff_outlet_memberships
      WHERE role = 'owner' AND status = 'ACTIVE'
      GROUP BY tenant_id
    )
    SELECT 1
    FROM canonical_owners owner
    INNER JOIN staff_outlet_memberships membership
      ON membership.tenant_id = owner.tenant_id
     AND membership.account_id = owner.account_id
    WHERE membership.status <> 'ACTIVE'
  ) THEN
    RAISE EXCEPTION
      'Cannot establish tenant-level ownership: a current Owner has a suspended or removed outlet membership. Resolve the membership explicitly before applying migration 0020.';
  END IF;
END;
$;

CREATE TABLE tenant_owners (
  tenant_id UUID PRIMARY KEY,
  account_id UUID NOT NULL,
  activation_registry_id UUID UNIQUE,
  activation_outlet_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenant_owners_account_fk
    FOREIGN KEY (tenant_id, account_id)
    REFERENCES staff_accounts (tenant_id, account_id) ON DELETE RESTRICT,
  CONSTRAINT tenant_owners_activation_registry_fk
    FOREIGN KEY (activation_registry_id, tenant_id, activation_outlet_id)
    REFERENCES staff_id_registry (registry_id, tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT tenant_owners_activation_pair_check
    CHECK (
      (activation_registry_id IS NULL AND activation_outlet_id IS NULL)
      OR
      (activation_registry_id IS NOT NULL AND activation_outlet_id IS NOT NULL)
    )
);

CREATE INDEX tenant_owners_account_idx
  ON tenant_owners (account_id, tenant_id);

-- Preserve one existing Owner account per tenant, if one already exists.
INSERT INTO tenant_owners (tenant_id, account_id, created_at)
SELECT tenant_id, min(account_id::text)::uuid, min(created_at)
FROM staff_outlet_memberships
WHERE role = 'owner' AND status = 'ACTIVE'
GROUP BY tenant_id;

-- Normalize the existing Owner's membership across every current outlet.
INSERT INTO staff_outlet_memberships
  (tenant_id, outlet_id, account_id, role, status)
SELECT owner.tenant_id, outlet.outlet_id, owner.account_id, 'owner', 'ACTIVE'
FROM tenant_owners owner
INNER JOIN outlets outlet ON outlet.tenant_id = owner.tenant_id
ON CONFLICT (tenant_id, outlet_id, account_id)
DO UPDATE SET
  role = 'owner',
  status = 'ACTIVE',
  authorization_version = staff_outlet_memberships.authorization_version + 1,
  updated_at = now();

CREATE OR REPLACE FUNCTION enforce_tenant_owner_membership()
RETURNS TRIGGER AS $$
DECLARE
  owner_account UUID;
BEGIN
  SELECT account_id INTO owner_account
  FROM tenant_owners
  WHERE tenant_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;

  IF TG_OP = 'DELETE' THEN
    IF OLD.role = 'owner' AND owner_account = OLD.account_id THEN
      RAISE EXCEPTION 'The tenant Owner membership cannot be deleted outside an ownership transfer.';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.role = 'owner' AND NEW.status = 'ACTIVE' AND
     (owner_account IS NULL OR owner_account <> NEW.account_id) THEN
    RAISE EXCEPTION 'Only the registered tenant Owner may hold an active Owner membership.';
  END IF;

  IF owner_account IS NOT NULL AND NEW.account_id = owner_account AND
     (NEW.role <> 'owner' OR NEW.status <> 'ACTIVE') THEN
    RAISE EXCEPTION 'The tenant Owner must retain an active Owner membership in every outlet.';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.role = 'owner' AND OLD.status = 'ACTIVE' AND OLD.account_id = owner_account AND
     (NEW.account_id <> owner_account OR NEW.role <> 'owner' OR NEW.status <> 'ACTIVE') THEN
    RAISE EXCEPTION 'The tenant Owner membership cannot be reassigned outside an ownership transfer.';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER staff_outlet_memberships_tenant_owner_guard
  BEFORE INSERT OR UPDATE OR DELETE ON staff_outlet_memberships
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_owner_membership();

CREATE OR REPLACE FUNCTION provision_tenant_owner_for_new_outlet()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO staff_outlet_memberships
    (tenant_id, outlet_id, account_id, role, status)
  SELECT NEW.tenant_id, NEW.outlet_id, owner.account_id, 'owner', 'ACTIVE'
  FROM tenant_owners owner
  WHERE owner.tenant_id = NEW.tenant_id
  ON CONFLICT (tenant_id, outlet_id, account_id)
  DO UPDATE SET
    role = 'owner',
    status = 'ACTIVE',
    authorization_version = staff_outlet_memberships.authorization_version + 1,
    updated_at = now();

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER outlets_provision_tenant_owner
  AFTER INSERT ON outlets
  FOR EACH ROW EXECUTE FUNCTION provision_tenant_owner_for_new_outlet();

CREATE OR REPLACE FUNCTION prevent_tenant_owner_direct_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Tenant ownership changes require the dedicated ownership-transfer workflow.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tenant_owners_no_direct_update_or_delete
  BEFORE UPDATE OR DELETE ON tenant_owners
  FOR EACH ROW EXECUTE FUNCTION prevent_tenant_owner_direct_mutation();

COMMENT ON TABLE tenant_owners IS
  'Canonical single Owner identity for a restaurant tenant. Owner outlet memberships are provisioned for every current and future outlet.';
COMMENT ON COLUMN tenant_owners.activation_registry_id IS
  'One-time Vyora Owner Activation registry record used to establish initial tenant ownership; null only for migrated legacy ownership.';

COMMIT;
