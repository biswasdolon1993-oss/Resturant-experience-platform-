import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresKitchenTicketRepository } from './kitchen-ticket-repository.ts';
import type { StaffContext } from '../../shared-kernel/request-context.ts';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'UPDATE', rowCount: rows.length, oid: 0, fields: [] } as QueryResult<R>;
}

const context: StaffContext = {
  actorType: 'STAFF',
  accountId: 'staff-a',
  tenantId: 'tenant-a',
  outletId: 'outlet-a',
  role: 'kitchen',
  permissions: ['ticket:read:station', 'ticket:status:update:station'],
  sessionId: 'session-a',
  shiftId: 'shift-a',
  verifiedAt: Date.now(),
  deviceVerification: 'VERIFIED',
  networkVerification: 'NOT_REQUIRED',
  contextVersion: 1,
};

function executor(initialStatus = 'QUEUED') {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const tx: SqlExecutor = {
    query: async (sql, values = []) => {
      calls.push({ sql, values });
      if (/FROM kitchen_tickets/.test(sql)) {
        return result([{
          ticket_id: '11111111-1111-4111-8111-111111111111', order_id: '22222222-2222-4222-8222-222222222222', station_id: '33333333-3333-4333-8333-333333333333',
          status: initialStatus,
          queued_at: new Date('2026-12-29T09:00:00.000Z'),
          started_at: initialStatus === 'IN_PREPARATION' ? new Date('2026-12-29T09:01:00.000Z') : null,
          ready_at: null, cancelled_at: null,
          created_at: new Date('2026-12-29T09:00:00.000Z'),
          updated_at: initialStatus === 'IN_PREPARATION'
            ? new Date('2026-12-29T09:01:00.000Z')
            : new Date('2026-12-29T09:00:00.000Z'),
        } as QueryResultRow]);
      }
      if (/FROM kitchen_ticket_items/.test(sql)) {
        return result([{ line_id: '44444444-4444-4444-8444-444444444444' } as QueryResultRow]);
      }
      if (/UPDATE kitchen_tickets/.test(sql)) return result([{ ticket_id: '44444444-4444-4444-8444-444444444444' } as QueryResultRow]);
      if (/INSERT INTO outbox_events/.test(sql)) return result([{ event_id: 'event-a' } as QueryResultRow]);
      return result();
    },
  };
  return { tx, calls };
}

test('persists IN_PREPARATION and appends sequence-one event in the same transaction', async () => {
  const { tx, calls } = executor();
  const repository = new PostgresKitchenTicketRepository();
  const ticket = await repository.transitionStatus(tx, {
    context,
    ticketId: '11111111-1111-4111-8111-111111111111',
    nextStatus: 'IN_PREPARATION',
    occurredAt: '2026-12-29T09:01:00.000Z',
    authorizeStation: async (_transaction, _context, stationId) => stationId === '33333333-3333-4333-8333-333333333333',
  });
  assert.equal(ticket.status, 'IN_PREPARATION');
  const outbox = calls.find((call) => /INSERT INTO outbox_events/.test(call.sql));
  assert.ok(outbox);
  assert.equal(outbox.values[3], 1);
  const payload = JSON.parse(String(outbox.values[4])) as Record<string, unknown>;
  assert.equal(payload.status, 'IN_PREPARATION');
  assert.deepEqual(payload.lineIds, ['44444444-4444-4444-8444-444444444444']);
});

test('persists READY as sequence two after IN_PREPARATION', async () => {
  const { tx, calls } = executor('IN_PREPARATION');
  const repository = new PostgresKitchenTicketRepository();
  const ticket = await repository.transitionStatus(tx, {
    context,
    ticketId: '11111111-1111-4111-8111-111111111111',
    nextStatus: 'READY',
    occurredAt: '2026-12-29T09:02:00.000Z',
    authorizeStation: async () => true,
  });
  assert.equal(ticket.status, 'READY');
  const outbox = calls.find((call) => /INSERT INTO outbox_events/.test(call.sql));
  assert.ok(outbox);
  assert.equal(outbox.values[3], 2);
});

test('denies a kitchen transition when station scope is not verified', async () => {
  const { tx, calls } = executor();
  const repository = new PostgresKitchenTicketRepository();
  await assert.rejects(
    repository.transitionStatus(tx, {
      context,
      ticketId: '11111111-1111-4111-8111-111111111111',
      nextStatus: 'IN_PREPARATION',
      occurredAt: '2026-12-29T09:01:00.000Z',
      authorizeStation: async () => false,
    }),
    (error) => error instanceof ApplicationError && error.code === 'FORBIDDEN',
  );
  assert.equal(calls.some((call) => /UPDATE kitchen_tickets/.test(call.sql)), false);
});

test('denies actors without kitchen status permission', async () => {
  const { tx, calls } = executor();
  const repository = new PostgresKitchenTicketRepository();
  await assert.rejects(
    repository.transitionStatus(tx, {
      context: { ...context, permissions: [] },
      ticketId: '11111111-1111-4111-8111-111111111111',
      nextStatus: 'IN_PREPARATION',
      occurredAt: '2026-12-29T09:01:00.000Z',
      authorizeStation: async () => true,
    }),
    (error) => error instanceof ApplicationError && error.code === 'FORBIDDEN',
  );
  assert.equal(calls.length, 0);
});
