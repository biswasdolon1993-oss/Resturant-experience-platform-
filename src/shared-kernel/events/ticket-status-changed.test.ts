import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError } from '../errors.ts';
import { createTicketStatusChangedEvent } from './ticket-status-changed.ts';

const valid = {
  schemaVersion: 1,
  ticketId: '11111111-1111-4111-8111-111111111111',
  orderId: '22222222-2222-4222-8222-222222222222',
  stationId: '33333333-3333-4333-8333-333333333333',
  status: 'IN_PREPARATION',
  occurredAt: '2026-12-29T10:00:00.000Z',
  lineIds: ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555'],
};

test('creates an immutable ticket status event', () => {
  const event = createTicketStatusChangedEvent(valid);
  assert.equal(event.status, 'IN_PREPARATION');
  assert.deepEqual(event.lineIds, ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555']);
  assert.ok(Object.isFrozen(event));
  assert.ok(Object.isFrozen(event.lineIds));
});

test('rejects unsupported statuses, malformed timestamps and duplicate lines', () => {
  for (const input of [
    { ...valid, status: 'CANCELLED' },
    { ...valid, occurredAt: 'not-a-date' },
    { ...valid, lineIds: ['44444444-4444-4444-8444-444444444444', '44444444-4444-4444-8444-444444444444'] },
    { ...valid, lineIds: [] },
  ]) {
    assert.throws(() => createTicketStatusChangedEvent(input),
      (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');
  }
});
