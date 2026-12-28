import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { PostgresStaffSessionRepository } from './staff-session-repository.ts';

interface Call { readonly sql: string; readonly values: readonly unknown[]; }
function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, rowCount: rows.length, command: 'TEST' } as QueryResult<R>;
}
class FakeDatabase implements Database {
  readonly calls: Call[] = [];
  readonly transactionCalls: Call[] = [];
  queryHandler: (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow> = () => result();
  transactionHandler?: (tx: SqlExecutor) => Promise<unknown>;
  async query<R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    return this.queryHandler(sql, values) as QueryResult<R>;
  }
  async transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const tx: SqlExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) => {
        this.transactionCalls.push({ sql, values });
        return this.queryHandler(sql, values) as QueryResult<R>;
      },
    };
    return this.transactionHandler ? await this.transactionHandler(tx) as T : work(tx);
  }
  async close(): Promise<void> {}
}

const now = Date.parse('2026-12-28T10:00:00.000Z');
const hash = 'a'.repeat(64);
const row = {
  tenant_id: 'tenant-1', session_id: 'session-1', account_id: 'account-1',
  token_hash: hash, credential_version: '2',
  created_at: new Date(now), last_seen_at: new Date(now),
  idle_expires_at: new Date(now + 60_000), absolute_expires_at: new Date(now + 3_600_000),
  revoked_at: null, account_status: 'ACTIVE', current_credential_version: '2',
} as unknown as QueryResultRow;

function repository(db: FakeDatabase) { return new PostgresStaffSessionRepository(db); }
function newRecord(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'session-2', accountId: 'account-1', tokenHash: 'b'.repeat(64),
    credentialVersion: 2, createdAt: now + 1, lastSeenAt: now + 1,
    idleExpiresAt: now + 60_001, absoluteExpiresAt: now + 3_600_000,
    revokedAt: null, ...overrides,
  };
}

test('create derives tenant from an active account and stores only the supplied token hash', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{ session_id: 'session-1' } as unknown as QueryResultRow]);
  await repository(db).create(newRecord() as never);
  assert.match(db.calls[0].sql, /FROM staff_accounts/);
  assert.match(db.calls[0].sql, /status = 'ACTIVE'/);
  assert.match(db.calls[0].sql, /FOR SHARE/);
  assert.match(db.calls[0].sql, /INSERT INTO staff_sessions/);
  assert.deepEqual(db.calls[0].values.slice(0, 5), ['account-1', 'session-2', 'b'.repeat(64), 2, new Date(now + 1)]);
});

test('create rejects a missing/inactive account or stale credential version', async () => {
  const db = new FakeDatabase();
  await assert.rejects(repository(db).create(newRecord() as never), (error: unknown) =>
    (error as { code?: string }).code === 'CONFLICT_STATE');
});

test('findActiveByTokenHash joins the canonical account and maps safe session fields', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([row]);
  const found = await repository(db).findActiveByTokenHash(hash);
  assert.equal(found?.accountId, 'account-1');
  assert.equal(found?.credentialVersion, 2);
  assert.equal(found?.currentCredentialVersion, 2);
  assert.equal(found?.accountStatus, 'ACTIVE');
  assert.equal(found?.createdAt, now);
  assert.match(db.calls[0].sql, /INNER JOIN staff_accounts/);
  assert.deepEqual(db.calls[0].values, [hash]);
});

test('findActiveByTokenHash rejects malformed hashes before querying', async () => {
  const db = new FakeDatabase();
  await assert.rejects(repository(db).findActiveByTokenHash('not-a-hash'), /Invalid session token hash/);
  assert.equal(db.calls.length, 0);
});

test('touch performs one atomic conditional update and locks the account first', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{ session_id: 'session-1' } as unknown as QueryResultRow]);
  const touched = await repository(db).touch({
    sessionId: 'session-1', credentialVersion: 2,
    absoluteExpiresAt: now + 3_600_000, at: now + 10, idleExpiresAt: now + 60_010,
  });
  assert.equal(touched, true);
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /WITH eligible_account/);
  assert.match(db.calls[0].sql, /FOR SHARE OF a/);
  assert.match(db.calls[0].sql, /a\.credential_version = \$2/);
  assert.match(db.calls[0].sql, /s\.revoked_at IS NULL/);
  assert.match(db.calls[0].sql, /s\.idle_expires_at > \$4/);
});

