import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresOutboxRepository } from './outbox-repository.ts';

const now = new Date('2026-12-29T10:00:00.000Z');
const eventRow = (overrides: Record<string, unknown> = {}) => ({
  event_id: 'event-a',
  tenant_id: 'tenant-a',
  outlet_id: 'outlet-a',
  aggregate_type: 'ORDER',
  aggregate_id: 'order-a',
  aggregate_sequence: '1',
  event_type: 'OrderSubmitted',
  payload: { orderId: 'order-a' },
  status: 'PENDING',
  attempt_count: '1',
  next_attempt_at: now,
  created_at: now,
  last_attempt_at: now,
  first_failed_at: null,
  delivered_at: null,
  last_error_code: null,
  claim_token: 'claim-a',
  claim_expires_at: new Date(now.getTime() + 30_000),
  row_version: '2',
  ...overrides,
}) as unknown as QueryResultRow;

function result<R extends QueryResultRow>(rows: R[] = [], rowCount = rows.length): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount, oid: 0, fields: [] } as QueryResult<R>;
}

type Handler = (sql: string, values: readonly unknown[]) =>
  QueryResult<QueryResultRow> | Promise<QueryResult<QueryResultRow>>;

class FakeDatabase implements Database {
  readonly queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  readonly transactions: Array<{ sql: string; values: readonly unknown[] }> = [];
  queryHandler: Handler = () => result();
  transactionHandler: Handler = this.queryHandler;

  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string, values: readonly unknown[] = [],
  ): Promise<QueryResult<R>> {
    this.queries.push({ sql, values });
    return await this.queryHandler(sql, values) as QueryResult<R>;
  }

  async transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const tx: SqlExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        sql: string, values: readonly unknown[] = [],
      ): Promise<QueryResult<R>> => {
        this.transactions.push({ sql, values });
        return await this.transactionHandler(sql, values) as QueryResult<R>;
      },
    };
    return work(tx);
  }

  async close(): Promise<void> {}
}

function repository(db: FakeDatabase): PostgresOutboxRepository {
  return new PostgresOutboxRepository(db);
}

function assertValidation(error: unknown): boolean {
  assert.ok(error instanceof ApplicationError);
  assert.equal(error.code, 'VALIDATION_FAILED');
  return true;
}

test('append writes the event through the producer transaction executor', async () => {
  const db = new FakeDatabase();
  const txCalls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const tx: SqlExecutor = {
    query: async (sql, values = []) => {
      txCalls.push({ sql, values });
      return result([eventRow()]) as never;
    },
  };
  const event = await repository(db).append(tx, {
    tenantId: 'tenant-a', outletId: 'outlet-a',
    aggregateType: 'ORDER', aggregateId: 'order-a',
    aggregateSequence: 1, eventType: 'OrderSubmitted',
    payload: { orderId: 'order-a' },
  });
  assert.equal(event.eventId, 'event-a');
  assert.equal(event.aggregateSequence, 1);
  assert.deepEqual(event.payload, { orderId: 'order-a' });
  assert.equal(txCalls.length, 1);
  assert.match(txCalls[0].sql, /INSERT INTO outbox_events/);
  assert.match(txCalls[0].sql, /RETURNING/);
  assert.deepEqual(txCalls[0].values, [
    'tenant-a', 'outlet-a', 'ORDER', 'order-a', 1,
    'OrderSubmitted', JSON.stringify({ orderId: 'order-a' }),
  ]);
  assert.equal(db.queries.length, 0);
  assert.equal(db.transactions.length, 0);
});

test('append validates payload, sequence and optional creation timestamp before SQL', async () => {
  const db = new FakeDatabase();
  const tx: SqlExecutor = { query: async () => result([eventRow()]) as never };
  const base = {
    tenantId: 'tenant-a', outletId: 'outlet-a', aggregateType: 'ORDER',
    aggregateId: 'order-a', aggregateSequence: 1, eventType: 'OrderSubmitted',
    payload: { orderId: 'order-a' },
  };
  await assert.rejects(repository(db).append(tx, { ...base, payload: [] as never }), assertValidation);
  await assert.rejects(repository(db).append(tx, { ...base, aggregateSequence: 0 }), assertValidation);
  await assert.rejects(repository(db).append(tx, { ...base, createdAt: new Date(NaN) }), assertValidation);
});

test('claimDue locks due aggregate heads, skips locked rows and returns leased events', async () => {
  const db = new FakeDatabase();
  db.transactionHandler = (sql, values) => {
    assert.match(sql, /FOR UPDATE OF event SKIP LOCKED/);
    assert.match(sql, /NOT EXISTS/);
    assert.match(sql, /earlier\.status <> 'DELIVERED'/);
    assert.match(sql, /claim_token = gen_random_uuid\(\)/);
    assert.match(sql, /attempt_count = claimed\.attempt_count \+ 1/);
    assert.deepEqual(values, [now.toISOString(), 5, new Date(now.getTime() + 45_000).toISOString(), null, null]);
    return result([eventRow()]) as never;
  };
  const events = await repository(db).claimDue({ limit: 5, leaseDurationMs: 45_000, now });
  assert.equal(events.length, 1);
  assert.equal(events[0].claimToken, 'claim-a');
  assert.equal(events[0].attemptCount, 1);
  assert.equal(db.transactions.length, 1);
});

