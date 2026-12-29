import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresConsumerEventRepository } from './consumer-event-repository.ts';

function result<R extends QueryResultRow>(rows: R[] = [], rowCount = rows.length): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount, oid: 0, fields: [] } as QueryResult<R>;
}

type Handler = (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow>;

class FakeDatabase implements Database {
  readonly statements: Array<{ sql: string; values: readonly unknown[] }> = [];
  transactionCount = 0;
  handler: Handler = (sql) => {
    if (sql.includes('SELECT last_processed_sequence')) {
      return result([{ last_processed_sequence: '0' }]);
    }
    if (sql.includes('UPDATE consumer_aggregate_offsets')) {
      return result([], 1);
    }
    return result();
  };

  async query<R extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<R>> {
    throw new Error('Consumer processing must use a transaction.');
  }

  async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
    this.transactionCount += 1;
    const transaction: SqlExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        sql: string, values: readonly unknown[] = [],
      ): Promise<QueryResult<R>> => {
        this.statements.push({ sql, values });
        return this.handler(sql, values) as QueryResult<R>;
      },
    };
    return work(transaction);
  }

  async close(): Promise<void> {}
}

const event = {
  eventId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  outletId: '33333333-3333-4333-8333-333333333333',
  aggregateType: 'ORDER',
  aggregateId: '44444444-4444-4444-8444-444444444444',
  aggregateSequence: 1,
};

test('process commits handler work, processed-event record and offset in one transaction', async () => {
  const db = new FakeDatabase();
  let handlerCalls = 0;
  const repository = new PostgresConsumerEventRepository(db);

  const outcome = await repository.process({
    consumerName: 'kitchen',
    event,
    handle: async (transaction) => {
      handlerCalls += 1;
      await transaction.query('INSERT INTO kitchen_test_effects (event_id) VALUES ($1)', [event.eventId]);
    },
  });

  assert.deepEqual(outcome, { status: 'PROCESSED', sequence: 1 });
  assert.equal(db.transactionCount, 1);
  assert.equal(handlerCalls, 1);
  assert.equal(db.statements.length, 6);
  assert.match(db.statements[0]!.sql, /INSERT INTO consumer_aggregate_offsets/);
  assert.match(db.statements[1]!.sql, /FOR UPDATE/);
  assert.match(db.statements[2]!.sql, /consumer_processed_events/);
  assert.match(db.statements[3]!.sql, /kitchen_test_effects/);
  assert.match(db.statements[4]!.sql, /INSERT INTO consumer_processed_events/);
  assert.match(db.statements[5]!.sql, /UPDATE consumer_aggregate_offsets/);
  assert.match(db.statements[5]!.sql, /clock_timestamp\(\)/);
});

test('process skips an event already recorded for this consumer', async () => {
  const db = new FakeDatabase();
  db.handler = (sql) => {
    if (sql.includes('SELECT last_processed_sequence')) {
      return result([{ last_processed_sequence: '1' }]);
    }
    if (sql.includes('SELECT 1') && sql.includes('consumer_processed_events')) {
      return result([{ '?column?': 1 }]);
    }
    return result();
  };
  let handlerCalls = 0;

  const outcome = await new PostgresConsumerEventRepository(db).process({
    consumerName: 'kitchen',
    event,
    handle: async () => { handlerCalls += 1; },
  });

  assert.deepEqual(outcome, { status: 'DUPLICATE', sequence: 1 });
  assert.equal(handlerCalls, 0);
  assert.equal(db.statements.length, 3);
});

test('process refuses a sequence gap without running handler or recording progress', async () => {
  const db = new FakeDatabase();
  db.handler = (sql) => {
    if (sql.includes('SELECT last_processed_sequence')) {
      return result([{ last_processed_sequence: '3' }]);
    }
    return result();
  };
  let handlerCalls = 0;

  const outcome = await new PostgresConsumerEventRepository(db).process({
    consumerName: 'kitchen',
    event: { ...event, aggregateSequence: 5 },
    handle: async () => { handlerCalls += 1; },
  });

  assert.deepEqual(outcome, {
    status: 'SEQUENCE_MISMATCH',
    expectedSequence: 4,
    receivedSequence: 5,
  });
  assert.equal(handlerCalls, 0);
  assert.equal(db.statements.length, 3);
});

test('handler failure aborts processing before idempotency and offset writes', async () => {
  const db = new FakeDatabase();
  const failure = new Error('simulated handler failure');

  await assert.rejects(
    new PostgresConsumerEventRepository(db).process({
      consumerName: 'kitchen',
      event,
      handle: async () => { throw failure; },
    }),
    (error) => error === failure,
  );

  assert.equal(db.transactionCount, 1);
  assert.equal(db.statements.some((statement) =>
    statement.sql.includes('INSERT INTO consumer_processed_events')), false);
  assert.equal(db.statements.some((statement) =>
    statement.sql.includes('UPDATE consumer_aggregate_offsets')), false);
});

test('process validates consumer identity, event sequence and handler before opening a transaction', async () => {
  const db = new FakeDatabase();
  const repository = new PostgresConsumerEventRepository(db);

  await assert.rejects(repository.process({
    consumerName: ' ',
    event,
    handle: async () => {},
  }), (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');

  await assert.rejects(repository.process({
    consumerName: 'kitchen',
    event: { ...event, aggregateSequence: 0 },
    handle: async () => {},
  }), (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');

  await assert.rejects(repository.process({
    consumerName: 'kitchen',
    event,
    handle: null as never,
  }), (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');

  assert.equal(db.transactionCount, 0);
});
