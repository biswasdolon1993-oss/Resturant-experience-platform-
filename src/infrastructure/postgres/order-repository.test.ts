import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresOrderRepository } from './order-repository.ts';
import type { OrderLine, OrderScope } from '../../ordering/ordering.ts';

const scope: OrderScope = {
  tenantId: 'tenant-a', outletId: 'outlet-a', serviceUnitId: 'table-a',
  serviceUnitType: 'TABLE', serviceUnitSessionId: 'session-a',
};
const createdAt = new Date('2026-12-01T10:00:00.000Z');
const snapshot = {
  itemId: 'item-a', stationId: 'station-hot', itemName: 'Paneer bowl', itemDescription: 'House bowl',
  basePriceMinorUnits: 18000,
  customizations: [{
    groupId: 'portion', groupName: 'Portion', optionIds: ['full'],
    optionNames: ['Full'], priceDeltaMinorUnits: 1200,
  }],
};
const line: OrderLine = {
  lineId: 'line-a', orderId: 'order-a', tenantId: 'tenant-a', outletId: 'outlet-a',
  quantity: 2, unitPriceMinorUnits: 19200, lineTotalMinorUnits: 38400,
  customerInstructions: 'Sauce on side', snapshot, status: 'DRAFT',
};
function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    tenant_id: 'tenant-a', outlet_id: 'outlet-a', order_id: 'order-a',
    service_unit_id: 'table-a', service_unit_session_id: 'session-a',
    status: 'DRAFT', version: '1', subtotal_minor_units: '0',
    customer_instructions: '', created_at: createdAt, updated_at: createdAt,
    submitted_at: null, ...overrides,
  } as unknown as QueryResultRow;
}
function lineRow(overrides: Record<string, unknown> = {}) {
  return {
    tenant_id: 'tenant-a', outlet_id: 'outlet-a', order_id: 'order-a', line_id: 'line-a',
    quantity: 2, unit_price_minor_units: '19200', line_total_minor_units: '38400',
    customer_instructions: 'Sauce on side', item_snapshot: snapshot, status: 'DRAFT',
    created_at: createdAt, ...overrides,
  } as unknown as QueryResultRow;
}
function outboxRow(payload: Record<string, unknown>) {
  return {
    event_id: 'event-a', tenant_id: 'tenant-a', outlet_id: 'outlet-a',
    aggregate_type: 'ORDER', aggregate_id: 'order-a', aggregate_sequence: '1',
    event_type: 'OrderSubmitted', payload, status: 'PENDING', attempt_count: '0',
    next_attempt_at: createdAt, created_at: createdAt, last_attempt_at: null,
    first_failed_at: null, delivered_at: null, last_error_code: null,
    claim_token: null, claim_expires_at: null, row_version: '1',
  } as unknown as QueryResultRow;
}
function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] } as QueryResult<R>;
}
type Handler = (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow> | Promise<QueryResult<QueryResultRow>>;
class FakeDatabase implements Database {
  readonly calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  readonly transactionCalls: Array<{ sql: string; values: readonly unknown[] }> = [];
  handler: Handler = () => result();
  transactionHandler: Handler = this.handler;
  failTransaction = false;
  async query<R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    return await this.handler(sql, values) as QueryResult<R>;
  }
  async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
    const tx: SqlExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) => {
        this.transactionCalls.push({ sql, values });
        if (this.failTransaction) throw new Error('simulated database failure');
        return await this.transactionHandler(sql, values) as QueryResult<R>;
      },
    };
    return work(tx);
  }
  async close(): Promise<void> {}
}
function repository(db: FakeDatabase): PostgresOrderRepository { return new PostgresOrderRepository(db); }
function route(handler: Handler): FakeDatabase {
  const db = new FakeDatabase();
  db.transactionHandler = handler;
  db.handler = handler;
  return db;
}
function assertApplicationError(error: unknown, code: string): boolean {
  assert.ok(error instanceof ApplicationError);
  assert.equal(error.code, code);
  return true;
}

test('createDraft requires the exact guest session to be OPEN before inserting', async () => {
  const db = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/INSERT INTO customer_orders/.test(sql)) return result([orderRow()]);
    return result();
  });
  const created = await repository(db).createDraft({
    ...scope, orderId: 'order-a', customerInstructions: '', createdAt,
  });
  assert.equal(created.status, 'DRAFT');
  assert.equal(created.serviceUnitSessionId, 'session-a');
  assert.match(db.transactionCalls[0].sql, /status = 'OPEN'[\s\S]*FOR UPDATE/);
  assert.match(db.transactionCalls[1].sql, /INSERT INTO customer_orders/);
  assert.deepEqual(db.transactionCalls[0].values, ['tenant-a', 'outlet-a', 'table-a', 'session-a']);
});

