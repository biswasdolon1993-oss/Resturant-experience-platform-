-- Rollback: 0020_tenant_level_owner
-- Removes tenant-level ownership enforcement. Existing outlet membership rows
-- are intentionally retained; this rollback does not delete or demote staff.

BEGIN;

DROP TRIGGER IF EXISTS tenant_owners_no_direct_update_or_delete ON tenant_owners;
DROP FUNCTION IF EXISTS prevent_tenant_owner_direct_mutation();

DROP TRIGGER IF EXISTS outlets_provision_tenant_owner ON outlets;
DROP FUNCTION IF EXISTS provision_tenant_owner_for_new_outlet();

DROP TRIGGER IF EXISTS staff_outlet_memberships_tenant_owner_guard ON staff_outlet_memberships;
DROP FUNCTION IF EXISTS enforce_tenant_owner_membership();

DROP TABLE IF EXISTS tenant_owners;

COMMIT;
