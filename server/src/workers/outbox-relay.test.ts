import test from 'node:test';
import assert from 'node:assert/strict';
import { OutboxRelay } from './outbox-relay.ts';
import type { OutboxEvent } from '../../../src/infrastructure/postgres/outbox-repository.ts';

function event(overrides: Partial<OutboxEvent> = {}): OutboxEvent {
  const now = new Date('2026-12-31T06:00:00.000Z');
  return {
    eventId: 'event-1', tenantId: 'tenant-1', outletId: 'outlet-1',
    aggregateType: 'ORDER', aggregateId: 'order-1', aggregateSequence: 1,
    eventType: 'OrderSubmitted', payload: { orderId: 'order-1' },
    status: 'PENDING', attemptCount: 1, nextAttemptAt: now, createdAt: now,
    lastAttemptAt: now, firstFailedAt: null, deliveredAt: null,
    lastErrorCode: null, claimToken: 'claim-1',
    claimExpiresAt: new Date(now.getTime() + 30_000), rowVersion: 2,
    ...overrides,
  };
}

function setup(input: {
  events?: OutboxEvent[];
  kitchenResult?: unknown;
  orderingResult?: unknown;
  kitchenError?: Error;
}) {
  const calls: string[] = [];
  const records: unknown[] = [];
  const outbox = {
    claimDue: async () => input.events ?? [],
    markDelivered: async () => true,
    recordFailure: async (value: unknown) => { records.push(value); return true; },
  };
  const kitchen = {
    process: async () => {
      calls.push('kitchen');
      if (input.kitchenError) throw input.kitchenError;
      return input.kitchenResult ?? { status: 'PROCESSED', sequence: 1 };
    },
  };
  const ordering = {
    process: async () => {
      calls.push('ordering');
      return input.orderingResult ?? { status: 'PROCESSED', sequence: 1 };
    },
  };
  return {
    relay: new OutboxRelay({ outbox: outbox as never, kitchen: kitchen as never, ordering: ordering as never }),
    calls, records,
  };
}

test('dispatches submitted orders to kitchen and marks successful delivery', async () => {
  const { relay, calls } = setup({ events: [event()] });
  assert.deepEqual(await relay.runOnce(), { claimed: 1, delivered: 1, failed: 0, leaseLost: 0 });
  assert.deepEqual(calls, ['kitchen']);
});

test('dispatches kitchen ticket status events to ordering', async () => {
  const { relay, calls } = setup({
    events: [event({ aggregateType: 'KITCHEN_TICKET', aggregateId: 'ticket-1', eventType: 'TicketStatusChanged' })],
  });
  assert.deepEqual(await relay.runOnce(), { claimed: 1, delivered: 1, failed: 0, leaseLost: 0 });
  assert.deepEqual(calls, ['ordering']);
});

test('records retryable consumer failures with bounded exponential backoff', async () => {
  const { relay, records } = setup({ events: [event({ attemptCount: 2 })], kitchenError: new Error('temporary') });
  assert.deepEqual(await relay.runOnce(), { claimed: 1, delivered: 0, failed: 1, leaseLost: 0 });
  assert.equal(records.length, 1);
  assert.equal((records[0] as { errorCode: string }).errorCode, 'CONSUMER_PROCESSING_FAILED');
  const retryAt = (records[0] as { retryAt: Date }).retryAt;
  assert.ok(retryAt instanceof Date);
  assert.ok(retryAt.getTime() > Date.now());
});

test('marks unsupported events as terminal failures', async () => {
  const { relay, records, calls } = setup({ events: [event({ eventType: 'UnregisteredEvent' })] });
  assert.deepEqual(await relay.runOnce(), { claimed: 1, delivered: 0, failed: 1, leaseLost: 0 });
  assert.deepEqual(calls, []);
  assert.equal((records[0] as { retryAt: unknown }).retryAt, null);
  assert.equal((records[0] as { errorCode: string }).errorCode, 'UNSUPPORTED_EVENT_TYPE');
});

test('treats consumer sequence mismatch as a retryable failure', async () => {
  const { relay, records } = setup({
    events: [event()], kitchenResult: { status: 'SEQUENCE_MISMATCH', expectedSequence: 1, receivedSequence: 2 },
  });
  assert.deepEqual(await relay.runOnce(), { claimed: 1, delivered: 0, failed: 1, leaseLost: 0 });
  assert.equal((records[0] as { retryAt: unknown }).retryAt instanceof Date, true);
});

test('does not report a delivery when the lease was lost', async () => {
  const { relay } = setup({ events: [event()] });
  // The repository fake is replaced with a stale-lease result.
  (relay as unknown as { outbox: { markDelivered: () => Promise<boolean> } }).outbox.markDelivered = async () => false;
  assert.deepEqual(await relay.runOnce(), { claimed: 1, delivered: 0, failed: 0, leaseLost: 1 });
});