test('createDraft refuses a closed or foreign guest session', async () => {
  const db = route(() => result());
  await assert.rejects(
    repository(db).createDraft({ ...scope, orderId: 'order-a', customerInstructions: '', createdAt }),
    (error) => assertApplicationError(error, 'CONFLICT_STATE'),
  );
  assert.equal(db.transactionCalls.some((call) => /INSERT INTO customer_orders/.test(call.sql)), false);
});

test('findOwn loads only the exact tenant, outlet, table and guest session order', async () => {
  const db = route((sql) => {
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ subtotal_minor_units: '38400' })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow()]);
    return result();
  });
  const found = await repository(db).findOwn({ ...scope, orderId: 'order-a' });
  assert.equal(found?.lines.length, 1);
  assert.equal(found?.subtotalMinorUnits, 38400);
  assert.match(db.transactionCalls[0].sql, /SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/);
  assert.deepEqual(db.transactionCalls[1].values, ['tenant-a', 'outlet-a', 'table-a', 'session-a', 'order-a']);
  assert.match(db.transactionCalls[1].sql, /tenant_id = \$1 AND outlet_id = \$2 AND service_unit_id = \$3/);
  assert.match(db.transactionCalls[2].sql, /FROM order_lines/);
});

test('findOwn returns null for an order outside the supplied scope', async () => {
  const db = route(() => result());
  assert.equal(await repository(db).findOwn({ ...scope, outletId: 'outlet-b', orderId: 'order-a' }), null);
});

test('addLine inserts the line and increments subtotal and version in one transaction', async () => {
  const db = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql) && /FOR UPDATE/.test(sql)) return result([orderRow()]);
    if (/UPDATE customer_orders/.test(sql)) return result([orderRow({ version: '2', subtotal_minor_units: '38400', updated_at: new Date('2026-12-01T10:01:00Z') })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow()]);
    return result();
  });
  const updated = await repository(db).addLine({
    ...scope, orderId: 'order-a', expectedVersion: 1, line,
  });
  assert.equal(updated?.subtotalMinorUnits, 38400);
  assert.equal(updated?.version, 2);
  assert.equal(db.transactionCalls.length, 5);
  assert.match(db.transactionCalls[1].sql, /FOR UPDATE/);
  assert.match(db.transactionCalls[2].sql, /INSERT INTO order_lines/);
  assert.match(db.transactionCalls[3].sql, /version = version \+ 1/);
  assert.deepEqual(db.transactionCalls[2].values.slice(0, 8), [
    'tenant-a', 'outlet-a', 'order-a', 'line-a', 2, 19200, 38400, 'Sauce on side',
  ]);
});

test('addLine refuses closed sessions and stale order versions', async () => {
  const closed = route(() => result());
  assert.equal(await repository(closed).addLine({ ...scope, orderId: 'order-a', expectedVersion: 1, line }), null);
  const stale = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ version: '2' })]);
    return result();
  });
  assert.equal(await repository(stale).addLine({ ...scope, orderId: 'order-a', expectedVersion: 1, line }), null);
  assert.equal(stale.transactionCalls.some((call) => /INSERT INTO order_lines/.test(call.sql)), false);
});

test('addLine rolls back the aggregate when line insertion fails', async () => {
  const db = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow()]);
    if (/INSERT INTO order_lines/.test(sql)) throw new Error('line insert failed');
    return result();
  });
  await assert.rejects(repository(db).addLine({ ...scope, orderId: 'order-a', expectedVersion: 1, line }), /line insert failed/);
  assert.equal(db.transactionCalls.some((call) => /UPDATE customer_orders/.test(call.sql)), false);
});

test('submit transitions the order and all lines atomically', async () => {
  const submittedAt = new Date('2026-12-01T10:02:00Z');
  const db = route((sql, values) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ subtotal_minor_units: '38400' })]);
    if (/count\(\*\)/.test(sql)) return result([{ count: '1' } as QueryResultRow]);
    if (/UPDATE customer_orders/.test(sql)) return result([orderRow({
      status: 'SUBMITTED', version: '2', subtotal_minor_units: '38400',
      submitted_at: submittedAt, updated_at: submittedAt,
    })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow({ status: 'SUBMITTED' })]);
    if (/INSERT INTO outbox_events/.test(sql)) {
      const payload = JSON.parse(String(values[6])) as Record<string, unknown>;
      return result([outboxRow(payload)]);
    }
    return result();
  });
  const submitted = await repository(db).submit({ ...scope, orderId: 'order-a', expectedVersion: 1, submittedAt });
  assert.equal(submitted?.status, 'SUBMITTED');
  assert.equal(submitted?.lines[0].status, 'SUBMITTED');
  assert.ok(db.transactionCalls.some((call) => /UPDATE order_lines SET status = 'SUBMITTED'/.test(call.sql)));
  const append = db.transactionCalls.find((call) => /INSERT INTO outbox_events/.test(call.sql));
  assert.ok(append, 'OrderSubmitted must use the same transaction executor');
  assert.deepEqual(append.values.slice(0, 6), [
    'tenant-a', 'outlet-a', 'ORDER', 'order-a', 1, 'OrderSubmitted',
  ]);
  const payload = JSON.parse(String(append.values[6])) as Record<string, unknown>;
  assert.equal(payload.orderId, 'order-a');
  assert.equal((payload.lines as Array<Record<string, unknown>>)[0].stationId, 'station-hot');
  assert.equal((payload.lines as Array<Record<string, unknown>>)[0].lineId, 'line-a');
});

