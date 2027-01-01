import { ApplicationError, type ErrorCode } from './errors.ts';

export type IncidentTier =
  | 'TIER_0_EXPECTED_REJECTION'
  | 'TIER_1_TRANSIENT'
  | 'TIER_2_FALLBACK'
  | 'TIER_3_CRITICAL_HUMAN'
  | 'TIER_4_SECURITY_QUARANTINE';

export type RecoveryAction =
  | 'RETURN_SAFE_ERROR_NO_RETRY'
  | 'RETRY_WITH_BACKOFF'
  | 'SWITCH_TO_DETERMINISTIC_FALLBACK'
  | 'ESCALATE_TO_HUMAN_OPERATOR'
  | 'IMMEDIATE_SURGICAL_QUARANTINE';

export type SecurityBreachSignal =
  | 'CROSS_TENANT_PROBE'
  | 'ROTATED_TOKEN_REPLAY'
  | 'AUDIT_HASH_TAMPER'
  | 'AI_PROMPT_INJECTION_EXFIL'
  | 'MASS_ENUMERATION_BURST';

export interface ClassificationContext {
  readonly module: string;
  readonly operation: string;
  readonly isAiProviderCall?: boolean;
  readonly isIdempotent?: boolean;
  readonly breachSignal?: SecurityBreachSignal;
  readonly pgCode?: string;
}

export interface ErrorClassification {
  readonly tier: IncidentTier;
  readonly action: RecoveryAction;
  readonly errorCode: ErrorCode;
  readonly module: string;
  readonly operation: string;
  readonly shouldRetry: boolean;
  readonly requiresHumanApproval: boolean;
  readonly triggerQuarantine: boolean;
  readonly breachSignal?: SecurityBreachSignal;
  readonly summary: string;
}

const TRANSIENT_PG_CODES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
]);

const DATA_CORRUPTION_PG_CODES = new Set([
  '23503', // foreign_key_violation (unexpected internal state)
  '23514', // check_violation
  'XX000', // internal_error / data corruption
]);

const EXPECTED_REJECTION_CODES = new Set<ErrorCode>([
  'VALIDATION_FAILED',
  'NOT_FOUND',
  'FORBIDDEN',
  'CONFLICT_STATE',
  'IDEMPOTENCY_MISMATCH',
  'RATE_LIMITED',
]);

function isPostgresCode(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value);
}

function resolvePgCode(error: unknown, explicitPgCode?: string): string | undefined {
  if (isPostgresCode(explicitPgCode)) {
    return explicitPgCode;
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (isPostgresCode(record.code)) {
      return record.code;
    }
    const details = record.internalDetails ?? record.details;
    if (typeof details === 'object' && details !== null && 'pgCode' in details) {
      const nested = (details as { pgCode?: unknown }).pgCode;
      if (isPostgresCode(nested)) {
        return nested;
      }
    }
  }
  return undefined;
}

function resolveErrorCode(error: unknown): ErrorCode {
  if (error instanceof ApplicationError) {
    return error.code;
  }
  return 'INTERNAL';
}

export function classifyIncident(
  error: unknown,
  ctx: ClassificationContext,
): ErrorClassification {
  const errorCode = resolveErrorCode(error);
  const pgCode = resolvePgCode(error, ctx.pgCode);

  // Security signals always take precedence over ordinary recovery paths.
  if (ctx.breachSignal !== undefined) {
    return Object.freeze({
      tier: 'TIER_4_SECURITY_QUARANTINE',
      action: 'IMMEDIATE_SURGICAL_QUARANTINE',
      errorCode,
      module: ctx.module,
      operation: ctx.operation,
      shouldRetry: false,
      requiresHumanApproval: true,
      triggerQuarantine: true,
      breachSignal: ctx.breachSignal,
      summary: `Security breach signal (${ctx.breachSignal}) detected in ${ctx.module}.${ctx.operation}`,
    });
  }

  // AI provider failures use a deterministic path; they must not block core workflows.
  if (ctx.isAiProviderCall === true) {
    return Object.freeze({
      tier: 'TIER_2_FALLBACK',
      action: 'SWITCH_TO_DETERMINISTIC_FALLBACK',
      errorCode,
      module: ctx.module,
      operation: ctx.operation,
      shouldRetry: false,
      requiresHumanApproval: false,
      triggerQuarantine: false,
      summary: `AI provider degraded in ${ctx.module}.${ctx.operation}; switching to deterministic fallback`,
    });
  }

  // A transient database failure is retryable only when the caller confirms idempotency.
  if (
    pgCode !== undefined &&
    TRANSIENT_PG_CODES.has(pgCode) &&
    ctx.isIdempotent === true
  ) {
    return Object.freeze({
      tier: 'TIER_1_TRANSIENT',
      action: 'RETRY_WITH_BACKOFF',
      errorCode,
      module: ctx.module,
      operation: ctx.operation,
      shouldRetry: true,
      requiresHumanApproval: false,
      triggerQuarantine: false,
      summary: `Transient database condition (${pgCode}) in ${ctx.module}.${ctx.operation}; safe to retry`,
    });
  }

  if (EXPECTED_REJECTION_CODES.has(errorCode)) {
    return Object.freeze({
      tier: 'TIER_0_EXPECTED_REJECTION',
      action: 'RETURN_SAFE_ERROR_NO_RETRY',
      errorCode,
      module: ctx.module,
      operation: ctx.operation,
      shouldRetry: false,
      requiresHumanApproval: false,
      triggerQuarantine: false,
      summary: `Expected boundary rejection (${errorCode}) in ${ctx.module}.${ctx.operation}`,
    });
  }

  const corruptionNote =
    pgCode !== undefined && DATA_CORRUPTION_PG_CODES.has(pgCode)
      ? ` (DB integrity code ${pgCode})`
      : '';

  return Object.freeze({
    tier: 'TIER_3_CRITICAL_HUMAN',
    action: 'ESCALATE_TO_HUMAN_OPERATOR',
    errorCode,
    module: ctx.module,
    operation: ctx.operation,
    shouldRetry: false,
    requiresHumanApproval: true,
    triggerQuarantine: false,
    summary: `Critical internal failure${corruptionNote} in ${ctx.module}.${ctx.operation}; human operator review required`,
  });
}