test('touch returns false when any atomic predicate fails', async () => {
  const db = new FakeDatabase();
  assert.equal(await repository(db).touch({
    sessionId: 'session-1', credentialVersion: 2,
    absoluteExpiresAt: now + 3_600_000, at: now + 10, idleExpiresAt: now + 60_010,
  }), false);
  assert.equal(db.calls.length, 1);
});

test('revokeById is idempotent and only revokes an unrevoked session', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([{ session_id: 'session-1' } as unknown as QueryResultRow]);
  assert.equal(await repository(db).revokeById({ sessionId: 'session-1', at: now + 20 }), true);
  assert.match(db.calls[0].sql, /revoked_at IS NULL/);
  assert.deepEqual(db.calls[0].values, ['session-1', new Date(now + 20)]);
});

test('revokeAllByAccount revokes all active sessions and returns the affected count', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result([
    { session_id: 'session-1' } as unknown as QueryResultRow,
    { session_id: 'session-2' } as unknown as QueryResultRow,
  ]);
  assert.equal(await repository(db).revokeAllByAccount({ accountId: 'account-1', at: now + 30 }), 2);
  assert.match(db.calls[0].sql, /WHERE account_id = \$1/);
  assert.match(db.calls[0].sql, /revoked_at IS NULL/);
});

test('rotate locks account then session, revokes old token and inserts replacement in one transaction', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/SELECT tenant_id, session_id, account_id, token_hash/.test(sql)) return result([row]);
    if (/SELECT tenant_id, account_id/.test(sql)) return result([{ tenant_id: 'tenant-1', account_id: 'account-1' } as unknown as QueryResultRow]);
    if (/UPDATE staff_sessions/.test(sql)) return result([{ session_id: 'session-1' } as unknown as QueryResultRow]);
    if (/INSERT INTO staff_sessions/.test(sql)) return result([{ session_id: 'session-2' } as unknown as QueryResultRow]);
    return result();
  };
  const rotated = await repository(db).rotate({
    oldSessionId: 'session-1', oldTokenHash: hash, credentialVersion: 2,
    expectedIdleExpiresAt: now + 60_000, expectedAbsoluteExpiresAt: now + 3_600_000,
    at: now + 100, replacement: newRecord({ createdAt: now + 100, lastSeenAt: now + 100, idleExpiresAt: now + 60_100 }) as never,
  });
  assert.equal(rotated, true);
  assert.equal(db.transactionCalls.length, 5);
  assert.match(db.transactionCalls[1].sql, /FOR UPDATE/);
  assert.match(db.transactionCalls[2].sql, /FOR UPDATE/);
  assert.match(db.transactionCalls[3].sql, /UPDATE staff_sessions/);
  assert.match(db.transactionCalls[4].sql, /INSERT INTO staff_sessions/);
  assert.match(db.transactionCalls[2].sql, /idle_expires_at = \$6/);
});

test('rotate returns false when old session or active account revalidation fails', async () => {
  const db = new FakeDatabase();
  db.queryHandler = () => result();
  const rotated = await repository(db).rotate({
    oldSessionId: 'session-1', oldTokenHash: hash, credentialVersion: 2,
    expectedIdleExpiresAt: now + 60_000, expectedAbsoluteExpiresAt: now + 3_600_000,
    at: now + 100, replacement: newRecord({ createdAt: now + 100, lastSeenAt: now + 100, idleExpiresAt: now + 60_100 }) as never,
  });
  assert.equal(rotated, false);
  assert.equal(db.transactionCalls.length, 1);
});

test('rotate rejects mismatched replacement identity after locking the old session without mutating it', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql) => {
    if (/SELECT tenant_id, session_id, account_id, token_hash/.test(sql)) return result([row]);
    if (/SELECT tenant_id, account_id/.test(sql)) return result([{ tenant_id: 'tenant-1', account_id: 'account-1' } as unknown as QueryResultRow]);
    return result([row]);
  };
  const rotated = await repository(db).rotate({
    oldSessionId: 'session-1', oldTokenHash: hash, credentialVersion: 2,
    expectedIdleExpiresAt: now + 60_000, expectedAbsoluteExpiresAt: now + 3_600_000,
    at: now + 100, replacement: newRecord({ accountId: 'other-account', createdAt: now + 100, lastSeenAt: now + 100, idleExpiresAt: now + 60_100 }) as never,
  });
  assert.equal(rotated, false);
  assert.equal(db.transactionCalls.length, 3);
  assert.equal(db.transactionCalls.some((call) => /UPDATE staff_sessions|INSERT INTO staff_sessions/.test(call.sql)), false);
});