test('submit rolls back when the outbox append fails', async () => {
  const db = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ subtotal_minor_units: '38400' })]);
    if (/count\(\*\)/.test(sql)) return result([{ count: '1' } as QueryResultRow]);
    if (/UPDATE customer_orders/.test(sql)) return result([orderRow({
      status: 'SUBMITTED', version: '2', subtotal_minor_units: '38400',
      submitted_at: createdAt, updated_at: createdAt,
    })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow({ status: 'SUBMITTED' })]);
    if (/INSERT INTO outbox_events/.test(sql)) throw new Error('outbox append failed');
    return result();
  });
  await assert.rejects(repository(db).submit({
    ...scope, orderId: 'order-a', expectedVersion: 1, submittedAt: createdAt,
  }), /outbox append failed/);
  assert.ok(db.transactionCalls.some((call) => /UPDATE customer_orders/.test(call.sql)));
  assert.ok(db.transactionCalls.some((call) => /INSERT INTO outbox_events/.test(call.sql)));
});

test('submit refuses an empty draft and a closed guest session', async () => {
  const empty = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow()]);
    if (/count\(\*\)/.test(sql)) return result([{ count: '0' } as QueryResultRow]);
    return result();
  });
  assert.equal(await repository(empty).submit({
    ...scope, orderId: 'order-a', expectedVersion: 1, submittedAt: new Date('2026-12-01T10:01:00Z'),
  }), null);
  const closed = route(() => result());
  assert.equal(await repository(closed).submit({
    ...scope, orderId: 'order-a', expectedVersion: 1, submittedAt: new Date('2026-12-01T10:01:00Z'),
  }), null);
});

test('cancelDraft transitions order and lines together', async () => {
  const cancelledAt = new Date('2026-12-01T10:02:00Z');
  const db = route((sql) => {
    if (/FROM service_unit_sessions/.test(sql)) return result([{ service_unit_session_id: 'session-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow()]);
    if (/UPDATE customer_orders/.test(sql)) return result([orderRow({
      status: 'CANCELLED', version: '2', updated_at: cancelledAt,
    })]);
    if (/FROM order_lines/.test(sql)) return result([]);
    return result();
  });
  const cancelled = await repository(db).cancelDraft({
    ...scope, orderId: 'order-a', expectedVersion: 1, cancelledAt,
  });
  assert.equal(cancelled?.status, 'CANCELLED');
  assert.ok(db.transactionCalls.some((call) => /UPDATE order_lines SET status = 'CANCELLED'/.test(call.sql)));
});

test('rejects unsafe persisted money and subtotal inconsistencies', async () => {
  const unsafe = route((sql) => {
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ subtotal_minor_units: '9007199254740992' })]);
    return result();
  });
  await assert.rejects(
    repository(unsafe).findOwn({ ...scope, orderId: 'order-a' }),
    /invalid order subtotal/,
  );
  const mismatch = route((sql) => {
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ subtotal_minor_units: '1' })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow()]);
    return result();
  });
  await assert.rejects(
    repository(mismatch).findOwn({ ...scope, orderId: 'order-a' }),
    /inconsistent order subtotal/,
  );
});

test('rejects invalid order line snapshots and line totals from persistence', async () => {
  const db = route((sql) => {
    if (/FROM customer_orders/.test(sql)) return result([orderRow({ subtotal_minor_units: '38400' })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow({ item_snapshot: [] })]);
    return result();
  });
  await assert.rejects(repository(db).findOwn({ ...scope, orderId: 'order-a' }), /invalid order item snapshot/);
});

test('validates service-unit type and malformed scope before database access', async () => {
  const db = new FakeDatabase();
  await assert.rejects(
    repository(db).findOwn({ ...scope, serviceUnitType: 'ROOM' as unknown as OrderScope['serviceUnitType'], orderId: 'order-a' }),
    (error) => assertApplicationError(error, 'VALIDATION_FAILED'),
  );
  assert.equal(db.calls.length, 0);
  assert.equal(db.transactionCalls.length, 0);
});

