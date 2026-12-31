import assert from 'node:assert/strict';
import test from 'node:test';
import { createOAuthTransaction } from './oauth-transaction.ts';
import { buildProviderAuthorizationUrl } from './provider-authorization-url.ts';

test('Google authorization URL requests OIDC identity and PKCE', () => {
  const transaction = createOAuthTransaction(1_800_000_000_000);
  const url = new URL(buildProviderAuthorizationUrl({
    provider: 'GOOGLE',
    clientId: 'google-client',
    redirectUri: 'https://api.example.com/api/v1/staff/oauth/google/callback',
    transaction,
  }));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'openid email');
  assert.equal(url.searchParams.get('state'), transaction.state);
  assert.equal(url.searchParams.get('nonce'), transaction.nonce);
  assert.equal(url.searchParams.get('code_challenge'), null);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
});

test('Apple authorization URL uses form_post and provider nonce without Google-only PKCE', () => {
  const transaction = createOAuthTransaction(1_800_000_000_000);
  const url = new URL(buildProviderAuthorizationUrl({
    provider: 'APPLE',
    clientId: 'apple-services-id',
    redirectUri: 'https://api.example.com/api/v1/staff/oauth/apple/callback',
    transaction,
  }));
  assert.equal(url.origin, 'https://appleid.apple.com');
  assert.equal(url.searchParams.get('response_mode'), 'form_post');
  assert.equal(url.searchParams.get('scope'), 'name email');
  assert.equal(url.searchParams.get('state'), transaction.state);
  assert.equal(url.searchParams.get('nonce'), transaction.nonce);
  assert.equal(url.searchParams.get('code_challenge'), transaction.codeChallenge);
});

test('authorization URL rejects insecure non-local callback origins', () => {
  const transaction = createOAuthTransaction(1_800_000_000_000);
  assert.throws(() => buildProviderAuthorizationUrl({
    provider: 'GOOGLE',
    clientId: 'google-client',
    redirectUri: 'http://example.com/callback',
    transaction,
  }));
});
