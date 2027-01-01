import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresOrderRepository } from './order-repository.ts';
import type { OrderLine, OrderScope } from '../../ordering/ordering.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresOrderRepository live PostgreSQL integration', {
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
    application_name: 'restaurant-order-repository-integration-tests',
  });
  const repository = new PostgresOrderRepository(database);
  const tenantIds = new Set<string>();

  async function createFixture(label: string): Promise<{
    scope: OrderScope;
    orderId: string;
  }> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    const serviceUnitId = randomUUID();
    const serviceUnitSessionId = randomUUID();
    const orderId = randomUUID();

    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'order-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Order Integration Outlet ' + label],
    );
    await database.query(
      `INSERT INTO service_units
        (tenant_id, outlet_id, service_unit_id, unit_type, display_name, status)
       VALUES ($1, $2, $3, 'TABLE', $4, 'ACTIVE')`,
      [tenantId, outletId, serviceUnitId, 'Order Test Table ' + label],
    );
    await database.query(
      `INSERT INTO service_unit_sessions
        (tenant_id, outlet_id, service_unit_id, service_unit_session_id, status, opened_at)
       VALUES ($1, $2, $3, $4, 'OPEN', now() - interval '1 minute')`,
      [tenantId, outletId, serviceUnitId, serviceUnitSessionId],
    );

    const scope: OrderScope = Object.freeze({
      tenantId, outletId, serviceUnitId, serviceUnitType: 'TABLE', serviceUnitSessionId,
    });
    await repository.createDraft({
      ...scope,
      orderId,
      customerInstructions: 'Integration test order',
      createdAt: new Date(Date.now() - 5_000),
    });
    return { scope, orderId };
  }

  function makeLine(scope: OrderScope, orderId: string, lineId = randomUUID()): OrderLine {
    const snapshot = Object.freeze({
      itemId: 'item-paneer-bowl',
      stationId: 'station-hot',
      itemName: 'Paneer Bowl',
      itemDescription: 'Paneer with rice',
      basePriceMinorUnits: 18000,
      customizations: Object.freeze([Object.freeze({
        groupId: 'portion',
        groupName: 'Portion',
        optionIds: Object.freeze(['full']),
        optionNames: Object.freeze(['Full']),
        priceDeltaMinorUnits: 1200,
      })]),
    });
    return Object.freeze({
      lineId,
      orderId,
      tenantId: scope.tenantId,
      outletId: scope.outletId,
      quantity: 2,
      unitPriceMinorUnits: 19200,
      lineTotalMinorUnits: 38400,
      customerInstructions: 'Sauce on side',
      snapshot,
      status: 'DRAFT',
    });
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM outbox_events WHERE tenant_id = $1', [tenantId]);
      await database.query(
        'DELETE FROM order_lines WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query(
        'DELETE FROM customer_orders WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query(
        'DELETE FROM service_unit_sessions WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query(
        'DELETE FROM service_units WHERE tenant_id = $1',
        [tenantId],
      );
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('persists the complete draft-to-submitted order lifecycle and immutable item snapshots', async () => {
      const fixture = await createFixture('lifecycle');
      const line = makeLine(fixture.scope, fixture.orderId);
      const added = await repository.addLine({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1, line,
      });

      assert.equal(added?.status, 'DRAFT');
      assert.equal(added?.version, 2);
      assert.equal(added?.subtotalMinorUnits, 38_400);
      assert.equal(added?.lines.length, 1);
      assert.deepEqual(added?.lines[0]?.snapshot, line.snapshot);
      assert.equal(added?.lines[0]?.lineTotalMinorUnits, 38_400);

      const persistedDraft = await repository.findOwn({
        ...fixture.scope, orderId: fixture.orderId,
      });
      assert.equal(persistedDraft?.status, 'DRAFT');
      assert.equal(persistedDraft?.version, 2);
      assert.equal(persistedDraft?.subtotalMinorUnits, 38_400);

      const submittedAt = new Date();
      const submitted = await repository.submit({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 2, submittedAt,
      });
      assert.equal(submitted?.status, 'SUBMITTED');
      assert.equal(submitted?.version, 3);
      assert.equal(submitted?.submittedAt?.getTime(), submittedAt.getTime());
      assert.equal(submitted?.lines.length, 1);
      assert.equal(submitted?.lines[0]?.status, 'SUBMITTED');

      const persisted = await repository.findOwn({
        ...fixture.scope, orderId: fixture.orderId,
      });
      assert.equal(persisted?.status, 'SUBMITTED');
      assert.equal(persisted?.lines[0]?.status, 'SUBMITTED');
      assert.equal(persisted?.subtotalMinorUnits, 38_400);

      const rows = await database.query<{
        status: string; subtotal_minor_units: string; line_count: string;
      }>(
        `SELECT o.status, o.subtotal_minor_units::text,
                (SELECT count(*)::text FROM order_lines l
                 WHERE l.tenant_id = o.tenant_id AND l.outlet_id = o.outlet_id
                   AND l.order_id = o.order_id) AS line_count
         FROM customer_orders o
         WHERE o.tenant_id = $1 AND o.outlet_id = $2 AND o.order_id = $3`,
        [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
      );
      assert.deepEqual(rows.rows[0], {
        status: 'SUBMITTED', subtotal_minor_units: '38400', line_count: '1',
      });
      const events = await database.query<{
        event_type: string; aggregate_sequence: string; payload: Record<string, unknown>;
      }>(
        `SELECT event_type, aggregate_sequence::text, payload
         FROM outbox_events
         WHERE tenant_id = $1 AND outlet_id = $2 AND aggregate_type = 'ORDER'
           AND aggregate_id = $3`,
        [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
      );
      assert.equal(events.rows.length, 1);
      assert.equal(events.rows[0]?.event_type, 'OrderSubmitted');
      assert.equal(events.rows[0]?.aggregate_sequence, '1');
      const payload = events.rows[0]?.payload;
      assert.equal(payload?.orderId, fixture.orderId);
      const eventLines = payload?.lines as Array<Record<string, unknown>>;
      assert.equal(eventLines[0]?.stationId, 'station-hot');
      assert.equal(eventLines[0]?.lineId, line.lineId);
      assert.equal((eventLines[0]?.snapshot as Record<string, unknown>)?.itemName, 'Paneer Bowl');

      assert.equal(await repository.submit({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 2, submittedAt,
      }), null);
      const duplicateCheck = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM outbox_events
         WHERE tenant_id = $1 AND outlet_id = $2 AND aggregate_type = 'ORDER' AND aggregate_id = $3`,
        [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
      );
      assert.equal(duplicateCheck.rows[0]?.count, '1');
    });

    await t.test('outbox uniqueness failure rolls back order and line submission', async () => {
      const fixture = await createFixture('outbox-rollback');
      const line = makeLine(fixture.scope, fixture.orderId);
      await repository.addLine({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1, line,
      });
      await database.query(
        `INSERT INTO outbox_events
          (tenant_id, outlet_id, aggregate_type, aggregate_id, aggregate_sequence, event_type, payload)
         VALUES ($1, $2, 'ORDER', $3, 1, 'OrderSubmitted', '{}'::jsonb)`,
        [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
      );
      await assert.rejects(repository.submit({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 2, submittedAt: new Date(),
      }), (error: unknown) => (error as { code?: string }).code === '23505');
      const persisted = await repository.findOwn({
        ...fixture.scope, orderId: fixture.orderId,
      });
      assert.equal(persisted?.status, 'DRAFT');
      assert.equal(persisted?.lines[0]?.status, 'DRAFT');
      assert.equal(persisted?.version, 2);
      const events = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM outbox_events
         WHERE tenant_id = $1 AND outlet_id = $2 AND aggregate_type = 'ORDER' AND aggregate_id = $3`,
        [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
      );
      assert.equal(events.rows[0]?.count, '1');
    });

    await t.test('rolls back a failed line insert without changing subtotal, version or existing lines', async () => {
      const fixture = await createFixture('rollback');
      const firstLine = makeLine(fixture.scope, fixture.orderId);
      const first = await repository.addLine({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1, line: firstLine,
      });
      assert.equal(first?.version, 2);

      const duplicateLineId = makeLine(fixture.scope, fixture.orderId, firstLine.lineId);
      await assert.rejects(
        repository.addLine({
          ...fixture.scope, orderId: fixture.orderId, expectedVersion: 2, line: duplicateLineId,
        }),
        (error: unknown) => (error as { code?: string }).code === '23505',
      );

      const afterFailure = await repository.findOwn({
        ...fixture.scope, orderId: fixture.orderId,
      });
      assert.equal(afterFailure?.status, 'DRAFT');
      assert.equal(afterFailure?.version, 2);
      assert.equal(afterFailure?.subtotalMinorUnits, 38_400);
      assert.equal(afterFailure?.lines.length, 1);
      assert.equal(afterFailure?.lines[0]?.lineId, firstLine.lineId);
    });

    await t.test('serializes concurrent writes and rejects the stale expected version', async () => {
      const fixture = await createFixture('concurrent-writes');
      const outcomes = await Promise.all([
        repository.addLine({
          ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1,
          line: makeLine(fixture.scope, fixture.orderId),
        }),
        repository.addLine({
          ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1,
          line: makeLine(fixture.scope, fixture.orderId),
        }),
      ]);

      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.equal(outcomes.filter((value) => value === null).length, 1);
      const persisted = await repository.findOwn({
        ...fixture.scope, orderId: fixture.orderId,
      });
      assert.equal(persisted?.version, 2);
      assert.equal(persisted?.lines.length, 1);
      assert.equal(persisted?.subtotalMinorUnits, 38_400);
    });

    await t.test('closed guest sessions cannot create or modify orders', async () => {
      const fixture = await createFixture('closed-session');
      await database.query(
        `UPDATE service_unit_sessions
         SET status = 'CLOSED', closed_at = now()
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
           AND service_unit_session_id = $4 AND status = 'OPEN'`,
        [fixture.scope.tenantId, fixture.scope.outletId,
          fixture.scope.serviceUnitId, fixture.scope.serviceUnitSessionId],
      );

      await assert.rejects(
        repository.createDraft({
          ...fixture.scope, orderId: randomUUID(),
          customerInstructions: '', createdAt: new Date(),
        }),
        (error: unknown) => (error as { code?: string }).code === 'CONFLICT_STATE',
      );
      assert.equal(await repository.addLine({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1,
        line: makeLine(fixture.scope, fixture.orderId),
      }), null);
      assert.equal(await repository.submit({
        ...fixture.scope, orderId: fixture.orderId, expectedVersion: 1,
        submittedAt: new Date(),
      }), null);
      const persisted = await repository.findOwn({
        ...fixture.scope, orderId: fixture.orderId,
      });
      assert.equal(persisted?.status, 'DRAFT');
      assert.equal(persisted?.lines.length, 0);
    });

    await t.test('orders are isolated by exact tenant, outlet, table and guest-session scope', async () => {
      const first = await createFixture('scope-owner');
      const other = await createFixture('scope-other');
      const line = makeLine(first.scope, first.orderId);
      await repository.addLine({
        ...first.scope, orderId: first.orderId, expectedVersion: 1, line,
      });

      assert.equal(await repository.findOwn({
        ...other.scope, orderId: first.orderId,
      }), null);
      assert.equal(await repository.findOwn({
        ...first.scope, outletId: randomUUID(), orderId: first.orderId,
      }), null);
      assert.equal(await repository.findOwn({
        ...first.scope, serviceUnitId: randomUUID(), orderId: first.orderId,
      }), null);
      assert.equal(await repository.findOwn({
        ...first.scope, serviceUnitSessionId: randomUUID(), orderId: first.orderId,
      }), null);

      const own = await repository.findOwn({
        ...first.scope, orderId: first.orderId,
      });
      assert.equal(own?.lines.length, 1);
      assert.equal(own?.lines[0]?.lineId, line.lineId);
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
