-- Migration: 0016_ai_invocation_audit
-- Tenant/outlet-scoped append-only record of AI proposal outcomes.

BEGIN;

CREATE TABLE ai_invocation_audit (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  invocation_id TEXT NOT NULL,
  requested_by_actor_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  context_version BIGINT NOT NULL,
  outcome TEXT NOT NULL,
  proposal_kind TEXT,
  recorded_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT ai_invocation_audit_pkey PRIMARY KEY (tenant_id, outlet_id, invocation_id),
  CONSTRAINT ai_invocation_audit_invocation_id_check CHECK (length(invocation_id) BETWEEN 1 AND 128),
  CONSTRAINT ai_invocation_audit_actor_check CHECK (length(requested_by_actor_id) BETWEEN 1 AND 128),
  CONSTRAINT ai_invocation_audit_agent_check CHECK (agent_id IN ('CENTRAL_MANAGER','ORDER','WAITER_ASSISTANT','TABLE_ASSISTANCE')),
  CONSTRAINT ai_invocation_audit_context_version_check CHECK (context_version > 0),
  CONSTRAINT ai_invocation_audit_outcome_check CHECK (outcome IN ('SUGGESTED','NO_SUGGESTION','UNAVAILABLE','REJECTED_INVALID','TIMED_OUT')),
  CONSTRAINT ai_invocation_audit_proposal_check CHECK (
    (outcome='SUGGESTED' AND proposal_kind IS NOT NULL) OR
    (outcome<>'SUGGESTED' AND proposal_kind IS NULL)
  )
);

CREATE INDEX ai_invocation_audit_recent_idx
  ON ai_invocation_audit (tenant_id, outlet_id, recorded_at DESC);

CREATE FUNCTION reject_ai_invocation_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'AI invocation audit is append-only' USING ERRCODE = '55000';
END;
$function$;

CREATE TRIGGER ai_invocation_audit_no_mutation
  BEFORE UPDATE OR DELETE ON ai_invocation_audit
  FOR EACH ROW EXECUTE FUNCTION reject_ai_invocation_audit_mutation();
CREATE TRIGGER ai_invocation_audit_no_truncate
  BEFORE TRUNCATE ON ai_invocation_audit
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ai_invocation_audit_mutation();

COMMENT ON TABLE ai_invocation_audit IS
  'Append-only, tenant/outlet-scoped record of AI proposal outcomes; stores no customer message or prompt content.';

COMMIT;
