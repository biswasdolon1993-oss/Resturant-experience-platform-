import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresStaffCredentialRepository } from './staff-credential-repository.ts';

interface Call { readonly sql: string; readonly values: readonly unknown[]; }

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, rowCount: rows.length, command: 'SELECT' } as QueryResult<R>;
}

class FakeDatabase implements Database {
  readonly calls: Call[] = [];
  queryHandler: (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow> = () => result();

  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string, values: readonly unknown[] = [],
  ): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    return this.queryHandler(sql, values) as QueryResult<R>;
  }

  async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
    const executor: SqlExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        sql: string, values: readonly unknown[] = [],
      ) => this.query<R>(sql, values),
    };
    return work(executor);
  }

  async close(): Promise<void> {}
}

const credentialRow = {
  account_id: 'account-1',
  status: 'ACTIVE',
  password_hash: '$argon2id$integration-hash',
  credential_version: '7',
} as unknown as QueryResultRow;

function repository(database: FakeDatabase): PostgresStaffCredentialRepository {
  return new PostgresStaffCredentialRepository(database);
}

test('findByEmail performs exact parameterized lookup and maps a frozen credential record', async () => {
  const database = new FakeDatabase();
  database.queryHandler = () => result([credentialRow]);
  const found = await repository(database).findByEmail('staff@example.com');

  assert.deepEqual(found, {
    accountId: 'account-1',
    status: 'ACTIVE',
    passwordHash: '$argon2id$integration-hash',
    credentialVersion: 7,
  });
  assert.equal(Object.isFrozen(found), true);
  assert.match(database.calls[0].sql, /FROM staff_accounts/);
  assert.match(database.calls[0].sql, /WHERE email_normalized = \$1/);
  assert.match(database.calls[0].sql, /LIMIT 2/);
  assert.deepEqual(database.calls[0].values, ['staff@example.com']);
});

test('findByPhone performs exact parameterized E.164 lookup', async () => {
  const database = new FakeDatabase();
  database.queryHandler = () => result([credentialRow]);
  const found = await repository(database).findByPhone('+919876543210');

  assert.equal(found?.accountId, 'account-1');
  assert.match(database.calls[0].sql, /WHERE phone_e164 = \$1/);
  assert.deepEqual(database.calls[0].values, ['+919876543210']);
});

test('returns null when an email or phone identifier does not exist', async () => {
  const database = new FakeDatabase();
  assert.equal(await repository(database).findByEmail('missing@example.com'), null);
  assert.equal(await repository(database).findByPhone('+919876543210'), null);
  assert.equal(database.calls.length, 2);
});

test('rejects non-canonical email and phone inputs before querying', async () => {
  const database = new FakeDatabase();
  await assert.rejects(
    repository(database).findByEmail(' Staff@Example.com '),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  await assert.rejects(
    repository(database).findByPhone('9876543210'),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(database.calls.length, 0);
});

test('returns suspended and disabled records so the authenticator can reject them uniformly', async () => {
  for (const status of ['SUSPENDED', 'DISABLED'] as const) {
    const database = new FakeDatabase();
    database.queryHandler = () => result([{ ...credentialRow, status } as unknown as QueryResultRow]);
    const found = await repository(database).findByEmail('staff@example.com');
    assert.equal(found?.status, status);
  }
});

test('does not filter by tenant because login identifiers are globally unique', async () => {
  const database = new FakeDatabase();
  database.queryHandler = () => result([credentialRow]);
  await repository(database).findByEmail('staff@example.com');
  assert.doesNotMatch(database.calls[0].sql, /tenant_id/);
});

test('detects an impossible duplicate identifier result rather than choosing an account', async () => {
  const database = new FakeDatabase();
  database.queryHandler = () => result([credentialRow, credentialRow]);
  await assert.rejects(
    repository(database).findByEmail('staff@example.com'),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );
});

test('rejects malformed database credential records safely', async () => {
  const cases = [
    { ...credentialRow, account_id: '' },
    { ...credentialRow, status: 'UNKNOWN' },
    { ...credentialRow, password_hash: '' },
    { ...credentialRow, credential_version: '0' },
    { ...credentialRow, credential_version: 'not-a-number' },
  ];

  for (const malformed of cases) {
    const database = new FakeDatabase();
    database.queryHandler = () => result([malformed as unknown as QueryResultRow]);
    await assert.rejects(
      repository(database).findByEmail('staff@example.com'),
      (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
    );
  }
});

test('does not expose SQL details or transform password hashes', async () => {
  const database = new FakeDatabase();
  database.queryHandler = () => result([credentialRow]);
  const found = await repository(database).findByEmail('staff@example.com');
  assert.equal(found?.passwordHash, '$argon2id$integration-hash');
  assert.equal(database.calls[0].sql.includes('password_hash'), true);
});
