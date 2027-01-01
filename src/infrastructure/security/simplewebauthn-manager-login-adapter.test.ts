import assert from 'node:assert/strict';
import test from 'node:test';
import { SimpleWebAuthnManagerLoginAdapter } from './simplewebauthn-manager-login-adapter.ts';

const adapter = () => new SimpleWebAuthnManagerLoginAdapter({
  rpId: 'localhost',
  expectedOrigin: 'http://localhost:3000',
});

test('rejects an invalid relying-party origin', () => {
  assert.throws(() => new SimpleWebAuthnManagerLoginAdapter({
    rpId: 'example.com',
    expectedOrigin: 'http://localhost:3000',
  }), /relying-party configuration/);
});

test('rejects malformed challenges and missing registered credentials', async () => {
  const webauthn = adapter();
  await assert.rejects(() => webauthn.issueAuthenticationOptions({
    challenge: 'short',
    credentials: [{ credentialId: 'credential-1', publicKey: new Uint8Array(32), signCount: 0, transports: [] }],
  }), /options are invalid/);
  await assert.rejects(() => webauthn.issueAuthenticationOptions({
    challenge: 'A'.repeat(43),
    credentials: [],
  }), /options are invalid/);
});

test('generates options restricted to the registered Manager credential and requires user verification', async () => {
  const options = await adapter().issueAuthenticationOptions({
    challenge: 'A'.repeat(43),
    credentials: [{
      credentialId: 'manager-credential-1',
      publicKey: new Uint8Array(32),
      signCount: 0,
      transports: ['internal'],
    }],
  }) as {
    challenge: string;
    rpId: string;
    userVerification: string;
    allowCredentials: Array<{ id: string }>;
  };
  assert.equal(options.challenge, 'A'.repeat(43));
  assert.equal(options.rpId, 'localhost');
  assert.equal(options.userVerification, 'required');
  assert.deepEqual(options.allowCredentials.map((item) => item.id), ['manager-credential-1']);
});
