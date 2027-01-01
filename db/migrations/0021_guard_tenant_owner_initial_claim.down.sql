-- Rollback: 0021_guard_tenant_owner_initial_claim
-- Removes the insert guard without changing existing ownership records.

BEGIN;

DROP TRIGGER IF EXISTS tenant_owners_require_redeemed_activation ON tenant_owners;
DROP FUNCTION IF EXISTS enforce_tenant_owner_activation_claim();

COMMIT;
