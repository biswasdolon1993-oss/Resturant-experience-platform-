import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOAuthTransaction,
  openOAuthTransaction,
  sealOAuthTransaction,
} from './oauth-transaction.ts';

const secret = 'oauth-state-test-secret-with-more-than-32-bytes';
const now = 1_800_000_000_000;

test('OAuth transaction binds state, nonce and PKCE verifier with a signed short-lived cookie', () => {
  const transaction = createOAuthTransaction(now);
  const sealed = sealOAuthTransaction(transaction, secret);
  assert.deepEqual(openOAuthTransaction(sealed, transaction.state, secret, now), {
    nonce: transaction.nonce,
    codeVerifier: transaction.codeVerifier,
  });
});

test('OAuth transaction rejects a mismatched state', () => {
  const transaction = createOAuthTransaction(now);
  const sealed = sealOAuthTransaction(transaction, secret);
  const otherState = createOAuthTransaction(now).state;
  assert.equal(openOAuthTransaction(sealed, otherState, secret, now), null);
});

test('OAuth transaction rejects non-canonical signature encoding and a wrong signing secret', () => {
  const transaction = createOAuthTransaction(now);
  const sealed = sealOAuthTransaction(transaction, secret);
  const [payload, signature] = sealed.split('.');
  assert.ok(payload);
  assert.ok(signature);

  // The final Base64URL character contains two unused bits. Changing only
  // those bits preserves the decoded HMAC bytes but must still be rejected.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastIndex = alphabet.indexOf(signature.at(-1)!);
  const alternateIndex = (lastIndex & 0b111100) | ((lastIndex + 1) & 0b11);
  const nonCanonicalSignature = signature.slice(0, -1) + alphabet[alternateIndex];
  assert.notEqual(nonCanonicalSignature, signature);
  assert.deepEqual(
    Buffer.from(nonCanonicalSignature, 'base64url'),
    Buffer.from(signature, 'base64url'),
  );

  assert.equal(openOAuthTransaction(payload + '.' + nonCanonicalSignature, transaction.state, secret, now), null);
  assert.equal(openOAuthTransaction(sealed, transaction.state, secret + '-wrong', now), null);
});

test('OAuth transaction rejects expired, malformed and overlong-lived state', () => {
  const transaction = createOAuthTransaction(now);
  const sealed = sealOAuthTransaction(transaction, secret);
  assert.equal(openOAuthTransaction(sealed, transaction.state, secret, transaction.expiresAt), null);
  assert.equal(openOAuthTransaction(sealed, 'bad', secret, now), null);
  assert.equal(openOAuthTransaction(sealed, transaction.state, 'short', now), null);
  assert.equal(openOAuthTransaction(sealed, transaction.state, secret, now - 31_000), null);
});

test('OAuth transaction rejects a tampered PKCE challenge', () => {
  const transaction = createOAuthTransaction(now);
  const tampered = sealOAuthTransaction({ ...transaction, codeChallenge: createOAuthTransaction(now).codeChallenge }, secret);
  assert.equal(openOAuthTransaction(tampered, transaction.state, secret, now), null);
});

test('OAuth transaction cryptographically binds provider and authenticated account-link intent', () => {
  const accountId = '550e8400-e29b-41d4-a716-446655440000';
  const transaction = createOAuthTransaction(now, accountId, 'APPLE');
  const sealed = sealOAuthTransaction(transaction, secret);
  assert.deepEqual(openOAuthTransaction(sealed, transaction.state, secret, now), {
    nonce: transaction.nonce,
    codeVerifier: transaction.codeVerifier,
    linkAccountId: accountId,
    provider: 'APPLE',
  });
  assert.equal(openOAuthTransaction(sealed, transaction.state, secret, now)?.provider, 'APPLE');
});
