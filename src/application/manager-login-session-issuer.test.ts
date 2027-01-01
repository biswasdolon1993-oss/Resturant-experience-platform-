import assert from 'node:assert/strict';
import test from 'node:test';
import { createManagerLoginSessionIssuer } from './manager-login-session-issuer.ts';

test('delegates Manager session creation to the canonical staff session service', async () => {
  const calls: unknown[][] = [];
  const issuer = createManagerLoginSessionIssuer({
    create: async (...args: [string, number]) => {
      calls.push(args);
      return {
        sessionId: 'session-1',
        token: 'a'.repeat(43),
        idleExpiresAt: 1_800_000_060_000,
        absoluteExpiresAt: 1_800_003_600_000,
      };
    },
  });

  const result = await issuer.create({
    accountId: 'account-1',
    tenantId: 'tenant-1',
    outletId: 'outlet-1',
    credentialVersion: 7,
    authenticationMethods: ['VYORA_PIN', 'FINGERPRINT', 'FACE'],
    deviceId: 'device-1',
  });

  assert.deepEqual(calls, [['account-1', 7]]);
  assert.equal(result.sessionId, 'session-1');
  assert.equal(result.token, 'a'.repeat(43));
  assert.equal(result.idleExpiresAt, 1_800_000_060_000);
  assert.equal(result.absoluteExpiresAt, 1_800_003_600_000);
});
