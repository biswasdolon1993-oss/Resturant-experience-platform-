import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type { ConsumerProcessResult } from './consumer-event-repository.ts';
import { KitchenOrderSubmittedConsumer } from './kitchen-order-submitted-consumer.ts';
import type { OutboxEvent } from './outbox-repository.ts';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] } as QueryResult<R>;
}

const payload = Object.freeze({ schemaVersion: 1, orderId: 'order-a', lines: [] });
const envelope = (overrides: Record<string, unknown> = {}): OutboxEvent => ({
  eventId: 'event-a',
  tenantId: 'tenant-a',
  outletId: 'outlet-a',
  aggregateType: 'ORDER',
  aggregateId: 'order-a',
  aggregateSequence: 1,
  eventType: 'OrderSubmitted',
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

test('dispatches OrderSubmitted through the kitchen consumer in the consumer transaction', async () => {
  let captured: {
    consumerName: string;
    event: Record<string, unknown>;
    handle: (transaction: SqlExecutor) => Promise<void>;
  } | undefined;
  const consumerEvents = {
    process: async (input: typeof captured & NonNullable<unknown>) => {
      captured = input as NonNullable<typeof captured>;
      return { status: 'PROCESSED', sequence: 1 } as const;
    },
  };
  const transactionCalls: string[] = [];
  const transaction: SqlExecutor = {
    query: async (sql) => {
      transactionCalls.push(sql);
      return result();
    },
  };
  let kitchenCall: { transaction: SqlExecutor; input: Record<string, unknown> } | undefined;
  const kitchenTickets = {
    createFromOrderSubmitted: async (tx: SqlExecutor, input: Record<string, unknown>) => {
      kitchenCall = { transaction: tx, input };
      await tx.query('INSERT INTO kitchen_tickets (ticket_id) VALUES ($1)', ['ticket-a']);
      return [];
    },
  };

  const consumer = new KitchenOrderSubmittedConsumer(
    consumerEvents as never,
    kitchenTickets as never,
  );
  const outcome = await consumer.process(envelope());

  assert.deepEqual(outcome, { status: 'PROCESSED', sequence: 1 });
  assert.equal(captured?.consumerName, 'kitchen');
  assert.deepEqual(captured?.event, {
    eventId: 'event-a',
    tenantId: 'tenant-a',
    outletId: 'outlet-a',
    aggregateType: 'ORDER',
    aggregateId: 'order-a',
    aggregateSequence: 1,
  });
  assert.ok(captured);
  await captured.handle(transaction);
  assert.equal(kitchenCall?.transaction, transaction);
  assert.deepEqual(kitchenCall?.input, {
    tenantId: 'tenant-a',
    outletId: 'outlet-a',
    orderId: 'order-a',
    payload,
  });
  assert.deepEqual(transactionCalls, ['INSERT INTO kitchen_tickets (ticket_id) VALUES ($1)']);
});

test('returns duplicate and sequence-mismatch outcomes without running kitchen writes', async () => {
  let handlerCalls = 0;
  const outcomes: ConsumerProcessResult[] = [
    { status: 'DUPLICATE', sequence: 1 },
    { status: 'SEQUENCE_MISMATCH', expectedSequence: 2, receivedSequence: 3 },
  ];
  const consumerEvents = {
    process: async () => outcomes.shift()!,
  };
  const kitchenTickets = {
    createFromOrderSubmitted: async () => { handlerCalls += 1; },
  };
  const consumer = new KitchenOrderSubmittedConsumer(consumerEvents as never, kitchenTickets as never);

  assert.deepEqual(await consumer.process(envelope()), { status: 'DUPLICATE', sequence: 1 });
  assert.deepEqual(await consumer.process(envelope({ aggregateSequence: 3 })), {
    status: 'SEQUENCE_MISMATCH', expectedSequence: 2, receivedSequence: 3,
  });
  assert.equal(handlerCalls, 0);
});

test('rejects unsupported aggregate and event types before consumer processing', async () => {
  let processCalls = 0;
  const consumerEvents = { process: async () => { processCalls += 1; } };
  const kitchenTickets = { createFromOrderSubmitted: async () => {} };
  const consumer = new KitchenOrderSubmittedConsumer(consumerEvents as never, kitchenTickets as never);

  await assert.rejects(
    consumer.process(envelope({ aggregateType: 'CUSTOMER' })),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  await assert.rejects(
    consumer.process(envelope({ eventType: 'OrderCancelled' })),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(processCalls, 0);
});

test('propagates kitchen persistence failures so consumer transaction can roll back', async () => {
  const failure = new Error('ticket insert failed');
  let captured: { handle: (transaction: SqlExecutor) => Promise<void> } | undefined;
  const consumerEvents = {
    process: async (input: NonNullable<typeof captured>) => {
      captured = input;
      return { status: 'PROCESSED', sequence: 1 } as const;
    },
  };
  const kitchenTickets = {
    createFromOrderSubmitted: async () => { throw failure; },
  };
  const consumer = new KitchenOrderSubmittedConsumer(consumerEvents as never, kitchenTickets as never);
  await consumer.process(envelope());
  assert.ok(captured);
  await assert.rejects(captured.handle({ query: async () => result() }), (error) => error === failure);
});
