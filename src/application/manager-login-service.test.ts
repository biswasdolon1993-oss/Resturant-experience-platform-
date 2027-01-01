import assert from 'node:assert/strict';
import test from 'node:test';
import { createManagerLoginService } from './manager-login-service.ts';

function fixture(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const identity = {
    accountId: 'account-1', tenantId: 'tenant-1', outletId: 'outlet-1',
    managerId: 'VYR-MGR-A1B2C3D4', fullName: 'Test Manager', pinHash: 'argon2id-hash',
    credentialVersion: 1, accountStatus: 'ACTIVE' as const,
    membershipStatus: 'ACTIVE' as const, role: 'manager',
  };
  const repository = {
      findByManagerId: async () => identity,
      listWebAuthnCredentials: async () => [{ credentialId: 'credential-1', publicKey: new Uint8Array(64), signCount: 0, transports: ['internal'] }],
      updateWebAuthnSignCount: async () => true,
      createChallenge: async (input: {managerId:string;deviceId:string;nonceHash:string;expiresAt:Date;at:Date}) => ({
        challengeId: 'challenge-1', managerId: input.managerId, deviceId: input.deviceId,
        expiresAt: input.expiresAt,
      }),
      consumeChallenge: async () => { calls.push('consume'); return true; },
    };
  const { repository: repositoryOverrides, ...dependencyOverrides } = overrides;
  const service = createManagerLoginService({
    repository: { ...repository, ...(repositoryOverrides as Record<string, unknown> | undefined) },
    webauthn: {
      issueAuthenticationOptions: async () => ({ challenge: 'A'.repeat(43), userVerification: 'required' }),
      verifyAuthentication: async () => ({ credentialId: 'credential-1', newSignCount: 0, userVerified: true as const, deviceType: 'multiDevice' as const, backedUp: true }),
    },
    pinVerifier: { verify: async () => { calls.push('pin'); return true; } },
    biometricVerifier: { verify: async (input: {modality:'FINGERPRINT'|'FACE'}) => {
      calls.push(input.modality); return input.modality === 'FINGERPRINT';
    } },
    sessions: { create: async () => {
      calls.push('session');
      return { sessionId: 'session-1', token: 'a'.repeat(43), idleExpiresAt: 1000, absoluteExpiresAt: 2000 };
    } },
    now: () => new Date('2027-01-01T00:00:00.000Z'),
    ...dependencyOverrides,
  } as never);
  return { service, calls };
}

test('issues a short-lived challenge requiring PIN, fingerprint and face', async () => {
  const { service } = fixture();
  const result = await service.issueChallenge({ managerId: 'vyr-mgr-a1b2c3d4', deviceId: 'device-1' });
  assert.deepEqual(result.requiredFactors, ['VYORA_PIN', 'FINGERPRINT', 'FACE', 'WEBAUTHN_PASSKEY']);
  assert.deepEqual(result.publicKey, { challenge: 'A'.repeat(43), userVerification: 'required' });
  assert.equal(result.challengeId, 'challenge-1');
});

test('requires independent fingerprint and face assertions before creating a session', async () => {
  const { service, calls } = fixture();
  await assert.rejects(() => service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: { signed: 'face' }, webauthnAssertion: { id: 'credential-1' },
  }), /could not be completed/);
  assert.ok(calls.includes('FINGERPRINT'));
  assert.ok(calls.includes('FACE'));
  assert.ok(!calls.includes('session'));
});

test('rejects a missing biometric factor without creating a session', async () => {
  const { service, calls } = fixture();
  await assert.rejects(() => service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: null, webauthnAssertion: { id: 'credential-1' },
  }));
  assert.ok(!calls.includes('session'));
});

test('does not create a session for an invalid PIN', async () => {
  const { service, calls } = fixture({
    pinVerifier: { verify: async () => false },
  });
  await assert.rejects(() => service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: { signed: 'face' }, webauthnAssertion: { id: 'credential-1' },
  }));
  assert.ok(!calls.includes('session'));
});

test('refuses suspended or non-manager memberships', async () => {
  const { service, calls } = fixture({
    repository: {
      findByManagerId: async () => ({ accountId:'a',tenantId:'t',outletId:'o',managerId:'VYR-MGR-A1B2C3D4',
        fullName:'Test',pinHash:'hash',credentialVersion:1,accountStatus:'SUSPENDED',
        membershipStatus:'ACTIVE',role:'manager' }),
    },
  });
  await assert.rejects(() => service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: { signed: 'face' },
  }));
  assert.ok(!calls.includes('session'));
});

test('creates a session only when PIN, fingerprint and face all verify', async () => {
  const { service, calls } = fixture({
    biometricVerifier: { verify: async (input: {modality:'FINGERPRINT'|'FACE'}) => {
      calls.push(input.modality); return true;
    } },
  });
  const result = await service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: { signed: 'face' }, webauthnAssertion: { id: 'credential-1' },
  });
  assert.equal(result.sessionId, 'session-1');
  assert.deepEqual(calls.filter((x) => x === 'FINGERPRINT' || x === 'FACE').sort(), ['FACE','FINGERPRINT']);
  assert.ok(calls.includes('consume'));
  assert.ok(calls.includes('session'));
});

test('rejects a missing WebAuthn passkey assertion without creating a session', async () => {
  const { service, calls } = fixture();
  await assert.rejects(() => service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: { signed: 'face' },
    webauthnAssertion: null,
  }));
  assert.ok(!calls.includes('session'));
});

test('does not create a session when the passkey counter compare-and-swap fails', async () => {
  const { service, calls } = fixture({
    biometricVerifier: { verify: async () => true },
    repository: { updateWebAuthnSignCount: async () => false },
  });
  await assert.rejects(() => service.authenticate({
    managerId: 'VYR-MGR-A1B2C3D4', deviceId: 'device-1', challengeId: 'challenge-1',
    challenge: 'A'.repeat(43), pin: '1234',
    fingerprintAssertion: { signed: 'fingerprint' }, faceAssertion: { signed: 'face' },
    webauthnAssertion: { id: 'credential-1' },
  }));
  assert.ok(!calls.includes('session'));
});
