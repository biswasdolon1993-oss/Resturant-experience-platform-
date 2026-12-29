import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { PostgresOrderRepository } from './order-repository.ts';
import { PostgresKitchenTicketRepository } from './kitchen-ticket-repository.ts';
import { PostgresConsumerEventRepository } from './consumer-event-repository.ts';
import { OrderingTicketStatusConsumer } from './ordering-ticket-status-consumer.ts';
import type { OrderLine, OrderScope } from '../../ordering/ordering.ts';
import type { StaffContext } from '../../shared-kernel/request-context.ts';
import type { OutboxEvent } from './outbox-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL order lifecycle: kitchen events through waiter-confirmed serving', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async () => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopbackHost = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');

  if (!isLoopbackHost) {
    throw new Error('Refusing to run against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing to run against a database not explicitly named as a test database.');
  }

  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 });
  const client = await pool.connect();
  await client.query('BEGIN');
  let savepointSequence = 0;

  const query = async <R extends QueryResultRow = QueryResultRow>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<R>> =>
    await client.query(sql, [...values]) as QueryResult<R>;

  const database: Database = {
    query,
    async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
      const savepoint = 'batch_1av_' + (++savepointSequence);
      await client.query('SAVEPOINT ' + savepoint);
      try {
        const result = await work({ query });
        await client.query('RELEASE SAVEPOINT ' + savepoint);
        return result;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT ' + savepoint);
        await client.query('RELEASE SAVEPOINT ' + savepoint);
        throw error;
      }
    },
    async close(): Promise<void> {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
        await pool.end();
      }
    },
  };

  try {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    const serviceUnitId = randomUUID();
    const serviceUnitSessionId = randomUUID();
    const orderId = randomUUID();
    const lineId = randomUUID();
    const stationId = randomUUID();
    const waiterAccountId = randomUUID();
    const kitchenAccountId = randomUUID();
    const now = new Date();

    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'batch-1av-' + tenantId],
    );
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Batch 1A verification outlet'],
    );
    await database.query(
      `INSERT INTO service_units
        (tenant_id, outlet_id, service_unit_id, unit_type, display_name, status)
       VALUES ($1, $2, $3, 'TABLE', 'Verification table', 'ACTIVE')`,
      [tenantId, outletId, serviceUnitId],
    );
    await database.query(
      `INSERT INTO service_unit_sessions
        (tenant_id, outlet_id, service_unit_id, service_unit_session_id, status, opened_at)
       VALUES ($1, $2, $3, $4, 'OPEN', $5)`,
      [tenantId, outletId, serviceUnitId, serviceUnitSessionId, new Date(now.getTime() - 60_000)],
    );

    for (const [accountId, role, suffix] of [
      [waiterAccountId, 'waiter', 'waiter'],
      [kitchenAccountId, 'kitchen', 'kitchen'],
    ] as const) {
      await database.query(
        `INSERT INTO staff_accounts
          (tenant_id, account_id, email_normalized, password_hash)
         VALUES ($1, $2, $3, 'integration-test-hash')`,
        [tenantId, accountId, 'batch-1av-' + suffix + '-' + accountId + '@example.test'],
      );
      await database.query(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')`,
        [tenantId, outletId, accountId, role],
      );
    }

    await database.query(
      `INSERT INTO kitchen_stations (tenant_id, outlet_id, station_id, name)
       VALUES ($1, $2, $3, 'Verification station')`,
      [tenantId, outletId, stationId],
    );

    const scope: OrderScope = {
      tenantId, outletId, serviceUnitId, serviceUnitType: 'TABLE', serviceUnitSessionId,
    };
    const orders = new PostgresOrderRepository(database);
    const kitchens = new PostgresKitchenTicketRepository();

    await orders.createDraft({
      ...scope, orderId, customerInstructions: '', createdAt: new Date(now.getTime() - 60_000),
    });
    const line: OrderLine = {
      lineId, orderId, tenantId, outletId,
      quantity: 1,
      unitPriceMinorUnits: 1250,
      lineTotalMinorUnits: 1250,
      customerInstructions: 'Integration verification',
      snapshot: {
        itemId: randomUUID(),
        stationId,
        itemName: 'Verification item',
        itemDescription: 'Integration test item',
        basePriceMinorUnits: 1250,
        customizations: [],
      },
      status: 'DRAFT',
    };
    const draft = await orders.addLine({
      ...scope, orderId, expectedVersion: 1, line,
    });
    assert.ok(draft);
    const submitted = await orders.submit({
      ...scope, orderId, expectedVersion: draft.version, submittedAt: new Date(),
    });
    assert.ok(submitted);
    assert.equal(submitted.lines[0]?.status, 'SUBMITTED');

    const orderEvent = await database.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events
       WHERE tenant_id = $1 AND outlet_id = $2 AND aggregate_type = 'ORDER'
         AND aggregate_id = $3 AND event_type = 'OrderSubmitted'`,
      [tenantId, outletId, orderId],
    );
    assert.equal(orderEvent.rows.length, 1);

    const tickets = await database.transaction((tx) =>
      kitchens.createFromOrderSubmitted(tx, {
        tenantId, outletId, orderId, payload: orderEvent.rows[0]!.payload,
      }),
    );
    assert.equal(tickets.length, 1);
    const ticketId = tickets[0]!.ticketId;

    const kitchenContext: StaffContext = {
      actorType: 'STAFF',
      accountId: kitchenAccountId,
      tenantId,
      outletId,
      role: 'kitchen',
      permissions: ['ticket:read:station', 'ticket:status:update:station'],
      sessionId: randomUUID(),
      shiftId: null,
      verifiedAt: Date.now(),
      deviceVerification: 'NOT_REQUIRED',
      networkVerification: 'NOT_REQUIRED',
      contextVersion: 1,
    };

    for (const [nextStatus, sequence] of [
      ['IN_PREPARATION', 1],
      ['READY', 2],
    ] as const) {
      await database.transaction((tx) => kitchens.transitionStatus(tx, {
        context: kitchenContext,
        ticketId,
        nextStatus,
        occurredAt: new Date(Date.now() + sequence * 1000).toISOString(),
        authorizeStation: async (_tx, _context, authorizedStationId) =>
          authorizedStationId === stationId,
      }));

      const eventResult = await database.query<{
        event_id: string; tenant_id: string; outlet_id: string;
        aggregate_type: string; aggregate_id: string; aggregate_sequence: number;
        event_type: string; payload: Record<string, unknown>;
      }>(
        `SELECT event_id, tenant_id, outlet_id, aggregate_type, aggregate_id,
                aggregate_sequence::int AS aggregate_sequence, event_type, payload
         FROM outbox_events
         WHERE tenant_id = $1 AND outlet_id = $2
           AND aggregate_type = 'KITCHEN_TICKET' AND aggregate_id = $3
           AND aggregate_sequence = $4`,
        [tenantId, outletId, ticketId, sequence],
      );
      assert.equal(eventResult.rows.length, 1);
      const row = eventResult.rows[0]!;
      const event = {
        eventId: row.event_id,
        tenantId: row.tenant_id,
        outletId: row.outlet_id,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        aggregateSequence: row.aggregate_sequence,
        eventType: row.event_type,
        payload: row.payload,
      } as OutboxEvent;
      const orderingConsumer = new OrderingTicketStatusConsumer(
        new PostgresConsumerEventRepository(database),
      );
      assert.deepEqual(await orderingConsumer.process(event), {
        status: 'PROCESSED',
        sequence,
      });
    }

    const readyLine = await database.query<{ status: string }>(
      `SELECT status FROM order_lines
       WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND line_id = $4`,
      [tenantId, outletId, orderId, lineId],
    );
    assert.equal(readyLine.rowCount, 1);
    assert.equal(readyLine.rows[0]?.status, 'READY');

    const waiterContext: StaffContext = {
      actorType: 'STAFF',
      accountId: waiterAccountId,
      tenantId,
      outletId,
      role: 'waiter',
      permissions: ['line:serve'],
      sessionId: randomUUID(),
      shiftId: null,
      verifiedAt: Date.now(),
      deviceVerification: 'NOT_REQUIRED',
      networkVerification: 'NOT_REQUIRED',
      contextVersion: 1,
    };

    await assert.rejects(
      orders.serveLine({
        context: waiterContext,
        orderId,
        lineId,
        clientRequestId: randomUUID(),
        servedAt: new Date(),
        authorizeScope: async () => false,
      }),
      (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN',
    );

    const served = await orders.serveLine({
      context: waiterContext,
      orderId,
      lineId,
      clientRequestId: randomUUID(),
      servedAt: new Date(),
      authorizeScope: async (context, authorizedServiceUnitId, transaction) => {
        if (authorizedServiceUnitId !== serviceUnitId) return false;
        const membership = await (transaction as SqlExecutor).query(
          `SELECT 1 FROM staff_outlet_memberships
           WHERE tenant_id = $1 AND outlet_id = $2 AND account_id = $3
             AND role = 'waiter' AND status = 'ACTIVE'`,
          [context.tenantId, context.outletId, context.accountId],
        );
        return membership.rowCount === 1;
      },
    });
    assert.equal(served?.lines[0]?.status, 'SERVED');

    const audit = await database.query<{
      actor_account_id: string; actor_role: string;
      previous_state: string; new_state: string;
    }>(
      `SELECT actor_account_id, actor_role, previous_state, new_state
       FROM order_line_serving_audit
       WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND line_id = $4`,
      [tenantId, outletId, orderId, lineId],
    );
    assert.equal(audit.rows.length, 1);
    assert.deepEqual(audit.rows[0], {
      actor_account_id: waiterAccountId,
      actor_role: 'waiter',
      previous_state: 'READY',
      new_state: 'SERVED',
    });

    await assert.rejects(
      database.transaction((tx) => tx.query(
        `UPDATE order_line_serving_audit SET actor_role = 'manager'
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND line_id = $4`,
        [tenantId, outletId, orderId, lineId],
      )),
      (error: unknown) => (error as { code?: string }).code === '55000',
    );
    await assert.rejects(
      database.transaction((tx) => tx.query(
        `DELETE FROM order_line_serving_audit
         WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND line_id = $4`,
        [tenantId, outletId, orderId, lineId],
      )),
      (error: unknown) => (error as { code?: string }).code === '55000',
    );
    await assert.rejects(
      database.transaction((tx) => tx.query('TRUNCATE order_line_serving_audit')),
      (error: unknown) => (error as { code?: string }).code === '55000',
    );
    await assert.rejects(
      database.transaction((tx) => tx.query(
        `INSERT INTO order_line_serving_audit (
           tenant_id, outlet_id, service_unit_id, order_id, line_id,
           actor_account_id, actor_role, previous_state, new_state,
           occurred_at, client_request_id
         ) VALUES ($1, $2, $3, $4, $5, $6, 'waiter', 'READY', 'SERVED', now(), $7)`,
        [tenantId, outletId, serviceUnitId, orderId, lineId, waiterAccountId, randomUUID()],
      )),
      (error: unknown) => (error as { code?: string }).code === '23505',
    );

    const repeatedServe = await orders.serveLine({
      context: waiterContext,
      orderId,
      lineId,
      clientRequestId: randomUUID(),
      servedAt: new Date(),
      authorizeScope: async () => true,
    });
    assert.equal(repeatedServe?.lines[0]?.status, 'SERVED');
    const auditCount = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM order_line_serving_audit
       WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3 AND line_id = $4`,
      [tenantId, outletId, orderId, lineId],
    );
    assert.equal(auditCount.rows[0]?.count, '1');
  } finally {
    try {
      await database.close();
    } catch {
      client.release();
      await pool.end();
      throw new Error('Failed to roll back the Batch 1A verification transaction.');
    }
  }
});
