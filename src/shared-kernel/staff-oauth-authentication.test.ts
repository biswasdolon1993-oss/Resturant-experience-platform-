import assert from 'node:assert/strict';
import test from 'node:test';
import { createStaffOAuthAuthentication } from './staff-oauth-authentication.ts';

const session = {
  sessionId: 'session-1',
  token: 'A'.repeat(43),
  idleExpiresAt: 1_800_000_100_000,
  absoluteExpiresAt: 1_800_000_200_000,
};

test('linked Google identity creates a normal staff session for its existing account', async () => {
  let created: unknown;
  const auth = createStaffOAuthAuthentication({
    identities: {
      async findActiveAccount(provider, subject) {
        assert.equal(provider, 'GOOGLE');
        assert.equal(subject, 'google-subject-1');
        return { tenantId: 'tenant-1', accountId: 'account-1', credentialVersion: 3 };
      },
    },
    sessions: {
      async create(accountId, credentialVersion) {
        created = { accountId, credentialVersion };
        return session;
      },
    },
  });
  const result = await auth.login('GOOGLE', 'google-subject-1');
  assert.deepEqual(created, { accountId: 'account-1', credentialVersion: 3 });
  assert.equal(result?.accountId, 'account-1');
  assert.equal(result?.token, session.token);
});

test('unlinked and suspended identities do not create sessions', async () => {
  let createCalls = 0;
  const auth = createStaffOAuthAuthentication({
    identities: { async findActiveAccount() { return null; } },
    sessions: { async create() { createCalls++; return session; } },
  });
  assert.equal(await auth.login('APPLE', 'unlinked-subject'), null);
  assert.equal(createCalls, 0);
});

test('malformed provider identity is rejected before repository access', async () => {
  let lookupCalls = 0;
  const auth = createStaffOAuthAuthentication({
    identities: { async findActiveAccount() { lookupCalls++; return null; } },
    sessions: { async create() { return session; } },
  });
  assert.equal(await auth.login('GOOGLE', ''), null);
  assert.equal(lookupCalls, 0);
});

test('identity repository failures fail closed without creating a session', async () => {
  let createCalls = 0;
  const auth = createStaffOAuthAuthentication({
    identities: { async findActiveAccount() { throw new Error('db detail'); } },
    sessions: { async create() { createCalls++; return session; } },
  });
  await assert.rejects(() => auth.login('GOOGLE', 'subject'), /temporarily unavailable/);
  assert.equal(createCalls, 0);
});
