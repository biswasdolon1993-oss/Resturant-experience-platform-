import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError } from '../errors.ts';
import { createTicketStatusChangedEvent } from './ticket-status-changed.ts';

const valid = {
  schemaVersion: 1,
  ticketId: 'ticket-a',
  orderId: 'order-a',
  stationId: 'station-a',
  status: 'IN_PREPARATION',
  occurredAt: '2026-12-29T10:00:00.000Z',
  lineIds: ['line-a', 'line-b'],
};

test('creates an immutable ticket status event', () => {
  const event = createTicketStatusChangedEvent(valid);
  assert.equal(event.status, 'IN_PREPARATION');
  assert.deepEqual(event.lineIds, ['line-a', 'line-b']);
  assert.ok(Object.isFrozen(event));
  assert.ok(Object.isFrozen(event.lineIds));
});

test('rejects unsupported statuses, malformed timestamps and duplicate lines', () => {
  for (const input of [
    { ...valid, status: 'CANCELLED' },
    { ...valid, occurredAt: 'not-a-date' },
    { ...valid, lineIds: ['line-a', 'line-a'] },
    { ...valid, lineIds: [] },
  ]) {
    assert.throws(() => createTicketStatusChangedEvent(input),
      (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');
  }
});
