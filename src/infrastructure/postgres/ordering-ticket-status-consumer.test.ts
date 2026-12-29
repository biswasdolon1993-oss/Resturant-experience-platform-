import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import type { ConsumerProcessResult } from './consumer-event-repository.ts';
import { OrderingTicketStatusConsumer } from './ordering-ticket-status-consumer.ts';
import type { OutboxEvent } from './outbox-repository.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'UPDATE', rowCount: rows.length, oid: 0, fields: [] } as QueryResult<R>;
}

const payload = {
  schemaVersion: 1,
  ticketId: '44444444-4444-4444-8444-444444444444',
  orderId: '22222222-2222-4222-8222-222222222222',
  stationId: '33333333-3333-4333-8333-333333333333',
  status: 'IN_PREPARATION',
  occurredAt: '2026-12-29T10:00:00.000Z',
  lineIds: ['44444444-4444-4444-8444-444444444444'],
};

const envelope = (overrides: Record<string, unknown> = {}): OutboxEvent => ({
  eventId: 'event-a',
  tenantId: 'tenant-a',
  outletId: 'outlet-a',
  aggregateType: 'KITCHEN_TICKET',
  aggregateId: '44444444-4444-4444-8444-444444444444',
  aggregateSequence: 1,
  eventType: 'TicketStatusChanged',
  payload,
  status: 'PENDING',
  attemptCount: 1,
  nextAttemptAt: new Date('2026-12-29T10:00:00.000Z'),
  createdAt: new Date('2026-12-29T10:00:00.000Z'),
  lastAttemptAt: null,
  firstFailedAt: null,
  deliveredAt: null,
  lastErrorCode: null,
  claimToken: 'claim-a',
  claimExpiresAt: new Date('2026-12-29T10:01:00.000Z'),
  rowVersion: 1,
  ...overrides,
}) as OutboxEvent;

test('applies kitchen progress and parent order version in the consumer transaction', async () => {
  let captured: { handle: (transaction: SqlExecutor) => Promise<void> } | undefined;
  const consumerEvents = {
    process: async (input: { handle: (transaction: SqlExecutor) => Promise<void> }) => {
      captured = input;
      return { status: 'PROCESSED', sequence: 1 } as const;
    },
  };
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const transaction: SqlExecutor = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      return result([{ line_id: payload.lineIds[0] } as QueryResultRow]);
    },
  };
  const consumer = new OrderingTicketStatusConsumer(consumerEvents as never);
  assert.deepEqual(await consumer.process(envelope()), { status: 'PROCESSED', sequence: 1 });
  assert.ok(captured);
  await captured.handle(transaction);
  assert.match(calls[0].sql, /UPDATE order_lines/);
  assert.deepEqual(calls[0].values, [
    'tenant-a', 'outlet-a', '22222222-2222-4222-8222-222222222222', payload.lineIds, 'SUBMITTED', 'IN_PREPARATION',
  ]);
  assert.match(calls[1].sql, /UPDATE customer_orders/);
});

test('rolls back when any linked order line is not in the expected prior state', async () => {
  let captured: { handle: (transaction: SqlExecutor) => Promise<void> } | undefined;
  const consumerEvents = {
    process: async (input: { handle: (transaction: SqlExecutor) => Promise<void> }) => {
      captured = input;
      return { status: 'PROCESSED', sequence: 1 } as const;
    },
  };
  let calls = 0;
  const transaction: SqlExecutor = {
    query: async () => {
      calls += 1;
      return result();
    },
  };
  const consumer = new OrderingTicketStatusConsumer(consumerEvents as never);
  await consumer.process(envelope());
  assert.ok(captured);
  await assert.rejects(
    captured.handle(transaction),
    (error) => error instanceof ApplicationError && error.code === 'CONFLICT_STATE',
  );
  assert.equal(calls, 1);
});

test('rejects the wrong aggregate or event type before consumer processing', async () => {
  let processCalls = 0;
  const consumer = new OrderingTicketStatusConsumer({
    process: async () => { processCalls += 1; return { status: 'PROCESSED', sequence: 1 }; },
  } as never);
  await assert.rejects(
    consumer.process(envelope({ aggregateType: 'ORDER' })),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(processCalls, 0);
});

test('requires READY events to use aggregate sequence two and transition from IN_PREPARATION', async () => {
  let captured: { handle: (transaction: SqlExecutor) => Promise<void> } | undefined;
  const consumerEvents = {
    process: async (input: { handle: (transaction: SqlExecutor) => Promise<void> }) => {
      captured = input;
      return { status: 'PROCESSED', sequence: 2 } as const;
    },
  };
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const transaction: SqlExecutor = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      return result([{ line_id: payload.lineIds[0] } as QueryResultRow]);
    },
  };
  const consumer = new OrderingTicketStatusConsumer(consumerEvents as never);
  const readyPayload = { ...payload, status: 'READY' };
  await consumer.process(envelope({ aggregateSequence: 2, payload: readyPayload }));
  assert.ok(captured);
  await captured.handle(transaction);
  assert.equal(calls[0].values[4], 'IN_PREPARATION');
  assert.equal(calls[0].values[5], 'READY');
});

test('rejects a ticket status that does not match its aggregate sequence', async () => {
  let processCalls = 0;
  const consumer = new OrderingTicketStatusConsumer({
    process: async () => { processCalls += 1; return { status: 'PROCESSED', sequence: 2 }; },
  } as never);
  await assert.rejects(
    consumer.process(envelope({ aggregateSequence: 2 })),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(processCalls, 0);
});
