import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresStaffSessionRepository } from './staff-session-repository.ts';
import type { NewStaffSessionRecord } from '../../shared-kernel/staff-sessions.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresStaffSessionRepository live PostgreSQL integration', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async (t) => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
  const isLoopbackHost = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');

  if (!isLoopbackHost) {
    throw new Error('Refusing to run destructive integration cleanup against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing to run destructive integration cleanup against a database not explicitly named as a test database.');
  }

  const database = createPostgresDatabase({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'restaurant-staff-session-integration-tests',
  });
  const repository = new PostgresStaffSessionRepository(database);
  const tenantIds = new Set<string>();
  const accountIds = new Set<string>();

  async function createAccount(label: string): Promise<{ tenantId: string; accountId: string }> {
    const tenantId = randomUUID();
    const accountId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, `session-test-${label}-${tenantId}`],
    );
    tenantIds.add(tenantId);
    await database.query(
      `INSERT INTO staff_accounts (
         tenant_id, account_id, email_normalized, password_hash, status, credential_version
       ) VALUES ($1, $2, $3, $4, 'ACTIVE', 1)`,
      [tenantId, accountId, `staff-${accountId}@example.test`, 'integration-only-placeholder-hash'],
    );
    accountIds.add(accountId);
    return { tenantId, accountId };
  }

  function newSession(accountId: string, overrides: Partial<NewStaffSessionRecord> = {}): NewStaffSessionRecord {
    const now = Date.now();
    return {
      sessionId: randomUUID(),
      accountId,
      tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      credentialVersion: 1,
      createdAt: now,
      lastSeenAt: now,
      idleExpiresAt: now + 60_000,
      absoluteExpiresAt: now + 3_600_000,
      revokedAt: null,
      ...overrides,
    };
  }

  async function cleanup(): Promise<void> {
    for (const accountId of accountIds) {
      await database.query('DELETE FROM staff_sessions WHERE account_id = $1', [accountId]);
      await database.query('DELETE FROM staff_accounts WHERE account_id = $1', [accountId]);
    }
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('creates sessions from active canonical accounts and reads account state', async () => {
      const account = await createAccount('create-read');
      const record = newSession(account.accountId);
      await repository.create(record);
      const found = await repository.findActiveByTokenHash(record.tokenHash);
      assert.equal(found?.sessionId, record.sessionId);
      assert.equal(found?.accountId, account.accountId);
      assert.equal(found?.credentialVersion, 1);
      assert.equal(found?.accountStatus, 'ACTIVE');
      assert.equal(found?.currentCredentialVersion, 1);
      assert.equal(found?.revokedAt, null);
    });

    await t.test('rejects creation for suspended accounts and stale credential versions', async () => {
      const suspended = await createAccount('suspended-create');
      await database.query(
        "UPDATE staff_accounts SET status = 'SUSPENDED' WHERE account_id = $1",
        [suspended.accountId],
      );
      await assert.rejects(repository.create(newSession(suspended.accountId)));

      const stale = await createAccount('stale-create');
      await database.query(
        'UPDATE staff_accounts SET credential_version = 2 WHERE account_id = $1',
        [stale.accountId],
      );
      await assert.rejects(repository.create(newSession(stale.accountId)));
    });

    await t.test('touch renews only an active, current-version, unexpired session', async () => {
      const account = await createAccount('touch');
      const record = newSession(account.accountId);
      await repository.create(record);
      const at = record.lastSeenAt + 1_000;
      assert.equal(await repository.touch({
        sessionId: record.sessionId,
        credentialVersion: 1,
        absoluteExpiresAt: record.absoluteExpiresAt,
        at,
        idleExpiresAt: at + 60_000,
      }), true);

      await database.query(
        "UPDATE staff_accounts SET status = 'SUSPENDED' WHERE account_id = $1",
        [account.accountId],
      );
      assert.equal(await repository.touch({
        sessionId: record.sessionId,
        credentialVersion: 1,
        absoluteExpiresAt: record.absoluteExpiresAt,
        at: at + 1_000,
        idleExpiresAt: at + 61_000,
      }), false);
    });

    await t.test('touch rejects stale credential versions and expired sessions', async () => {
      const stale = await createAccount('touch-version');
      const staleRecord = newSession(stale.accountId);
      await repository.create(staleRecord);
      await database.query(
        'UPDATE staff_accounts SET credential_version = 2 WHERE account_id = $1',
        [stale.accountId],
      );
      assert.equal(await repository.touch({
        sessionId: staleRecord.sessionId,
        credentialVersion: 1,
        absoluteExpiresAt: staleRecord.absoluteExpiresAt,
        at: staleRecord.lastSeenAt + 1_000,
        idleExpiresAt: staleRecord.lastSeenAt + 61_000,
      }), false);

      const expired = await createAccount('touch-expired');
      const expiredRecord = newSession(expired.accountId);
      await repository.create(expiredRecord);
      await database.query(
        'UPDATE staff_sessions SET idle_expires_at = $2 WHERE session_id = $1',
        [expiredRecord.sessionId, new Date(Date.now() - 1_000)],
      );
      assert.equal(await repository.touch({
        sessionId: expiredRecord.sessionId,
        credentialVersion: 1,
        absoluteExpiresAt: expiredRecord.absoluteExpiresAt,
        at: Date.now(),
        idleExpiresAt: Date.now() + 60_000,
      }), false);
    });

    await t.test('revokes one session and all remaining sessions for an account', async () => {
      const account = await createAccount('revoke');
      const first = newSession(account.accountId);
      const second = newSession(account.accountId);
      await repository.create(first);
      await repository.create(second);

      assert.equal(await repository.revokeById({ sessionId: first.sessionId, at: Date.now() }), true);
      assert.equal(await repository.revokeById({ sessionId: first.sessionId, at: Date.now() }), false);
      assert.equal(await repository.revokeAllByAccount({ accountId: account.accountId, at: Date.now() }), 1);
      assert.ok((await repository.findActiveByTokenHash(first.tokenHash))?.revokedAt !== null);
      assert.ok((await repository.findActiveByTokenHash(second.tokenHash))?.revokedAt !== null);
    });

    await t.test('rotates atomically and preserves the absolute expiry', async () => {
      const account = await createAccount('rotate');
      const old = newSession(account.accountId);
      await repository.create(old);
      const at = Date.now();
      const replacement = newSession(account.accountId, {
        createdAt: at,
        lastSeenAt: at,
        idleExpiresAt: at + 60_000,
        absoluteExpiresAt: old.absoluteExpiresAt,
      });

      assert.equal(await repository.rotate({
        oldSessionId: old.sessionId,
        oldTokenHash: old.tokenHash,
        credentialVersion: 1,
        expectedIdleExpiresAt: old.idleExpiresAt,
        expectedAbsoluteExpiresAt: old.absoluteExpiresAt,
        at,
        replacement,
      }), true);
      assert.ok((await repository.findActiveByTokenHash(old.tokenHash))?.revokedAt !== null);
      assert.equal((await repository.findActiveByTokenHash(replacement.tokenHash))?.sessionId,
        replacement.sessionId);
    });

    await t.test('rolls back old-session revocation when replacement insertion fails', async () => {
      const account = await createAccount('rotate-rollback');
      const old = newSession(account.accountId);
      const collision = newSession(account.accountId);
      await repository.create(old);
      await repository.create(collision);
      const at = Date.now();
      const replacement = newSession(account.accountId, {
        tokenHash: collision.tokenHash,
        createdAt: at,
        lastSeenAt: at,
        idleExpiresAt: at + 60_000,
        absoluteExpiresAt: old.absoluteExpiresAt,
      });

      await assert.rejects(repository.rotate({
        oldSessionId: old.sessionId,
        oldTokenHash: old.tokenHash,
        credentialVersion: 1,
        expectedIdleExpiresAt: old.idleExpiresAt,
        expectedAbsoluteExpiresAt: old.absoluteExpiresAt,
        at,
        replacement,
      }));
      assert.equal((await repository.findActiveByTokenHash(old.tokenHash))?.revokedAt, null);
      assert.equal((await repository.findActiveByTokenHash(collision.tokenHash))?.sessionId,
        collision.sessionId);
    });

    await t.test('serializes concurrent rotations so only one replacement succeeds', async () => {
      const account = await createAccount('rotate-concurrent');
      const old = newSession(account.accountId);
      await repository.create(old);
      const at = Date.now();
      const makeReplacement = () => newSession(account.accountId, {
        createdAt: at,
        lastSeenAt: at,
        idleExpiresAt: at + 60_000,
        absoluteExpiresAt: old.absoluteExpiresAt,
      });
      const outcomes = await Promise.all([
        repository.rotate({
          oldSessionId: old.sessionId,
          oldTokenHash: old.tokenHash,
          credentialVersion: 1,
          expectedIdleExpiresAt: old.idleExpiresAt,
          expectedAbsoluteExpiresAt: old.absoluteExpiresAt,
          at,
          replacement: makeReplacement(),
        }),
        repository.rotate({
          oldSessionId: old.sessionId,
          oldTokenHash: old.tokenHash,
          credentialVersion: 1,
          expectedIdleExpiresAt: old.idleExpiresAt,
          expectedAbsoluteExpiresAt: old.absoluteExpiresAt,
          at,
          replacement: makeReplacement(),
        }),
      ]);
      assert.deepEqual(outcomes.sort(), [false, true]);
      assert.ok((await repository.findActiveByTokenHash(old.tokenHash))?.revokedAt !== null);
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
