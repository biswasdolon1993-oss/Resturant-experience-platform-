import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from './errors.ts';
import {
  createStaffCredentialAuthenticator,
  normalizeStaffEmail,
  normalizeStaffLoginIdentifier,
  normalizeStaffPhone,
  type StaffCredentialAuthenticatorDependencies,
  type StaffCredentialRecord,
} from './staff-credentials.ts';

const activeRecord: StaffCredentialRecord = Object.freeze({
  accountId: 'staff-account-1',
  status: 'ACTIVE',
  passwordHash: 'argon2id$valid-hash',
  credentialVersion: 4,
});

function setup(overrides: {
  record?: StaffCredentialRecord | null;
  emailRecord?: StaffCredentialRecord | null;
  phoneRecord?: StaffCredentialRecord | null;
  verify?: (password: string, hash: string) => Promise<boolean>;
  findByEmail?: StaffCredentialAuthenticatorDependencies['repository']['findByEmail'];
  findByPhone?: StaffCredentialAuthenticatorDependencies['repository']['findByPhone'];
} = {}) {
  const lookups: Array<{ type: string; value: string }> = [];
  const verifications: Array<{ password: string; hash: string }> = [];
  const dependencies: StaffCredentialAuthenticatorDependencies = {
    repository: {
      findByEmail: overrides.findByEmail ?? (async (value) => {
        lookups.push({ type: 'EMAIL', value });
        return overrides.emailRecord === undefined
          ? (overrides.record === undefined ? activeRecord : overrides.record)
          : overrides.emailRecord;
      }),
      findByPhone: overrides.findByPhone ?? (async (value) => {
        lookups.push({ type: 'PHONE', value });
        return overrides.phoneRecord === undefined
          ? (overrides.record === undefined ? activeRecord : overrides.record)
          : overrides.phoneRecord;
      }),
    },
    passwords: {
      verify: overrides.verify ?? (async (password, hash) => {
        verifications.push({ password, hash });
        return password === 'correct-password' && hash === activeRecord.passwordHash;
      }),
    },
    dummyPasswordHash: 'argon2id$dummy-hash',
  };
  return {
    authenticator: createStaffCredentialAuthenticator(dependencies),
    lookups,
    verifications,
  };
}

test('normalizes email using the case-insensitive login policy', () => {
  assert.equal(normalizeStaffEmail('  Staff.Member@Example.COM  '), 'staff.member@example.com');
  assert.equal(normalizeStaffEmail('a@b.co'), 'a@b.co');
});

test('rejects malformed email identifiers', () => {
  for (const value of ['', 'plain-text', '@example.com', 'name@', 'a..b@example.com', 'a@example', 'a b@example.com', 'a@-example.com']) {
    assert.equal(normalizeStaffEmail(value), null, value);
  }
});

test('normalizes explicitly international phone numbers to E.164', () => {
  assert.equal(normalizeStaffPhone('+91 (98765) 43210'), '+919876543210');
  assert.equal(normalizeStaffPhone('+1-202-555-0100'), '+12025550100');
});

test('rejects phone numbers without an explicit country code or valid E.164 length', () => {
  for (const value of ['9876543210', '001234567890', '+0123456789', '+1234567', '+1234567890123456', '+91-ABC-123456']) {
    assert.equal(normalizeStaffPhone(value), null, value);
  }
});

test('classifies normalized email and phone login identifiers', () => {
  assert.deepEqual(normalizeStaffLoginIdentifier(' Staff@Example.com '), { type: 'EMAIL', value: 'staff@example.com' });
  assert.deepEqual(normalizeStaffLoginIdentifier('+91 98765 43210'), { type: 'PHONE', value: '+919876543210' });
  assert.equal(normalizeStaffLoginIdentifier('not-an-identifier'), null);
});

test('authenticates an active account by email and returns only stable identity/version', async () => {
  const { authenticator, lookups } = setup();
  const result = await authenticator.authenticate({ identifier: ' STAFF@EXAMPLE.COM ', password: 'correct-password' });
  assert.deepEqual(result, { accountId: 'staff-account-1', credentialVersion: 4 });
  assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(lookups, [{ type: 'EMAIL', value: 'staff@example.com' }]);
});

test('authenticates an active account by phone using normalized E.164 lookup', async () => {
  const { authenticator, lookups } = setup();
  const result = await authenticator.authenticate({ identifier: '+91 (98765) 43210', password: 'correct-password' });
  assert.equal(result?.accountId, 'staff-account-1');
  assert.deepEqual(lookups, [{ type: 'PHONE', value: '+919876543210' }]);
});

