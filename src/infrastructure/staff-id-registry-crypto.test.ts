import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeStaffIdRegistryCrypto } from './staff-id-registry-crypto.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const key = 'test-staff-id-hmac-secret-material-at-least-32-bytes';

test('HMAC fingerprint is deterministic, tenant-scoped and does not expose the original identifier', () => {
  const crypto = new NativeStaffIdRegistryCrypto(key);
  const first = crypto.fingerprint({ tenantId, identifier: 'Rohan-27' });
  const second = crypto.fingerprint({ tenantId, identifier: 'rohan-27' });
  const otherTenant = crypto.fingerprint({
    tenantId: '22222222-2222-4222-8222-222222222222', identifier: 'Rohan-27',
  });
  assert.equal(first, second);
  assert.notEqual(first, otherTenant);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first.includes('ROHAN'), false);
});

test('generates a two-digit Staff ID suffix and an independent high-entropy secret', () => {
  const crypto = new NativeStaffIdRegistryCrypto(key);
  const staffId = crypto.createStaffIdentifier({ firstName: 'ROHAN', suffix: 9 });
  const secret = crypto.createActivationSecret();
  assert.equal(staffId, 'ROHAN-09');
  assert.match(secret, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(staffId, secret);
});

test('generates a non-guessable Owner Activation identifier', () => {
  const crypto = new NativeStaffIdRegistryCrypto(key);
  assert.match(crypto.createOwnerActivationIdentifier(), /^VYO-OWN-[A-F0-9]{24}$/);
});

test('Argon2id activation hash verifies only the original secret', async () => {
  const crypto = new NativeStaffIdRegistryCrypto(key);
  const secret = crypto.createActivationSecret();
  const hash = await crypto.hashActivationSecret(secret);
  assert.match(hash, /^\$argon2id\$/);
  assert.equal(await crypto.verifyActivationSecret(secret, hash), true);
  assert.equal(await crypto.verifyActivationSecret('Z'.repeat(32), hash), false);
});

test('rejects weak HMAC keys and malformed activation secrets', async () => {
  assert.throws(() => new NativeStaffIdRegistryCrypto('short'));
  const crypto = new NativeStaffIdRegistryCrypto(key);
  await assert.rejects(() => crypto.hashActivationSecret('CD09'));
  assert.equal(await crypto.verifyActivationSecret('CD09', '$argon2id$invalid'), false);
});
