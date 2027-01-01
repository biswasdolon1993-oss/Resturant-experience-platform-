-- Migration: 0021_guard_tenant_owner_initial_claim
-- New tenant Owner rows must be backed by a redeemed Vyora Owner Activation.
-- Legacy rows created by migration 0020 remain valid and are not rewritten.

BEGIN;

CREATE OR REPLACE FUNCTION enforce_tenant_owner_activation_claim()
RETURNS TRIGGER AS $function$
BEGIN
  IF NEW.activation_registry_id IS NULL OR NEW.activation_outlet_id IS NULL THEN
    RAISE EXCEPTION 'A new tenant Owner claim requires a redeemed Owner Activation record.';
  END IF;

  PERFORM 1
  FROM staff_id_registry registry
  INNER JOIN outlets outlet
    ON outlet.tenant_id = registry.tenant_id
   AND outlet.outlet_id = registry.outlet_id
   AND outlet.status = 'ACTIVE'
  WHERE registry.registry_id = NEW.activation_registry_id
    AND registry.tenant_id = NEW.tenant_id
    AND registry.outlet_id = NEW.activation_outlet_id
    AND registry.invitation_kind = 'OWNER_ACTIVATION'
    AND registry.status = 'REDEEMED'
    AND registry.redeemed_account_id = NEW.account_id
  FOR KEY SHARE OF registry;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tenant Owner claim does not match a redeemed Owner Activation record.';
  END IF;

  RETURN NEW;
END;
$function$ LANGUAGE plpgsql;

CREATE TRIGGER tenant_owners_require_redeemed_activation
  BEFORE INSERT ON tenant_owners
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_owner_activation_claim();

COMMENT ON FUNCTION enforce_tenant_owner_activation_claim() IS
  'Requires every newly inserted tenant Owner to match a redeemed Owner Activation registry record. Legacy backfilled rows predate this trigger.';

COMMIT;
