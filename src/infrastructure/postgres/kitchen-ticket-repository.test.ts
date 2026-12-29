import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresKitchenTicketRepository } from './kitchen-ticket-repository.ts';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'INSERT', rowCount: rows.length, oid: 0, fields: [] } as QueryResult<R>;
}

class RecordingTransaction implements SqlExecutor {
  readonly statements: Array<{ sql: string; values: readonly unknown[] }> = [];
  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string, values: readonly unknown[] = [],
  ): Promise<QueryResult<R>> {
    this.statements.push({ sql, values });
    return result<R>();
  }
}

const tenantId = '10000000-0000-4000-8000-000000000001';
const outletId = '20000000-0000-4000-8000-000000000002';
const orderId = '30000000-0000-4000-8000-000000000003';
const hotStationId = '40000000-0000-4000-8000-000000000004';
const coldStationId = '50000000-0000-4000-8000-000000000005';
const submittedAt = '2026-12-29T09:00:00.000Z';

function line(lineId: string, stationId: string, itemId: string, name: string) {
  return {
    lineId, stationId, quantity: 2, unitPriceMinorUnits: 1000,
    lineTotalMinorUnits: 2000, customerInstructions: 'No garnish',
    snapshot: {
      itemId, itemName: name, itemDescription: '', basePriceMinorUnits: 1000,
      customizations: [],
    },
  };
}

function payload() {
  return {
    schemaVersion: 1, orderId,
    serviceUnitId: '60000000-0000-4000-8000-000000000006',
    serviceUnitSessionId: '70000000-0000-4000-8000-000000000007',
    submittedAt, customerInstructions: '',
    lines: [
      line('80000000-0000-4000-8000-000000000008', hotStationId,
        '90000000-0000-4000-8000-000000000009', 'Hot meal'),
      line('a0000000-0000-4000-8000-00000000000a', coldStationId,
        'b0000000-0000-4000-8000-00000000000b', 'Cold drink'),
      line('c0000000-0000-4000-8000-00000000000c', hotStationId,
        'd0000000-0000-4000-8000-00000000000d', 'Side dish'),
    ],
  };
}

test('groups submitted lines by primary station and persists immutable ticket snapshots', async () => {
  const transaction = new RecordingTransaction();
  const tickets = await new PostgresKitchenTicketRepository().createFromOrderSubmitted(
    transaction, { tenantId, outletId, orderId, payload: payload() },
  );

  assert.equal(tickets.length, 2);
  assert.deepEqual(tickets.map((ticket) => ticket.stationId), [hotStationId, coldStationId]);
  assert.equal(tickets[0]?.items.length, 2);
  assert.equal(tickets[1]?.items.length, 1);
  assert.equal(tickets[0]?.status, 'QUEUED');
  assert.equal(tickets[0]?.createdAt, submittedAt);
  assert.equal(transaction.statements.length, 5);

  const ticketInserts = transaction.statements.filter((entry) =>
    entry.sql.includes('INSERT INTO kitchen_tickets'));
  const itemInserts = transaction.statements.filter((entry) =>
    entry.sql.includes('INSERT INTO kitchen_ticket_items'));
  assert.equal(ticketInserts.length, 2);
  assert.equal(itemInserts.length, 3);
  assert.equal(ticketInserts[0]?.values[0], tenantId);
  assert.equal(ticketInserts[0]?.values[1], outletId);
  assert.equal(ticketInserts[0]?.values[3], orderId);
  assert.equal(ticketInserts[0]?.values[4], hotStationId);
  assert.equal(itemInserts[0]?.values[5], '80000000-0000-4000-8000-000000000008');
  assert.deepEqual(JSON.parse(String(itemInserts[0]?.values[10])), {
    itemId: '90000000-0000-4000-8000-000000000009',
    itemName: 'Hot meal', itemDescription: '', basePriceMinorUnits: 1000,
    customizations: [],
  });
  assert.ok(tickets.every((ticket) => Object.isFrozen(ticket)));
});

test('keeps persistence inside the supplied transaction executor', async () => {
  const transaction = new RecordingTransaction();
  await new PostgresKitchenTicketRepository().createFromOrderSubmitted(
    transaction, { tenantId, outletId, orderId, payload: payload() },
  );
  assert.equal(transaction.statements.every((entry) =>
    /INSERT INTO kitchen_(tickets|ticket_items)/.test(entry.sql)), true);
});

test('rejects an event whose order ID differs from its aggregate before writing', async () => {
  const transaction = new RecordingTransaction();
  await assert.rejects(
    new PostgresKitchenTicketRepository().createFromOrderSubmitted(
      transaction, {
        tenantId, outletId, orderId,
        payload: { ...payload(), orderId: 'e0000000-0000-4000-8000-00000000000e' },
      },
    ),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(transaction.statements.length, 0);
});

test('rejects invalid tenant or outlet UUIDs before writing', async () => {
  const transaction = new RecordingTransaction();
  await assert.rejects(
    new PostgresKitchenTicketRepository().createFromOrderSubmitted(
      transaction, { tenantId: 'not-a-uuid', outletId, orderId, payload: payload() },
    ),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(transaction.statements.length, 0);
});

test('rejects a malformed submitted event before writing', async () => {
  const transaction = new RecordingTransaction();
  const invalid = payload();
  invalid.lines[0]!.quantity = 0;
  await assert.rejects(
    new PostgresKitchenTicketRepository().createFromOrderSubmitted(
      transaction, { tenantId, outletId, orderId, payload: invalid },
    ),
    (error) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(transaction.statements.length, 0);
});
