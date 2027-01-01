import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from './errors.ts';
import { createStaffCredentialAuthenticator } from './staff-credentials.ts';
import {
  createStaffAuthenticationService,
  type StaffAuthenticationDependencies,
} from './staff-authentication.ts';
import {
  createStaffSessionService,
  type ActiveStaffSessionRecord,
  type NewStaffSessionRecord,
  type ResolvedStaffSession,
  type StaffSessionRepository,
} from './staff-sessions.ts';

const TOKEN = 'A'.repeat(43);
const created = Object.freeze({
  sessionId: 'session-1',
  token: TOKEN,
  idleExpiresAt: 1_800_000_060_000,
  absoluteExpiresAt: 1_800_003_600_000,
});
const resolved: ResolvedStaffSession = Object.freeze({
  sessionId: 'session-1',
  accountId: 'staff-1',
  credentialVersion: 7,
  idleExpiresAt: created.idleExpiresAt,
  absoluteExpiresAt: created.absoluteExpiresAt,
});

function setup(overrides: {
  authenticate?: StaffAuthenticationDependencies['credentials']['authenticate'];
  create?: StaffAuthenticationDependencies['sessions']['create'];
  resolve?: StaffAuthenticationDependencies['sessions']['resolve'];
  revoke?: StaffAuthenticationDependencies['sessions']['revoke'];
} = {}) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const service = createStaffAuthenticationService({
    credentials: {
      authenticate: overrides.authenticate ?? (async (input) => {
        calls.push({ name: 'authenticate', args: [input] });
        return { accountId: 'staff-1', credentialVersion: 7 };
      }),
    },
    sessions: {
      create: overrides.create ?? (async (accountId, credentialVersion) => {
        calls.push({ name: 'create', args: [accountId, credentialVersion] });
        return created;
      }),
      resolve: overrides.resolve ?? (async (token) => {
        calls.push({ name: 'resolve', args: [token] });
        return resolved;
      }),
      revoke: overrides.revoke ?? (async (token) => {
        calls.push({ name: 'revoke', args: [token] });
        return true;
      }),
    },
  });
  return { service, calls };
}

test('logs in with verified credentials and creates a session using authoritative account/version', async () => {
  const { service, calls } = setup();
  const result = await service.login({ identifier: 'staff@example.com', password: 'correct-password' });
  assert.deepEqual(result, created);
  assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(calls.map((call) => call.name), ['authenticate', 'create']);
  assert.deepEqual(calls[1]?.args, ['staff-1', 7]);
});

test('does not create a session when credentials are rejected', async () => {
  let creates = 0;
  const { service } = setup({
    authenticate: async () => null,
    create: async () => { creates++; return created; },
  });
  assert.equal(await service.login({ identifier: 'staff@example.com', password: 'wrong' }), null);
  assert.equal(creates, 0);
});

test('rejects malformed login input before calling credential authentication', async () => {
  let calls = 0;
  const { service } = setup({ authenticate: async () => { calls++; return null; } });
  assert.equal(await service.login(null as never), null);
  assert.equal(await service.login({ identifier: 'staff@example.com', password: 1 } as never), null);
  assert.equal(calls, 0);
});