test('claimDue can restrict claims to one tenant and outlet', async () => {
  const db = new FakeDatabase();
  db.transactionHandler = (sql, values) => {
    assert.match(sql, /event\.tenant_id = \$4/);
    assert.match(sql, /event\.outlet_id = \$5/);
    assert.deepEqual(values, [
      now.toISOString(), 3, new Date(now.getTime() + 30_000).toISOString(),
      'tenant-a', 'outlet-a',
    ]);
    return result([eventRow()]) as never;
  };
  const events = await repository(db).claimDue({
    limit: 3, leaseDurationMs: 30_000, now, tenantId: 'tenant-a', outletId: 'outlet-a',
  });
  assert.equal(events.length, 1);
});

test('claimDue rejects invalid limits, leases and timestamps without opening a transaction', async () => {
  const db = new FakeDatabase();
  await assert.rejects(repository(db).claimDue({ limit: 0, leaseDurationMs: 1000, now }), assertValidation);
  await assert.rejects(repository(db).claimDue({ limit: 1, leaseDurationMs: 0, now }), assertValidation);
  await assert.rejects(repository(db).claimDue({ limit: 1, leaseDurationMs: 1000, now: new Date(NaN) }), assertValidation);
  assert.equal(db.transactions.length, 0);
});

test('markDelivered uses the current claim token and reports a lost or expired lease', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql, values) => {
    assert.match(sql, /claim_token = \$2/);
    assert.match(sql, /claim_expires_at > \$3/);
    assert.match(sql, /status = 'DELIVERED'/);
    assert.deepEqual(values, ['event-a', 'claim-a', now.toISOString()]);
    return result([], 1);
  };
  assert.equal(await repository(db).markDelivered({
    eventId: 'event-a', claimToken: 'claim-a', deliveredAt: now,
  }), true);
  db.queryHandler = () => result([], 0);
  assert.equal(await repository(db).markDelivered({
    eventId: 'event-a', claimToken: 'stale-claim', deliveredAt: now,
  }), false);
});

test('recordFailure schedules a retry without choosing retry policy, or marks terminal failure', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql, values) => {
    assert.match(sql, /first_failed_at = COALESCE/);
    assert.match(sql, /claim_token = NULL/);
    assert.deepEqual(values, [
      'event-a', 'claim-a', now.toISOString(),
      new Date(now.getTime() + 60_000).toISOString(), 'CONSUMER_UNAVAILABLE',
    ]);
    return result([], 1);
  };
  assert.equal(await repository(db).recordFailure({
    eventId: 'event-a', claimToken: 'claim-a', failedAt: now,
    errorCode: 'CONSUMER_UNAVAILABLE', retryAt: new Date(now.getTime() + 60_000),
  }), true);
  db.queryHandler = (sql, values) => {
    assert.match(sql, /THEN 'FAILED_DELIVERY'/);
    assert.equal(values[3], null);
    return result([], 1);
  };
  assert.equal(await repository(db).recordFailure({
    eventId: 'event-a', claimToken: 'claim-a', failedAt: now,
    errorCode: 'CONSUMER_UNAVAILABLE', retryAt: null,
  }), true);
});

test('recordFailure rejects blank error codes and retries that are not in the future', async () => {
  const db = new FakeDatabase();
  const repo = repository(db);
  await assert.rejects(repo.recordFailure({
    eventId: 'event-a', claimToken: 'claim-a', failedAt: now,
    errorCode: ' ', retryAt: null,
  }), assertValidation);
  await assert.rejects(repo.recordFailure({
    eventId: 'event-a', claimToken: 'claim-a', failedAt: now,
    errorCode: 'FAILED', retryAt: now,
  }), assertValidation);
  assert.equal(db.queries.length, 0);
});

test('requestRedelivery is tenant-scoped and compare-and-set by row version', async () => {
  const db = new FakeDatabase();
  db.queryHandler = (sql, values) => {
    assert.match(sql, /tenant_id = \$1 AND outlet_id = \$2 AND event_id = \$3/);
    assert.match(sql, /status = 'FAILED_DELIVERY' AND row_version = \$4/);
    assert.match(sql, /status = 'PENDING_REDELIVERY'/);
    assert.deepEqual(values, ['tenant-a', 'outlet-a', 'event-a', 7, now.toISOString()]);
    return result([], 1);
  };
  assert.equal(await repository(db).requestRedelivery({
    tenantId: 'tenant-a', outletId: 'outlet-a', eventId: 'event-a',
    expectedRowVersion: 7, requestedAt: now,
  }), true);
  db.queryHandler = () => result([], 0);
  assert.equal(await repository(db).requestRedelivery({
    tenantId: 'tenant-a', outletId: 'outlet-a', eventId: 'event-a',
    expectedRowVersion: 7, requestedAt: now,
  }), false);
});

test('row mapping rejects invalid database delivery states', async () => {
  const db = new FakeDatabase();
  db.transactionHandler = () => result([eventRow({
    status: 'DELIVERED', delivered_at: null, next_attempt_at: null,
    claim_token: null, claim_expires_at: null,
  })]) as never;
  await assert.rejects(
    repository(db).claimDue({ limit: 1, leaseDurationMs: 1000, now }),
    /inconsistent outbox delivery state/,
  );
});
