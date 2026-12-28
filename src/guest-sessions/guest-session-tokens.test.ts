import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuestSessionToken, verifyGuestSessionToken } from './guest-session-tokens.ts';

const secret = 'test-only-signing-secret-with-at-least-32-bytes';
const now = Date.parse('2026-12-28T12:00:00.000Z');
const binding = Object.freeze({
  tenantId: 'tenant-1',
  outletId: 'outlet-1',
  serviceUnitId: 'table-1',
  serviceUnitSessionId: 'guest-session-1',
});

function issue(overrides: Record<string, unknown> = {}, ttlMs?: number): string {
  return createGuestSessionToken(
    { ...binding, ...overrides, ...(ttlMs === undefined ? {} : { ttlMs }) },
    secret,
    now,
  );
}

function resignPayload(token: string, payload: unknown): string {
  const { createHmac } = requireCrypto();
  const [header] = token.split('.');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = header + '.' + encodedPayload;
  const sig = createHmac('sha256', secret).update(input).digest('base64url');
  return input + '.' + sig;
}

function requireCrypto(): typeof import('node:crypto') {
  // Static module import keeps tests compatible with Node's strip-types runner.
  return cryptoModule;
}
import * as cryptoModule from 'node:crypto';

test('issues and verifies a token bound to tenant, outlet, table and guest session', () => {
  const token = issue();
  const claims = verifyGuestSessionToken(token, secret, binding, now);
  assert.ok(claims);
  assert.equal(claims.tenantId, binding.tenantId);
  assert.equal(claims.outletId, binding.outletId);
  assert.equal(claims.serviceUnitId, binding.serviceUnitId);
  assert.equal(claims.serviceUnitSessionId, binding.serviceUnitSessionId);
  assert.equal(claims.issuedAt, now);
  assert.equal(claims.expiresAt, now + 5 * 60 * 1000);
  assert.equal(typeof claims.tokenId, 'string');
  assert.equal(Object.isFrozen(claims), true);
});

test('issues distinct token IDs for separate tokens', () => {
  const first = verifyGuestSessionToken(issue(), secret, undefined, now);
  const second = verifyGuestSessionToken(issue(), secret, undefined, now);
  assert.ok(first && second);
  assert.notEqual(first.tokenId, second.tokenId);
});

test('supports a caller-selected lifetime within the maximum', () => {
  const token = issue({}, 15 * 60 * 1000);
  const claims = verifyGuestSessionToken(token, secret, undefined, now);
  assert.equal(claims?.expiresAt, now + 15 * 60 * 1000);
});

test('rejects an incorrect signing secret', () => {
  assert.equal(verifyGuestSessionToken(issue(), 'another-secret-that-is-also-at-least-32-bytes', undefined, now), null);
});

test('rejects a modified payload', () => {
  const token = issue();
  const [header, payload, signature] = token.split('.');
  const modified = Buffer.from(payload!, 'base64url').toString('utf8').replace('tenant-1', 'tenant-2');
  const modifiedToken = header + '.' + Buffer.from(modified).toString('base64url') + '.' + signature;
  assert.equal(verifyGuestSessionToken(modifiedToken, secret, undefined, now), null);
});

test('rejects a modified signature', () => {
  const token = issue();
  const parts = token.split('.');
  const last = parts[2]!;
  const replacement = (last[0] === 'A' ? 'B' : 'A') + last.slice(1);
  assert.equal(verifyGuestSessionToken(parts[0] + '.' + parts[1] + '.' + replacement, secret, undefined, now), null);
});

test('rejects an expired token at the exact expiry boundary', () => {
  const token = issue();
  assert.equal(verifyGuestSessionToken(token, secret, undefined, now + 5 * 60 * 1000), null);
});

test('accepts a token immediately before expiry', () => {
  const token = issue();
  assert.ok(verifyGuestSessionToken(token, secret, undefined, now + 5 * 60 * 1000 - 1));
});

test('rejects tokens issued too far in the future', () => {
  const token = createGuestSessionToken(binding, secret, now + 30_001);
  assert.equal(verifyGuestSessionToken(token, secret, undefined, now), null);
});

test('allows small clock skew for a future issue time', () => {
  const token = createGuestSessionToken(binding, secret, now + 30_000);
  assert.ok(verifyGuestSessionToken(token, secret, undefined, now));
});

test('rejects a mismatch in each trusted session binding', () => {
  const token = issue();
  for (const [key, value] of Object.entries(binding)) {
    assert.equal(
      verifyGuestSessionToken(token, secret, { ...binding, [key]: value + '-other' }, now),
      null,
      key,
    );
  }
});

test('can verify cryptographic validity without an expected binding', () => {
  assert.ok(verifyGuestSessionToken(issue(), secret, undefined, now));
});

test('rejects malformed token shapes and non-canonical segments', () => {
  const token = issue();
  assert.equal(verifyGuestSessionToken('', secret, undefined, now), null);
  assert.equal(verifyGuestSessionToken(token + '.extra', secret, undefined, now), null);
  assert.equal(verifyGuestSessionToken('a..c', secret, undefined, now), null);
  assert.equal(verifyGuestSessionToken('***.' + token.split('.')[1] + '.' + token.split('.')[2], secret, undefined, now), null);
});

test('rejects a token with an unexpected header', () => {
  const token = issue();
  const [header, payload] = token.split('.');
  const badHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'GST', v: 1 })).toString('base64url');
  const signed = badHeader + '.' + payload;
  const sig = cryptoModule.createHmac('sha256', secret).update(signed).digest('base64url');
  assert.equal(verifyGuestSessionToken(signed + '.' + sig, secret, undefined, now), null);
});

test('rejects payloads with extra or missing claims even when correctly signed', () => {
  const token = issue();
  const [, payload] = token.split('.');
  const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
  assert.equal(verifyGuestSessionToken(resignPayload(token, { ...claims, admin: true }), secret, undefined, now), null);
  const { tokenId: _tokenId, ...missing } = claims;
  assert.equal(verifyGuestSessionToken(resignPayload(token, missing), secret, undefined, now), null);
});

test('rejects invalid secret lengths during issuance and verification', () => {
  assert.throws(() => createGuestSessionToken(binding, 'short', now), /at least 32 bytes/);
  assert.throws(() => verifyGuestSessionToken(issue(), 'short', undefined, now), /at least 32 bytes/);
});

test('rejects invalid token lifetime values', () => {
  for (const ttl of [0, -1, 15 * 60 * 1000 + 1, 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => createGuestSessionToken({ ...binding, ttlMs: ttl }, secret, now));
  }
});

test('rejects invalid binding values during issuance', () => {
  assert.throws(() => createGuestSessionToken({ ...binding, tenantId: '' }, secret, now));
  assert.throws(() => createGuestSessionToken({ ...binding, serviceUnitId: '  table-1 ' }, secret, now));
  assert.throws(() => createGuestSessionToken({ ...binding, serviceUnitSessionId: 'x'.repeat(201) }, secret, now));
});

test('rejects invalid issue timestamps', () => {
  assert.throws(() => createGuestSessionToken(binding, secret, -1));
  assert.throws(() => createGuestSessionToken(binding, secret, Number.NaN));
});

test('does not claim to verify persisted QR revocation or session closure', () => {
  const token = issue();
  // Persistence status must be checked by the caller; this utility verifies only
  // token authenticity, expiry and the supplied trusted binding.
  assert.ok(verifyGuestSessionToken(token, secret, binding, now));
});
