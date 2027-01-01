import assert from 'node:assert/strict';
import test from 'node:test';
import { argon2id } from 'hash-wasm';
import { HashWasmArgon2idPasswordVerifier } from './argon2id-password-verifier.ts';

async function encodedHash(password: string): Promise<string> {
  const result = await argon2id({
    password,
    salt: new Uint8Array(16).fill(7),
    parallelism: 1,
    iterations: 2,
    memorySize: 19_456,
    hashLength: 32,
    outputType: 'encoded',
  });
  return String(result);
}

test('verifies a valid bounded Argon2id password hash', async () => {
  const password = 'correct horse battery staple';
  const hash = await encodedHash(password);
  const verifier = new HashWasmArgon2idPasswordVerifier();
  assert.equal(await verifier.verify(password, hash), true);
  assert.equal(await verifier.verify('incorrect password', hash), false);
});

test('rejects malformed hashes and unsafe Argon2id parameters before verification', async () => {
  const verifier = new HashWasmArgon2idPasswordVerifier();
  assert.equal(await verifier.verify('password', 'not-an-argon2id-hash'), false);
  assert.equal(await verifier.verify('password', '$argon2id$v=19$m=999999999,t=3,p=1$c2FsdHNhbHQ=$ZGlnZXN0'), false);
  assert.equal(await verifier.verify('password', '$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ=$ZGlnZXN0'), false);
  const validHash = await encodedHash('non-empty password');
  assert.equal(await verifier.verify('', validHash), false);
  assert.equal(await verifier.verify('x'.repeat(1025), await encodedHash('x')), false);
});
