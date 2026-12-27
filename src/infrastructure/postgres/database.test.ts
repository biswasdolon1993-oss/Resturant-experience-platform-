import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import { createDatabaseWithPool, type SqlExecutor } from './database.ts';
interface Call { readonly sql: string; readonly values?: readonly unknown[]; }
class FakeClient {
  readonly calls: Call[] = []; released = false; failRollback = false;
  async query<R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    if (sql === 'ROLLBACK' && this.failRollback) throw new Error('rollback failed');
    return { rows: [] as unknown as R[], rowCount: 0, command: sql } as QueryResult<R>;
  }
  release(): void { this.released = true; }
}
class FakePool {
  readonly calls: Call[] = []; readonly client = new FakeClient(); endCount = 0; connectCount = 0;
  async query<R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    return { rows: [] as unknown as R[], rowCount: 0, command: sql } as QueryResult<R>;
  }
  async connect(): Promise<FakeClient> { this.connectCount += 1; return this.client; }
  async end(): Promise<void> { this.endCount += 1; }
}
function database(pool: FakePool) { return createDatabaseWithPool(pool as never); }
test('query forwards SQL and parameter values without interpolation', async () => {
  const pool = new FakePool(); const db = database(pool);
  await db.query('SELECT $1::text AS value', ['safe-value']);
  assert.deepEqual(pool.calls, [{ sql: 'SELECT $1::text AS value', values: ['safe-value'] }]);
  await db.close();
});
test('transaction commits successful work and releases its dedicated client', async () => {
  const pool = new FakePool(); const db = database(pool);
  const result = await db.transaction(async (tx: SqlExecutor) => {
    await tx.query('INSERT INTO sample(value) VALUES ($1)', ['x']); return 42;
  });
  assert.equal(result, 42);
  assert.deepEqual(pool.client.calls.map((call) => call.sql), ['BEGIN', 'INSERT INTO sample(value) VALUES ($1)', 'COMMIT']);
  assert.equal(pool.client.released, true); assert.equal(pool.connectCount, 1); await db.close();
});
test('transaction rolls back callback failures and preserves the original error', async () => {
  const pool = new FakePool(); const db = database(pool); const failure = new Error('work failed');
  await assert.rejects(db.transaction(async () => { throw failure; }), (error: unknown) => error === failure);
  assert.deepEqual(pool.client.calls.map((call) => call.sql), ['BEGIN', 'ROLLBACK']);
  assert.equal(pool.client.released, true); await db.close();
});
test('transaction attempts rollback when commit fails', async () => {
  const pool = new FakePool(); const db = database(pool);
  pool.client.query = async function <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql, values }); if (sql === 'COMMIT') throw new Error('commit failed');
    return { rows: [] as unknown as R[], rowCount: 0, command: sql } as QueryResult<R>;
  };
  await assert.rejects(db.transaction(async () => 'ok'), /commit failed/);
  assert.deepEqual(pool.client.calls.map((call) => call.sql), ['BEGIN', 'COMMIT', 'ROLLBACK']);
  assert.equal(pool.client.released, true); await db.close();
});
test('rollback failure is reported together with the original failure', async () => {
  const pool = new FakePool(); const db = database(pool); pool.client.failRollback = true;
  await assert.rejects(db.transaction(async () => { throw new Error('work failed'); }), (error: unknown) => {
    assert.ok(error instanceof AggregateError); assert.equal(error.errors.length, 2); return true;
  });
  assert.equal(pool.client.released, true); await db.close();
});
test('client is released when BEGIN fails', async () => {
  const pool = new FakePool(); const db = database(pool);
  pool.client.query = async function <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql, values }); if (sql === 'BEGIN') throw new Error('begin failed');
    return { rows: [] as unknown as R[], rowCount: 0, command: sql } as QueryResult<R>;
  };
  await assert.rejects(db.transaction(async () => 'unused'), /begin failed/);
  assert.equal(pool.client.released, true); assert.deepEqual(pool.client.calls.map((call) => call.sql), ['BEGIN']); await db.close();
});
test('transaction executor cannot be reused after transaction completion', async () => {
  const pool = new FakePool(); const db = database(pool); let retained: SqlExecutor | undefined;
  await db.transaction(async (tx) => { retained = tx; });
  await assert.rejects(retained!.query('SELECT 1'), /Transaction is no longer active/); await db.close();
});
test('close is idempotent and rejects subsequent queries and transactions', async () => {
  const pool = new FakePool(); const db = database(pool);
  await Promise.all([db.close(), db.close()]); assert.equal(pool.endCount, 1);
  await assert.rejects(db.query('SELECT 1'), /Database is closed/);
  await assert.rejects(db.transaction(async () => 'unused'), /Database is closed/);
});
test('transaction callback is validated before acquiring a client', async () => {
  const pool = new FakePool(); const db = database(pool);
  await assert.rejects(db.transaction(undefined as never), /Transaction callback is required/);
  assert.equal(pool.connectCount, 0); await db.close();
});
