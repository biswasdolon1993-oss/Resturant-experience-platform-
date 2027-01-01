import assert from 'node:assert/strict';
import test from 'node:test';

import { ApplicationError } from './errors.ts';
import {
  classifyIncident,
  type ClassificationContext,
  type ErrorClassification,
} from './error-classifier.ts';

const baseContext: ClassificationContext = {
  module: 'orders',
  operation: 'create',
};

test('classifies expected validation rejection as Tier 0 without retry', () => {
  const result = classifyIncident(
    new ApplicationError('VALIDATION_FAILED', 'Invalid order.'),
    baseContext,
  );

  assert.equal(result.tier, 'TIER_0_EXPECTED_REJECTION');
  assert.equal(result.action, 'RETURN_SAFE_ERROR_NO_RETRY');
  assert.equal(result.errorCode, 'VALIDATION_FAILED');
  assert.equal(result.shouldRetry, false);
  assert.equal(result.requiresHumanApproval, false);
  assert.equal(result.triggerQuarantine, false);
});

test('classifies idempotency mismatch as Tier 0 without retry', () => {
  const result = classifyIncident(
    new ApplicationError('IDEMPOTENCY_MISMATCH', 'Request key was reused.'),
    baseContext,
  );

  assert.equal(result.tier, 'TIER_0_EXPECTED_REJECTION');
  assert.equal(result.action, 'RETURN_SAFE_ERROR_NO_RETRY');
  assert.equal(result.errorCode, 'IDEMPOTENCY_MISMATCH');
  assert.equal(result.shouldRetry, false);
});

test('classifies a transient PostgreSQL error as Tier 1 only for idempotent work', () => {
  const result = classifyIncident(
    { code: '40001' },
    { ...baseContext, isIdempotent: true },
  );

  assert.equal(result.tier, 'TIER_1_TRANSIENT');
  assert.equal(result.action, 'RETRY_WITH_BACKOFF');
  assert.equal(result.shouldRetry, true);
  assert.equal(result.requiresHumanApproval, false);
});

test('escalates transient PostgreSQL errors for non-idempotent work to Tier 3', () => {
  const result = classifyIncident(
    { code: '40P01' },
    { ...baseContext, isIdempotent: false },
  );

  assert.equal(result.tier, 'TIER_3_CRITICAL_HUMAN');
  assert.equal(result.action, 'ESCALATE_TO_HUMAN_OPERATOR');
  assert.equal(result.shouldRetry, false);
  assert.equal(result.requiresHumanApproval, true);
  assert.equal(result.triggerQuarantine, false);
});

test('does not retry a transient PostgreSQL error when idempotency is unspecified', () => {
  const result = classifyIncident({ code: '08006' }, baseContext);

  assert.equal(result.tier, 'TIER_3_CRITICAL_HUMAN');
  assert.equal(result.shouldRetry, false);
});

test('classifies AI provider failures as Tier 2 deterministic fallback', () => {
  const result = classifyIncident(
    new Error('provider unavailable'),
    { ...baseContext, isAiProviderCall: true },
  );

  assert.equal(result.tier, 'TIER_2_FALLBACK');
  assert.equal(result.action, 'SWITCH_TO_DETERMINISTIC_FALLBACK');
  assert.equal(result.shouldRetry, false);
  assert.equal(result.requiresHumanApproval, false);
  assert.equal(result.triggerQuarantine, false);
});

test('classifies security breach signals as Tier 4 and takes precedence', () => {
  const result = classifyIncident(
    new ApplicationError('FORBIDDEN', 'Access denied.'),
    {
      ...baseContext,
      isAiProviderCall: true,
      isIdempotent: true,
      pgCode: '40001',
      breachSignal: 'CROSS_TENANT_PROBE',
    },
  );

  assert.equal(result.tier, 'TIER_4_SECURITY_QUARANTINE');
  assert.equal(result.action, 'IMMEDIATE_SURGICAL_QUARANTINE');
  assert.equal(result.shouldRetry, false);
  assert.equal(result.requiresHumanApproval, true);
  assert.equal(result.triggerQuarantine, true);
  assert.equal(result.breachSignal, 'CROSS_TENANT_PROBE');
});

test('classifies unknown internal errors as Tier 3 and includes recognized integrity codes', () => {
  const result = classifyIncident(
    { code: '23514' },
    baseContext,
  );

  assert.equal(result.tier, 'TIER_3_CRITICAL_HUMAN');
  assert.equal(result.action, 'ESCALATE_TO_HUMAN_OPERATOR');
  assert.equal(result.errorCode, 'INTERNAL');
  assert.match(result.summary, /DB integrity code 23514/);
  assert.equal(result.shouldRetry, false);
});

test('accepts PostgreSQL codes from explicit context and nested internal details', () => {
  const explicit = classifyIncident(new Error('database unavailable'), {
    ...baseContext,
    pgCode: '53300',
    isIdempotent: true,
  });
  const nested = classifyIncident(
    { details: { pgCode: '57P01' } },
    { ...baseContext, isIdempotent: true },
  );

  assert.equal(explicit.tier, 'TIER_1_TRANSIENT');
  assert.equal(nested.tier, 'TIER_1_TRANSIENT');
});

test('ignores malformed explicit PostgreSQL codes rather than trusting them', () => {
  const result = classifyIncident(new Error('unknown failure'), {
    ...baseContext,
    pgCode: '40001;DROP',
    isIdempotent: true,
  });

  assert.equal(result.tier, 'TIER_3_CRITICAL_HUMAN');
  assert.equal(result.shouldRetry, false);
});

test('returns a frozen classification object', () => {
  const result = classifyIncident(
    new ApplicationError('NOT_FOUND', 'Order not found.'),
    baseContext,
  );

  assert.equal(Object.isFrozen(result), true);
  assert.throws(() => {
    (result as { shouldRetry: boolean }).shouldRetry = true;
  }, TypeError);
});

test('classification preserves its module and operation context', () => {
  const result: ErrorClassification = classifyIncident(
    new Error('unexpected'),
    { module: 'inventory', operation: 'reserve-stock' },
  );

  assert.equal(result.module, 'inventory');
  assert.equal(result.operation, 'reserve-stock');
});
