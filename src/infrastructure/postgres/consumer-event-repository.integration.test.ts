import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresConsumerEventRepository } from './consumer-event-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresConsumerEventRepository live PostgreSQL integration', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async (t) => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopbackHost = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');

  if (!isLoopbackHost) {
    throw new Error('Refusing to run integration tests against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing to run integration tests against a database not explicitly named as a test database.');
  }

  const applicationName = 'restaurant-consumer-event-repository-integration-tests';
  const database = createPostgresDatabase({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: applicationName,
  });
  const repository = new PostgresConsumerEventRepository(database);
  const tenantIds = new Set<string>();

  await database.query(`
    CREATE TABLE IF NOT EXISTS consumer_event_repository_test_effects (
      tenant_id UUID NOT NULL,
      event_id UUID NOT NULL,
      marker TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, event_id)
    )
  `);

  async function createScope(label: string): Promise<{ tenantId: string; outletId: string }> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'consumer-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Consumer Integration Outlet ' + label],
    );
    return { tenantId, outletId };
  }

  async function createEvent(
    scope: { tenantId: string; outletId: string },
    aggregateId: string,
    aggregateSequence: number,
    eventId = randomUUID(),
  ) {
    await database.query(
      `INSERT INTO outbox_events (
         event_id, tenant_id, outlet_id, aggregate_type, aggregate_id,
         aggregate_sequence, event_type, payload
       ) VALUES ($1, $2, $3, 'ORDER', $4, $5, 'ConsumerRepositoryTestEvent', $6::jsonb)`,
      [
        eventId, scope.tenantId, scope.outletId, aggregateId,
        aggregateSequence, JSON.stringify({ aggregateId, aggregateSequence }),
      ],
    );
    return {
      eventId,
      tenantId: scope.tenantId,
      outletId: scope.outletId,
      aggregateType: 'ORDER',
      aggregateId,
      aggregateSequence,
    };
  }

  async function cleanupScope(scope: { tenantId: string; outletId: string }): Promise<void> {
    await database.query(
      'DELETE FROM consumer_processed_events WHERE tenant_id = $1 AND outlet_id = $2',
      [scope.tenantId, scope.outletId],
    );
    await database.query(
      'DELETE FROM consumer_aggregate_offsets WHERE tenant_id = $1 AND outlet_id = $2',
      [scope.tenantId, scope.outletId],
    );
    await database.query(
      'DELETE FROM consumer_event_repository_test_effects WHERE tenant_id = $1',
      [scope.tenantId],
    );
    await database.query(
      'DELETE FROM outbox_events WHERE tenant_id = $1 AND outlet_id = $2',
      [scope.tenantId, scope.outletId],
    );
    await database.query(
      'DELETE FROM outlets WHERE tenant_id = $1 AND outlet_id = $2',
      [scope.tenantId, scope.outletId],
    );
    await database.query('DELETE FROM tenants WHERE tenant_id = $1', [scope.tenantId]);
    tenantIds.delete(scope.tenantId);
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query(
        'DELETE FROM consumer_processed_events WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query(
        'DELETE FROM consumer_aggregate_offsets WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query(
        'DELETE FROM consumer_event_repository_test_effects WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query('DELETE FROM outbox_events WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  async function effectCount(scope: { tenantId: string }, eventId: string): Promise<number> {
    const result = await database.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM consumer_event_repository_test_effects WHERE tenant_id = $1 AND event_id = $2',
      [scope.tenantId, eventId],
    );
    return result.rows[0]!.count;
  }

  async function waitForLockWait(): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const result = await database.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting
         FROM pg_stat_activity
         WHERE application_name = $1
           AND state = 'active'
           AND wait_event_type = 'Lock'`,
        [applicationName],
      );
      if (result.rows[0]!.waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for the second consumer transaction to block on the aggregate offset.');
  }

  try {
    await t.test('handler side effects, processed-event record and offset commit atomically', async (t) => {
      const scope = await createScope('commit');
      t.after(() => cleanupScope(scope));
      const aggregateId = randomUUID();
      const event = await createEvent(scope, aggregateId, 1);

      const outcome = await repository.process({
        consumerName: 'integration-commit',
        event,
        handle: async (transaction) => {
          await transaction.query(
            'INSERT INTO consumer_event_repository_test_effects (tenant_id, event_id, marker) VALUES ($1, $2, $3)',
            [scope.tenantId, event.eventId, 'committed'],
          );
        },
      });

      assert.deepEqual(outcome, { status: 'PROCESSED', sequence: 1 });
      assert.equal(await effectCount(scope, event.eventId), 1);
      const processed = await database.query(
        'SELECT 1 FROM consumer_processed_events WHERE consumer_name = $1 AND event_id = $2',
        ['integration-commit', event.eventId],
      );
      assert.equal(processed.rowCount, 1);
      const offset = await database.query<{ last_processed_sequence: string }>(
        `SELECT last_processed_sequence::text
         FROM consumer_aggregate_offsets
         WHERE tenant_id = $1 AND outlet_id = $2 AND consumer_name = $3
           AND aggregate_type = 'ORDER' AND aggregate_id = $4`,
        [scope.tenantId, scope.outletId, 'integration-commit', aggregateId],
      );
      assert.equal(offset.rows[0]?.last_processed_sequence, '1');
    });

    await t.test('handler failure rolls back side effects, processed-event record and offset creation', async (t) => {
      const scope = await createScope('rollback');
      t.after(() => cleanupScope(scope));
      const aggregateId = randomUUID();
      const event = await createEvent(scope, aggregateId, 1);

      await assert.rejects(
        repository.process({
          consumerName: 'integration-rollback',
          event,
          handle: async (transaction) => {
            await transaction.query(
              'INSERT INTO consumer_event_repository_test_effects (tenant_id, event_id, marker) VALUES ($1, $2, $3)',
              [scope.tenantId, event.eventId, 'must-rollback'],
            );
            throw new Error('intentional consumer handler failure');
          },
        }),
        /intentional consumer handler failure/,
      );

      assert.equal(await effectCount(scope, event.eventId), 0);
      const processed = await database.query(
        'SELECT 1 FROM consumer_processed_events WHERE consumer_name = $1 AND event_id = $2',
        ['integration-rollback', event.eventId],
      );
      assert.equal(processed.rowCount, 0);
      const offset = await database.query(
        `SELECT 1 FROM consumer_aggregate_offsets
         WHERE tenant_id = $1 AND outlet_id = $2 AND consumer_name = $3
           AND aggregate_type = 'ORDER' AND aggregate_id = $4`,
        [scope.tenantId, scope.outletId, 'integration-rollback', aggregateId],
      );
      assert.equal(offset.rowCount, 0);
    });

    await t.test('duplicate delivery does not repeat handler side effects', async (t) => {
      const scope = await createScope('duplicate');
      t.after(() => cleanupScope(scope));
      const event = await createEvent(scope, randomUUID(), 1);
      let handlerCalls = 0;
      const input = {
        consumerName: 'integration-duplicate',
        event,
        handle: async (transaction: import('./database.ts').SqlExecutor) => {
          handlerCalls += 1;
          await transaction.query(
            'INSERT INTO consumer_event_repository_test_effects (tenant_id, event_id, marker) VALUES ($1, $2, $3)',
            [scope.tenantId, event.eventId, 'once'],
          );
        },
      };

      assert.deepEqual(await repository.process(input), { status: 'PROCESSED', sequence: 1 });
      assert.deepEqual(await repository.process(input), { status: 'DUPLICATE', sequence: 1 });
      assert.equal(handlerCalls, 1);
      assert.equal(await effectCount(scope, event.eventId), 1);
    });

    await t.test('sequence gaps do not execute handlers or advance the aggregate offset', async (t) => {
      const scope = await createScope('gap');
      t.after(() => cleanupScope(scope));
      const aggregateId = randomUUID();
      const event = await createEvent(scope, aggregateId, 2);
      let handlerCalls = 0;

      const outcome = await repository.process({
        consumerName: 'integration-gap',
        event,
        handle: async () => { handlerCalls += 1; },
      });

      assert.deepEqual(outcome, {
        status: 'SEQUENCE_MISMATCH',
        expectedSequence: 1,
        receivedSequence: 2,
      });
      assert.equal(handlerCalls, 0);
      const offset = await database.query<{ last_processed_sequence: string }>(
        `SELECT last_processed_sequence::text
         FROM consumer_aggregate_offsets
         WHERE tenant_id = $1 AND outlet_id = $2 AND consumer_name = $3
           AND aggregate_type = 'ORDER' AND aggregate_id = $4`,
        [scope.tenantId, scope.outletId, 'integration-gap', aggregateId],
      );
      assert.equal(offset.rows[0]?.last_processed_sequence, '0');
      const processed = await database.query(
        'SELECT 1 FROM consumer_processed_events WHERE consumer_name = $1 AND event_id = $2',
        ['integration-gap', event.eventId],
      );
      assert.equal(processed.rowCount, 0);
    });

    await t.test('concurrent events for one aggregate serialize in sequence order', async (t) => {
      const scope = await createScope('concurrent');
      t.after(() => cleanupScope(scope));
      const aggregateId = randomUUID();
      const firstEvent = await createEvent(scope, aggregateId, 1);
      const secondEvent = await createEvent(scope, aggregateId, 2);
      let signalFirstHandler!: () => void;
      let releaseFirstHandler!: () => void;
      const firstHandlerEntered = new Promise<void>((resolve) => { signalFirstHandler = resolve; });
      const firstHandlerGate = new Promise<void>((resolve) => { releaseFirstHandler = resolve; });

      const first = repository.process({
        consumerName: 'integration-concurrent',
        event: firstEvent,
        handle: async (transaction) => {
          signalFirstHandler();
          await firstHandlerGate;
          await transaction.query(
            'INSERT INTO consumer_event_repository_test_effects (tenant_id, event_id, marker) VALUES ($1, $2, $3)',
            [scope.tenantId, firstEvent.eventId, 'sequence-1'],
          );
        },
      });

      await firstHandlerEntered;
      const second = repository.process({
        consumerName: 'integration-concurrent',
        event: secondEvent,
        handle: async (transaction) => {
          await transaction.query(
            'INSERT INTO consumer_event_repository_test_effects (tenant_id, event_id, marker) VALUES ($1, $2, $3)',
            [scope.tenantId, secondEvent.eventId, 'sequence-2'],
          );
        },
      });

      try {
        await waitForLockWait();
      } finally {
        releaseFirstHandler();
      }

      const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
      assert.deepEqual(firstOutcome, { status: 'PROCESSED', sequence: 1 });
      assert.deepEqual(secondOutcome, { status: 'PROCESSED', sequence: 2 });
      assert.equal(await effectCount(scope, firstEvent.eventId), 1);
      assert.equal(await effectCount(scope, secondEvent.eventId), 1);
      const offset = await database.query<{ last_processed_sequence: string }>(
        `SELECT last_processed_sequence::text
         FROM consumer_aggregate_offsets
         WHERE tenant_id = $1 AND outlet_id = $2 AND consumer_name = $3
           AND aggregate_type = 'ORDER' AND aggregate_id = $4`,
        [scope.tenantId, scope.outletId, 'integration-concurrent', aggregateId],
      );
      assert.equal(offset.rows[0]?.last_processed_sequence, '2');
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