test('performs dummy password verification for an unknown identifier', async () => {
  const { authenticator, verifications } = setup({ record: null, verify: async (password, hash) => {
    verifications.push({ password, hash });
    return false;
  } });
  assert.equal(await authenticator.authenticate({ identifier: 'missing@example.com', password: 'wrong-password' }), null);
  assert.deepEqual(verifications, [{ password: 'wrong-password', hash: 'argon2id$dummy-hash' }]);
});

test('rejects incorrect passwords without exposing account status', async () => {
  const { authenticator } = setup({ verify: async () => false });
  assert.equal(await authenticator.authenticate({ identifier: 'staff@example.com', password: 'wrong-password' }), null);
});

test('rejects suspended and disabled accounts even when password verification succeeds', async () => {
  for (const status of ['SUSPENDED', 'DISABLED'] as const) {
    const { authenticator } = setup({ record: { ...activeRecord, status }, verify: async () => true });
    assert.equal(await authenticator.authenticate({ identifier: 'staff@example.com', password: 'correct-password' }), null);
  }
});

test('rejects malformed records and invalid login input', async () => {
  const malformed = { ...activeRecord, credentialVersion: 0 } as StaffCredentialRecord;
  const { authenticator } = setup({ record: malformed, verify: async () => true });
  assert.equal(await authenticator.authenticate({ identifier: 'staff@example.com', password: 'correct-password' }), null);
  assert.equal(await authenticator.authenticate({ identifier: 'bad', password: 'correct-password' }), null);
  assert.equal(await authenticator.authenticate({ identifier: 'staff@example.com', password: '' }), null);
  assert.equal(await authenticator.authenticate({ identifier: 'staff@example.com', password: 'x'.repeat(1025) }), null);
});

test('does not trim or otherwise normalize passwords', async () => {
  const { authenticator, verifications } = setup({ verify: async (password, hash) => {
    verifications.push({ password, hash });
    return false;
  } });
  await authenticator.authenticate({ identifier: 'staff@example.com', password: ' password ' });
  assert.equal(verifications[0]?.password, ' password ');
});

test('converts repository and password verifier failures into a safe internal error', async () => {
  const { authenticator } = setup({ findByEmail: async () => { throw new Error('database password=secret'); } });
  await assert.rejects(
    () => authenticator.authenticate({ identifier: 'staff@example.com', password: 'correct-password' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL' &&
      error.message === 'Authentication is temporarily unavailable.' && !error.message.includes('secret'),
  );
  const verifierFailure = setup({ verify: async () => { throw new Error('hash internals'); } });
  await assert.rejects(
    () => verifierFailure.authenticator.authenticate({ identifier: 'staff@example.com', password: 'correct-password' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );
});

test('requires a configured dummy password hash', () => {
  const dependencies: StaffCredentialAuthenticatorDependencies = {
    repository: { findByEmail: async () => null, findByPhone: async () => null },
    passwords: { verify: async () => false },
    dummyPasswordHash: '',
  };
  assert.throws(() => createStaffCredentialAuthenticator(dependencies), TypeError);
});

test('does not return password hashes or mutate credential records', async () => {
  const { authenticator } = setup();
  const result = await authenticator.authenticate({ identifier: 'staff@example.com', password: 'correct-password' });
  assert.deepEqual(Object.keys(result ?? {}).sort(), ['accountId', 'credentialVersion']);
  assert.equal(activeRecord.passwordHash, 'argon2id$valid-hash');
});


test('rejects unbalanced, nested, empty, or malformed phone parentheses', () => {
  for (const value of [
    '+91)9876543210',
    '+91(9876543210',
    '+91)98765(43210',
    '+91()9876543210',
    '+91((98765))43210',
    '+91(98-765)43210',
    '+91(98765))43210',
  ]) {
    assert.equal(normalizeStaffPhone(value), null, value);
  }
});

test('rejects repeated or misplaced phone separators instead of silently repairing them', () => {
  for (const value of [
    '+91--9876543210',
    '+91..9876543210',
    '+91  9876543210',
    '+ 919876543210',
    '+919876543210-',
    '+91.-9876543210',
  ]) {
    assert.equal(normalizeStaffPhone(value), null, value);
  }
});
