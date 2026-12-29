import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresOutboxRepository } from './outbox-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresOutboxRepository live PostgreSQL integration', {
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
    application_name: 'restaurant-outbox-repository-integration-tests',
  });
  const repository = new PostgresOutboxRepository(database);
  const tenantIds = new Set<string>();

  async function createScope(label: string): Promise<{ tenantId: string; outletId: string }> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'outbox-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Outbox Integration Outlet ' + label],
    );
    return { tenantId, outletId };
  }

  async function append(
    scope: { tenantId: string; outletId: string },
    aggregateId = randomUUID(),
    aggregateSequence = 1,
  ) {
    return database.transaction((tx) => repository.append(tx, {
      ...scope,
      aggregateType: 'ORDER',
      aggregateId,
      aggregateSequence,
      eventType: 'OrderSubmitted',
      payload: { orderId: aggregateId, sequence: aggregateSequence },
    }));
  }

  async function cleanupScope(scope: { tenantId: string; outletId: string }): Promise<void> {
    await database.query('DELETE FROM outbox_events WHERE tenant_id = $1 AND outlet_id = $2', [
      scope.tenantId, scope.outletId,
    ]);
    await database.query('DELETE FROM outlets WHERE tenant_id = $1 AND outlet_id = $2', [
      scope.tenantId, scope.outletId,
    ]);
    await database.query('DELETE FROM tenants WHERE tenant_id = $1', [scope.tenantId]);
    tenantIds.delete(scope.tenantId);
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM outbox_events WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('append commits with producer work and rolls back with the producer transaction', async (t) => {
      const scope = await createScope('atomicity');
      t.after(() => cleanupScope(scope));
      const committed = await append(scope);
      const persisted = await database.query<{ event_id: string }>(
        'SELECT event_id FROM outbox_events WHERE tenant_id = $1 AND event_id = $2',
        [scope.tenantId, committed.eventId],
      );
      assert.equal(persisted.rowCount, 1);

      const rollbackAggregateId = randomUUID();
      let rolledBackEventId = '';
      await assert.rejects(database.transaction(async (tx) => {
        const event = await repository.append(tx, {
          ...scope,
          aggregateType: 'ORDER',
          aggregateId: rollbackAggregateId,
          aggregateSequence: 1,
          eventType: 'OrderSubmitted',
          payload: { orderId: rollbackAggregateId },
        });
        rolledBackEventId = event.eventId;
        throw new Error('intentional producer rollback');
      }), /intentional producer rollback/);

      const absent = await database.query(
        'SELECT event_id FROM outbox_events WHERE tenant_id = $1 AND event_id = $2',
        [scope.tenantId, rolledBackEventId],
      );
      assert.equal(absent.rowCount, 0);
    });

    await t.test('claims aggregate events in sequence and holds later events until earlier delivery', async (t) => {
      const scope = await createScope('aggregate-order');
      t.after(() => cleanupScope(scope));
      const aggregateId = randomUUID();
      const first = await append(scope, aggregateId, 1);
      const second = await append(scope, aggregateId, 2);
      const claimTime = new Date(Date.now() + 1_000);

      const firstClaim = await repository.claimDue({
        limit: 10, leaseDurationMs: 60_000, now: claimTime,
      });
      const firstAggregateClaim = firstClaim.filter((event) =>
        event.tenantId === scope.tenantId
        && event.outletId === scope.outletId
        && event.aggregateType === 'ORDER'
        && event.aggregateId === aggregateId
      );
      assert.deepEqual(firstAggregateClaim.map((event) => event.eventId), [first.eventId]);
      assert.equal(firstAggregateClaim[0]?.aggregateSequence, 1);

      const premature = await repository.claimDue({
        limit: 10, leaseDurationMs: 60_000, now: new Date(claimTime.getTime() + 1_000),
      });
      assert.equal(premature.some((event) => event.eventId === second.eventId), false);

      const deliveredAt = new Date(claimTime.getTime() + 2_000);
      assert.equal(await repository.markDelivered({
        eventId: first.eventId,
        claimToken: firstAggregateClaim[0]!.claimToken!,
        deliveredAt,
      }), true);

      const secondClaim = await repository.claimDue({
        limit: 10, leaseDurationMs: 60_000, now: new Date(deliveredAt.getTime() + 1),
      });
      const secondAggregateClaim = secondClaim.filter((event) =>
        event.tenantId === scope.tenantId
        && event.outletId === scope.outletId
        && event.aggregateType === 'ORDER'
        && event.aggregateId === aggregateId
      );
      assert.deepEqual(secondAggregateClaim.map((event) => event.eventId), [second.eventId]);
    });

    await t.test('concurrent workers receive distinct claims for independent aggregate heads', async (t) => {
      const scope = await createScope('parallel-claims');
      t.after(() => cleanupScope(scope));
      const first = await append(scope);
      const second = await append(scope);
      const claimTime = new Date(Date.now() + 1_000);

      const [workerA, workerB] = await Promise.all([
        repository.claimDue({ limit: 1, leaseDurationMs: 60_000, now: claimTime }),
        repository.claimDue({ limit: 1, leaseDurationMs: 60_000, now: claimTime }),
      ]);
      const claimedIds = [...workerA, ...workerB].map((event) => event.eventId);
      assert.equal(claimedIds.length, 2);
      assert.equal(new Set(claimedIds).size, 2);
      assert.deepEqual(new Set(claimedIds), new Set([first.eventId, second.eventId]));
      assert.notEqual(workerA[0]?.claimToken, workerB[0]?.claimToken);
    });

    await t.test('expired leases can be reclaimed and stale claim tokens cannot complete delivery', async (t) => {
      const scope = await createScope('lease-expiry');
      t.after(() => cleanupScope(scope));
      const event = await append(scope);
      const claimTime = new Date(Date.now() + 1_000);
      const firstClaim = await repository.claimDue({
        limit: 1, leaseDurationMs: 2_000, now: claimTime,
      });
      assert.equal(firstClaim[0]?.eventId, event.eventId);

      const reclaimedAt = new Date(claimTime.getTime() + 3_000);
      const secondClaim = await repository.claimDue({
        limit: 1, leaseDurationMs: 10_000, now: reclaimedAt,
      });
      assert.equal(secondClaim[0]?.eventId, event.eventId);
      assert.notEqual(secondClaim[0]?.claimToken, firstClaim[0]?.claimToken);

      const deliveredAt = new Date(reclaimedAt.getTime() + 1_000);
      assert.equal(await repository.markDelivered({
        eventId: event.eventId,
        claimToken: firstClaim[0]!.claimToken!,
        deliveredAt,
      }), false);
      assert.equal(await repository.markDelivered({
        eventId: event.eventId,
        claimToken: secondClaim[0]!.claimToken!,
        deliveredAt,
      }), true);
    });

    await t.test('records retryable and terminal failures, then supports scoped manual redelivery', async (t) => {
      const scope = await createScope('failure-redelivery');
      t.after(() => cleanupScope(scope));
      const event = await append(scope);
      const claimTime = new Date(Date.now() + 1_000);
      const firstClaims = await repository.claimDue({
        limit: 1_000, leaseDurationMs: 60_000, now: claimTime,
      });
      const firstClaim = firstClaims.find((claimed) => claimed.eventId === event.eventId);
      assert.ok(firstClaim, 'the test event should be claimed regardless of unrelated eligible events');

      const firstFailureAt = new Date(claimTime.getTime() + 1_000);
      const retryAt = new Date(firstFailureAt.getTime() + 5_000);
      assert.equal(await repository.recordFailure({
        eventId: event.eventId,
        claimToken: firstClaim.claimToken!,
        failedAt: firstFailureAt,
        errorCode: 'TEMPORARY_DELIVERY_FAILURE',
        retryAt,
      }), true);

      const beforeRetry = await repository.claimDue({
        limit: 1_000, leaseDurationMs: 60_000, now: new Date(retryAt.getTime() - 1),
      });
      assert.equal(beforeRetry.some((claimed) => claimed.eventId === event.eventId), false);

      const retryClaims = await repository.claimDue({
        limit: 1_000, leaseDurationMs: 60_000, now: new Date(retryAt.getTime() + 1),
      });
      const retryClaim = retryClaims.find((claimed) => claimed.eventId === event.eventId);
      assert.ok(retryClaim, 'the retry event should be claimed when its retry time is due');
      const terminalFailureAt = new Date(retryAt.getTime() + 2_000);
      assert.equal(await repository.recordFailure({
        eventId: event.eventId,
        claimToken: retryClaim.claimToken!,
        failedAt: terminalFailureAt,
        errorCode: 'DELIVERY_RETRY_EXHAUSTED',
        retryAt: null,
      }), true);

      const failed = await database.query<{ status: string; row_version: string }>(
        'SELECT status, row_version::text FROM outbox_events WHERE tenant_id = $1 AND event_id = $2',
        [scope.tenantId, event.eventId],
      );
      assert.equal(failed.rows[0]?.status, 'FAILED_DELIVERY');
      const requestedAt = new Date(terminalFailureAt.getTime() + 1_000);
      assert.equal(await repository.requestRedelivery({
        ...scope,
        eventId: event.eventId,
        expectedRowVersion: Number(failed.rows[0]!.row_version),
        requestedAt,
      }), true);

      const redeliveryClaims = await repository.claimDue({
        limit: 1_000, leaseDurationMs: 60_000, now: new Date(requestedAt.getTime() + 1),
      });
      const redeliveryClaim = redeliveryClaims.find((claimed) => claimed.eventId === event.eventId);
      assert.ok(redeliveryClaim, 'the manually redelivered event should be claimable');
      assert.equal(redeliveryClaim.status, 'PENDING_REDELIVERY');
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