test('preserves safe credential-authentication errors and hides unexpected failures', async () => {
  const safe = setup({
    authenticate: async () => {
      throw new ApplicationError('INTERNAL', 'Authentication is temporarily unavailable.');
    },
  });
  await assert.rejects(
    () => safe.service.login({ identifier: 'staff@example.com', password: 'password' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );

  const unexpected = setup({ authenticate: async () => { throw new Error('database password=secret'); } });
  await assert.rejects(
    () => unexpected.service.login({ identifier: 'staff@example.com', password: 'password' }),
    (error: unknown) => error instanceof ApplicationError &&
      error.code === 'INTERNAL' && !error.message.includes('secret'),
  );
});

test('converts session-creation failures into a safe internal error', async () => {
  const { service } = setup({ create: async () => { throw new Error('database password=secret'); } });
  await assert.rejects(
    () => service.login({ identifier: 'staff@example.com', password: 'password' }),
    (error: unknown) => error instanceof ApplicationError &&
      error.code === 'INTERNAL' && !error.message.includes('secret'),
  );
});

test('rejects malformed credential and session adapter results', async () => {
  const malformedCredential = setup({
    authenticate: async () => ({ accountId: 'staff-1', credentialVersion: 0 }),
  });
  await assert.rejects(
    () => malformedCredential.service.login({ identifier: 'staff@example.com', password: 'password' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );

  const malformedSession = setup({
    create: async () => ({ ...created, token: 'not-a-token' }),
  });
  await assert.rejects(
    () => malformedSession.service.login({ identifier: 'staff@example.com', password: 'password' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );
});

test('verify returns the principal shape required by the identity-context resolver', async () => {
  const { service, calls } = setup();
  const principal = await service.verify(TOKEN);
  assert.deepEqual(principal, { accountId: 'staff-1', sessionId: 'session-1' });
  assert.equal(Object.isFrozen(principal), true);
  assert.deepEqual(calls, [{ name: 'resolve', args: [TOKEN] }]);
});

test('verify rejects malformed tokens without querying the session store', async () => {
  let calls = 0;
  const { service } = setup({ resolve: async () => { calls++; return resolved; } });
  assert.equal(await service.verify('invalid'), null);
  assert.equal(await service.verify(null as never), null);
  assert.equal(calls, 0);
});

test('verify fails closed when the session is absent and hides repository failures', async () => {
  const missing = setup({ resolve: async () => null });
  assert.equal(await missing.service.verify(TOKEN), null);

  const failing = setup({ resolve: async () => { throw new Error('database secret'); } });
  await assert.rejects(
    () => failing.service.verify(TOKEN),
    (error: unknown) => error instanceof ApplicationError &&
      error.code === 'INTERNAL' && !error.message.includes('secret'),
  );
});

test('logout revokes only the presented session token', async () => {
  const { service, calls } = setup();
  assert.equal(await service.logout(TOKEN), true);
  assert.deepEqual(calls, [{ name: 'revoke', args: [TOKEN] }]);
});

test('logout rejects malformed tokens without calling the session store', async () => {
  let calls = 0;
  const { service } = setup({ revoke: async () => { calls++; return true; } });
  assert.equal(await service.logout('bad'), false);
  assert.equal(await service.logout(null), false);
  assert.equal(calls, 0);
});

test('logout returns false when the session has already been revoked or is unknown', async () => {
  const { service } = setup({ revoke: async () => false });
  assert.equal(await service.logout(TOKEN), false);
});

test('logout hides session repository failures', async () => {
  const { service } = setup({ revoke: async () => { throw new Error('database secret'); } });
  await assert.rejects(
    () => service.logout(TOKEN),
    (error: unknown) => error instanceof ApplicationError &&
      error.code === 'INTERNAL' && !error.message.includes('secret'),
  );
});

test('composes the real credential authenticator and session service through login, verify and logout', async () => {
  const rows = new Map<string, NewStaffSessionRecord>();
  let now = 1_800_000_000_000;
  const repository: StaffSessionRepository = {
    async create(record) { rows.set(record.tokenHash, record); },
    async findActiveByTokenHash(hash) {
      const record = rows.get(hash);
      return record ? {
        ...record,
        accountStatus: 'ACTIVE',
        currentCredentialVersion: 3,
      } satisfies ActiveStaffSessionRecord : null;
    },
    async touch(input) {
      const entry = [...rows.entries()].find(([, record]) => record.sessionId === input.sessionId);
      if (!entry) return false;
      const [hash, record] = entry;
      if (
        record.revokedAt !== null || record.credentialVersion !== input.credentialVersion ||
        record.absoluteExpiresAt !== input.absoluteExpiresAt ||
        input.at >= record.idleExpiresAt || input.at >= record.absoluteExpiresAt ||
        input.idleExpiresAt > record.absoluteExpiresAt
      ) return false;
      rows.set(hash, { ...record, lastSeenAt: input.at, idleExpiresAt: input.idleExpiresAt });
      return true;
    },
    async revokeById(input) {
      const entry = [...rows.entries()].find(([, record]) => record.sessionId === input.sessionId);
      if (!entry) return false;
      rows.set(entry[0], { ...entry[1], revokedAt: input.at });
      return true;
    },
    async revokeAllByAccount(input) {
      let count = 0;
      for (const [hash, record] of rows) {
        if (record.accountId === input.accountId && record.revokedAt === null) {
          rows.set(hash, { ...record, revokedAt: input.at });
          count++;
        }
      }
      return count;
    },
    async rotate(input) {
      const old = rows.get(input.oldTokenHash);
      if (
        !old || old.sessionId !== input.oldSessionId || old.revokedAt !== null ||
        old.credentialVersion !== input.credentialVersion ||
        old.idleExpiresAt !== input.expectedIdleExpiresAt ||
        old.absoluteExpiresAt !== input.expectedAbsoluteExpiresAt ||
        input.at >= old.idleExpiresAt || input.at >= old.absoluteExpiresAt
      ) return false;
      rows.set(input.oldTokenHash, { ...old, revokedAt: input.at });
      rows.set(input.replacement.tokenHash, input.replacement);
      return true;
    },
  };
  const authenticator = createStaffCredentialAuthenticator({
    repository: {
      findByEmail: async () => ({
        accountId: 'staff-1',
        status: 'ACTIVE',
        passwordHash: 'argon2id$fixture',
        credentialVersion: 3,
      }),
      findByPhone: async () => null,
    },
    passwords: { verify: async (password, hash) => password === 'correct-password' && hash === 'argon2id$fixture' },
    dummyPasswordHash: 'argon2id$dummy',
  });
  const sessions = createStaffSessionService({
    repository,
    policy: { idleTimeoutMs: 60_000, absoluteTimeoutMs: 3_600_000 },
    now: () => now,
  });
  const service = createStaffAuthenticationService({ credentials: authenticator, sessions });

  const login = await service.login({ identifier: 'staff@example.com', password: 'correct-password' });
  assert.ok(login);
  assert.deepEqual(await service.verify(login.token), { accountId: 'staff-1', sessionId: login.sessionId });
  assert.equal(await service.logout(login.token), true);
  assert.equal(await service.verify(login.token), null);
  now += 1;
});
