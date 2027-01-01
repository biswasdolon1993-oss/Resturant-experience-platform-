import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { GuestServiceUnitSession, GuestSessionsRepository, ServiceUnit } from './guest-sessions.ts';
import { verifyGuestSessionToken } from './guest-session-tokens.ts';
import {
  GuestSessionInitializationService,
  type ActiveGuestQrCredential,
  type GuestQrCredentialReader,
} from './guest-session-initialization.ts';

const signingSecret = 'integration-test-signing-secret-with-32-bytes-minimum';
const now = new Date('2026-12-28T12:00:00.000Z');
const tenantId = 'tenant-1';
const outletId = 'outlet-1';
const serviceUnitId = 'table-1';
const serviceUnitSessionId = 'session-1';
const rawQrSecret = randomBytes(32).toString('base64url');
const credentialHash = createHash('sha256').update(rawQrSecret, 'utf8').digest('hex');

const credential: ActiveGuestQrCredential = Object.freeze({
  credentialId: 'credential-1', tenantId, outletId, serviceUnitId, status: 'ACTIVE',
});
const table: ServiceUnit = Object.freeze({
  tenantId, outletId, serviceUnitId, unitType: 'TABLE', displayName: 'Table 1',
  status: 'ACTIVE', createdAt: now, updatedAt: now,
});
function session(overrides: Partial<GuestServiceUnitSession> = {}): GuestServiceUnitSession {
  return Object.freeze({
    tenantId, outletId, serviceUnitId, serviceUnitSessionId,
    status: 'OPEN', openedAt: now, closedAt: null, ...overrides,
  });
}

interface HarnessOptions {
  credential?: ActiveGuestQrCredential | null;
  table?: ServiceUnit | null;
  openSession?: GuestServiceUnitSession | null;
  openedSession?: GuestServiceUnitSession | null;
  secondOpenSession?: GuestServiceUnitSession | null;
  credentialError?: Error;
}
function harness(options: HarnessOptions = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const credentialReader: GuestQrCredentialReader = {
    async findActiveByHash(hash) {
      calls.push({ name: 'findActiveByHash', args: [hash] });
      if (options.credentialError) throw options.credentialError;
      return options.credential === undefined ? credential : options.credential;
    },
  };
  let openReadCount = 0;
  const sessions: Pick<GuestSessionsRepository, 'findServiceUnit' | 'findOpenSession' | 'openSession'> = {
    async findServiceUnit(...args) {
      calls.push({ name: 'findServiceUnit', args });
      return options.table === undefined ? table : options.table;
    },
    async findOpenSession(...args) {
      calls.push({ name: 'findOpenSession', args });
      openReadCount += 1;
      if (openReadCount === 1) return options.openSession ?? null;
      return options.secondOpenSession ?? null;
    },
    async openSession(input) {
      calls.push({ name: 'openSession', args: [input] });
      return options.openedSession === undefined ? session({ serviceUnitSessionId: 'new-session' }) : options.openedSession;
    },
  };
  const service = new GuestSessionInitializationService(credentialReader, sessions, signingSecret, () => now);
  return { service, calls };
}

test('hashes the raw QR secret, opens a session and issues a five-minute bound token', async () => {
  const { service, calls } = harness();
  const result = await service.initialize(rawQrSecret);
  const lookup = calls.find((call) => call.name === 'findActiveByHash');
  assert.equal(lookup?.args[0], credentialHash);
  assert.notEqual(lookup?.args[0], rawQrSecret);
  const claims = verifyGuestSessionToken(result.token, signingSecret, {
    tenantId, outletId, serviceUnitId, serviceUnitSessionId: 'new-session',
  }, now.getTime());
  assert.ok(claims);
  assert.equal(result.serviceUnitId, serviceUnitId);
  assert.equal(result.serviceUnitSessionId, 'new-session');
  assert.equal(result.expiresAt.getTime(), now.getTime() + 5 * 60 * 1000);
  assert.equal(Object.isFrozen(result), true);
  assert.deepEqual(calls.map((call) => call.name), [
    'findActiveByHash', 'findServiceUnit', 'findOpenSession', 'openSession',
  ]);
});

test('reuses the existing OPEN session without creating another session', async () => {
  const existing = session({ serviceUnitSessionId: 'already-open' });
  const { service, calls } = harness({ openSession: existing });
  const result = await service.initialize(rawQrSecret);
  assert.equal(result.serviceUnitSessionId, 'already-open');
  assert.equal(calls.some((call) => call.name === 'openSession'), false);
});

