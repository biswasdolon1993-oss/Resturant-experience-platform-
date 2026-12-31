BEGIN;
DROP TABLE IF EXISTS ai_invocation_audit;
DROP FUNCTION IF EXISTS reject_ai_invocation_audit_mutation();
COMMIT;