test('serveLine records one READY-to-SERVED audit and returns the updated order', async () => {
  const servedAt = new Date('2026-12-01T10:05:00.000Z');
  const db = route((sql) => {
    if (/SELECT line\.status/.test(sql)) return result([{ status: 'READY', service_unit_id: 'table-a' } as QueryResultRow]);
    if (/UPDATE order_lines SET status = 'SERVED'/.test(sql)) return result([{ line_id: 'line-a' } as QueryResultRow]);
    if (/INSERT INTO order_line_serving_audit/.test(sql)) return result([{ audit_id: 'audit-a' } as QueryResultRow]);
    if (/UPDATE customer_orders/.test(sql)) return result([{ order_id: 'order-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow({
      status: 'SUBMITTED', version: '2', subtotal_minor_units: '38400',
      submitted_at: createdAt, updated_at: servedAt,
    })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow({ status: 'SERVED' })]);
    return result();
  });
  const served = await repository(db).serveLine({
    context: {
      actorType: 'STAFF', accountId: 'staff-a', tenantId: 'tenant-a', outletId: 'outlet-a',
      role: 'waiter', permissions: ['line:serve'], sessionId: 'staff-session',
      shiftId: 'shift-a', verifiedAt: 1767000000000,
      deviceVerification: 'VERIFIED', networkVerification: 'NOT_REQUIRED', contextVersion: 1,
    },
    orderId: 'order-a', lineId: 'line-a',
    clientRequestId: '11111111-1111-4111-8111-111111111111', servedAt,
    authorizeScope: async (_context, serviceUnitId, transaction) => serviceUnitId === 'table-a' && transaction !== undefined,
  });
  assert.equal(served?.lines[0]?.status, 'SERVED');
  assert.equal(served?.version, 2);
  assert.ok(db.transactionCalls.some((call) => /INSERT INTO order_line_serving_audit/.test(call.sql)));
  assert.ok(db.transactionCalls.some((call) => /UPDATE customer_orders/.test(call.sql)));
});

test('serveLine is idempotent for an already served line and does not write a second audit', async () => {
  const db = route((sql) => {
    if (/SELECT line\.status/.test(sql)) return result([{ status: 'SERVED', service_unit_id: 'table-a' } as QueryResultRow]);
    if (/FROM customer_orders/.test(sql)) return result([orderRow({
      status: 'SUBMITTED', version: '2', subtotal_minor_units: '38400',
      submitted_at: createdAt, updated_at: new Date('2026-12-01T10:05:00.000Z'),
    })]);
    if (/FROM order_lines/.test(sql)) return result([lineRow({ status: 'SERVED' })]);
    return result();
  });
  const served = await repository(db).serveLine({
    context: {
      actorType: 'STAFF', accountId: 'staff-a', tenantId: 'tenant-a', outletId: 'outlet-a',
      role: 'waiter', permissions: ['line:serve'], sessionId: 'staff-session',
      shiftId: 'shift-a', verifiedAt: 1767000000000,
      deviceVerification: 'VERIFIED', networkVerification: 'NOT_REQUIRED', contextVersion: 1,
    },
    orderId: 'order-a', lineId: 'line-a',
    clientRequestId: '11111111-1111-4111-8111-111111111111',
    servedAt: new Date('2026-12-01T10:05:00.000Z'),
      authorizeScope: async (_context, serviceUnitId, transaction) => serviceUnitId === 'table-a' && transaction !== undefined,
  });
  assert.equal(served?.lines[0]?.status, 'SERVED');
  assert.equal(db.transactionCalls.some((call) => /INSERT INTO order_line_serving_audit/.test(call.sql)), false);
  assert.equal(db.transactionCalls.some((call) => /UPDATE order_lines SET status = 'SERVED'/.test(call.sql)), false);
});

test('serveLine rejects lines that are not READY', async () => {
  const db = route((sql) => {
    if (/SELECT line\.status/.test(sql)) return result([{ status: 'IN_PREPARATION' } as QueryResultRow]);
    return result();
  });
  await assert.rejects(
    repository(db).serveLine({
      context: {
        actorType: 'STAFF', accountId: 'staff-a', tenantId: 'tenant-a', outletId: 'outlet-a',
        role: 'waiter', permissions: ['line:serve'], sessionId: 'staff-session',
        shiftId: 'shift-a', verifiedAt: 1767000000000,
        deviceVerification: 'VERIFIED', networkVerification: 'NOT_REQUIRED', contextVersion: 1,
      },
      orderId: 'order-a', lineId: 'line-a',
      clientRequestId: '11111111-1111-4111-8111-111111111111',
      servedAt: new Date('2026-12-01T10:05:00.000Z'),
      authorizeScope: async () => true,
    }),
    (error) => assertApplicationError(error, 'CONFLICT_STATE'),
  );
  assert.equal(db.transactionCalls.some((call) => /INSERT INTO order_line_serving_audit/.test(call.sql)), false);
});