test('recovers from a concurrent session open by re-reading the OPEN session', async () => {
  const concurrent = session({ serviceUnitSessionId: 'concurrent-session' });
  const { service, calls } = harness({ openedSession: null, secondOpenSession: concurrent });
  const result = await service.initialize(rawQrSecret);
  assert.equal(result.serviceUnitSessionId, 'concurrent-session');
  assert.equal(calls.filter((call) => call.name === 'findOpenSession').length, 2);
});

test('fails closed when no OPEN session exists after an open conflict', async () => {
  const { service } = harness({ openedSession: null, secondOpenSession: null });
  await assert.rejects(service.initialize(rawQrSecret), (error: unknown) =>
    error instanceof Error && error.message.includes('could not be initialized'));
});

test('rejects malformed and non-canonical QR secrets before repository access', async () => {
  const { service, calls } = harness();
  for (const invalid of ['', 'short', 'A'.repeat(42), rawQrSecret + '=']) {
    await assert.rejects(service.initialize(invalid), (error: unknown) =>
      error instanceof Error && error.message.includes('invalid or unavailable'));
  }
  assert.equal(calls.length, 0);
});

test('returns the same safe error for unknown and revoked QR credentials', async () => {
  const unknown = harness({ credential: null });
  await assert.rejects(unknown.service.initialize(rawQrSecret), /invalid or unavailable/);
  assert.deepEqual(unknown.calls.map((call) => call.name), ['findActiveByHash']);

  const revoked = harness({ credential: Object.freeze({ ...credential, status: 'REVOKED' }) });
  await assert.rejects(revoked.service.initialize(rawQrSecret), /invalid or unavailable/);
  assert.deepEqual(revoked.calls.map((call) => call.name), ['findActiveByHash']);
});

test('rejects an inactive table before session lookup', async () => {
  const { service, calls } = harness({ table: Object.freeze({ ...table, status: 'INACTIVE' }) });
  await assert.rejects(service.initialize(rawQrSecret), /invalid or unavailable/);
  assert.deepEqual(calls.map((call) => call.name), ['findActiveByHash', 'findServiceUnit']);
});

test('rejects a non-TABLE service unit before session lookup', async () => {
  const { service, calls } = harness({ table: Object.freeze({ ...table, unitType: 'ROOM' as unknown as ServiceUnit['unitType'] }) });
  await assert.rejects(service.initialize(rawQrSecret), /invalid or unavailable/);
  assert.deepEqual(calls.map((call) => call.name), ['findActiveByHash', 'findServiceUnit']);
});

test('rejects a session whose tenant, outlet or table binding differs from the QR credential', async () => {
  for (const changed of [
    session({ tenantId: 'other-tenant' }),
    session({ outletId: 'other-outlet' }),
    session({ serviceUnitId: 'other-table' }),
  ]) {
    const { service } = harness({ openSession: changed });
    await assert.rejects(service.initialize(rawQrSecret), /could not be initialized/);
  }
});

test('rejects a non-OPEN session returned by the persistence boundary', async () => {
  const { service } = harness({ openSession: session({ status: 'CLOSED', closedAt: now }) });
  await assert.rejects(service.initialize(rawQrSecret), /could not be initialized/);
});

test('rejects a signing secret shorter than 32 bytes at construction', () => {
  assert.throws(() => new GuestSessionInitializationService(
    { async findActiveByHash() { return credential; } },
    {
      async findServiceUnit() { return table; },
      async findOpenSession() { return null; },
      async openSession() { return null; },
    },
    'too-short',
  ), /at least 32 bytes/);
});

test('rejects an invalid initialization clock before opening a session', async () => {
  const service = new GuestSessionInitializationService(
    { async findActiveByHash() { return credential; } },
    {
      async findServiceUnit() { return table; },
      async findOpenSession() { return null; },
      async openSession() { return null; },
    },
    signingSecret,
    () => new Date('invalid'),
  );
  await assert.rejects(service.initialize(rawQrSecret), /initialization time is unavailable/);
});

test('propagates repository failures without converting infrastructure errors into invalid-QR responses', async () => {
  const failure = new Error('database unavailable');
  const { service } = harness({ credentialError: failure });
  await assert.rejects(service.initialize(rawQrSecret), (error: unknown) => error === failure);
});
