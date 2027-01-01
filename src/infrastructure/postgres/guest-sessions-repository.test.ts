import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresGuestSessionsRepository } from './guest-sessions-repository.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const outletId = '20000000-0000-4000-8000-000000000001';
const tableId = '30000000-0000-4000-8000-000000000001';
const sessionId = '40000000-0000-4000-8000-000000000001';
const openedAt = new Date('2026-01-01T10:00:00.000Z');
const closedAt = new Date('2026-01-01T11:00:00.000Z');

function unitRow(overrides: Record<string, unknown> = {}): QueryResultRow {
  return {
    tenant_id: tenantId, outlet_id: outletId, service_unit_id: tableId, unit_type: 'TABLE',
    display_name: 'Table 1', status: 'ACTIVE', created_at: openedAt, updated_at: openedAt, ...overrides,
  } as QueryResultRow;
}
function sessionRow(overrides: Record<string, unknown> = {}): QueryResultRow {
  return {
    tenant_id: tenantId, outlet_id: outletId, service_unit_id: tableId,
    service_unit_session_id: sessionId, status: 'OPEN', opened_at: openedAt, closed_at: null, ...overrides,
  } as QueryResultRow;
}
interface Call { readonly sql: string; readonly values: readonly unknown[]; readonly transaction: boolean; }
function queryResult<R extends QueryResultRow>(rows: R[]): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}
function harness(handler: (call: Call) => QueryResultRow[] = () => []): {
  repository: PostgresGuestSessionsRepository; calls: Call[];
} {
  const calls: Call[] = [];
  const execute = async <R extends QueryResultRow>(sql: string, values: readonly unknown[], transaction: boolean) => {
    calls.push({ sql, values, transaction });
    return queryResult(handler({ sql, values, transaction }) as R[]);
  };
  const dbExecutor: SqlExecutor = {
    query: <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) =>
      execute<R>(sql, values, false),
  };
  const database: Database = {
    query: dbExecutor.query,
    transaction: async <T>(work: (tx: SqlExecutor) => Promise<T>) => work({
      query: <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) =>
        execute<R>(sql, values, true),
    }),
    close: async () => undefined,
  };
  return { repository: new PostgresGuestSessionsRepository(database), calls };
}

test('creates a TABLE service unit with explicit tenant/outlet scope', async () => {
  const { repository, calls } = harness(() => [unitRow()]);
  const value = await repository.createServiceUnit({
    tenantId, outletId, serviceUnitId: tableId, unitType: 'TABLE', displayName: 'Table 1', createdAt: openedAt,
  });
  assert.equal(value.serviceUnitId, tableId);
  assert.deepEqual(calls[0]!.values.slice(0, 3), [tenantId, outletId, tableId]);
  assert.match(calls[0]!.sql, /INSERT INTO service_units/);
});

test('rejects non-TABLE service units without SQL', async () => {
  const { repository, calls } = harness();
  await assert.rejects(repository.createServiceUnit({
    tenantId, outletId, serviceUnitId: tableId, unitType: 'ROOM' as 'TABLE',
    displayName: 'Room 1', createdAt: openedAt,
  }), (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');
  assert.equal(calls.length, 0);
});

test('lists only service units in the specified outlet', async () => {
  const { repository, calls } = harness(() => [unitRow()]);
  const rows = await repository.listServiceUnits(tenantId, outletId);
  assert.equal(rows.length, 1);
  assert.deepEqual(calls[0]!.values, [tenantId, outletId]);
  assert.match(calls[0]!.sql, /tenant_id = \$1 AND outlet_id = \$2/);
  assert.ok(Object.isFrozen(rows));
});

test('finds a table using tenant, outlet and service-unit identifiers', async () => {
  const { repository, calls } = harness(() => [unitRow()]);
  assert.equal((await repository.findServiceUnit(tenantId, outletId, tableId))?.displayName, 'Table 1');
  assert.deepEqual(calls[0]!.values, [tenantId, outletId, tableId]);
});

test('returns null for a table outside the requested outlet', async () => {
  const { repository } = harness();
  assert.equal(await repository.findServiceUnit(tenantId, 'other-outlet', tableId), null);
});

test('fails closed for malformed service-unit timestamps', async () => {
  const { repository } = harness(() => [unitRow({ created_at: 'not-a-date' })]);
  await assert.rejects(repository.listServiceUnits(tenantId, outletId), ApplicationError);
});

test('fails closed for unsupported persisted service-unit types', async () => {
  const { repository } = harness(() => [unitRow({ unit_type: 'ROOM' })]);
  await assert.rejects(repository.findServiceUnit(tenantId, outletId, tableId), ApplicationError);
});

test('opens a session transactionally after locking an active TABLE row', async () => {
  const { repository, calls } = harness((call) => {
    if (/FROM service_units/.test(call.sql)) return [unitRow()];
    if (/INSERT INTO service_unit_sessions/.test(call.sql)) return [sessionRow()];
    return [];
  });
  const value = await repository.openSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, openedAt,
  });
  assert.equal(value?.status, 'OPEN');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.transaction));
  assert.match(calls[0]!.sql, /FOR UPDATE/);
  assert.match(calls[1]!.sql, /ON CONFLICT[\s\S]*DO NOTHING/);
});

test('does not open a session for an inactive table', async () => {
  const { repository, calls } = harness(() => [unitRow({ status: 'INACTIVE' })]);
  assert.equal(await repository.openSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, openedAt,
  }), null);
  assert.equal(calls.length, 1);
});

test('does not open a session when the table is outside scope', async () => {
  const { repository, calls } = harness();
  assert.equal(await repository.openSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, openedAt,
  }), null);
  assert.equal(calls.length, 1);
});

test('returns null when the one-open-session constraint prevents insertion', async () => {
  const { repository } = harness((call) => /FROM service_units/.test(call.sql) ? [unitRow()] : []);
  assert.equal(await repository.openSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, openedAt,
  }), null);
});

test('finds a session by tenant, outlet and session ID', async () => {
  const { repository, calls } = harness(() => [sessionRow()]);
  assert.equal((await repository.findSession(tenantId, outletId, sessionId))?.serviceUnitSessionId, sessionId);
  assert.deepEqual(calls[0]!.values, [tenantId, outletId, sessionId]);
});

test('finds only an OPEN session for the requested table', async () => {
  const { repository, calls } = harness(() => [sessionRow()]);
  assert.equal((await repository.findOpenSession(tenantId, outletId, tableId))?.status, 'OPEN');
  assert.deepEqual(calls[0]!.values, [tenantId, outletId, tableId]);
  assert.match(calls[0]!.sql, /status = 'OPEN'/);
});

test('returns null when no open session exists', async () => {
  const { repository } = harness();
  assert.equal(await repository.findOpenSession(tenantId, outletId, tableId), null);
});

test('closes only the matching open session and returns its persisted state', async () => {
  const { repository, calls } = harness(() => [sessionRow({ status: 'CLOSED', closed_at: closedAt })]);
  const value = await repository.closeSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, closedAt,
  });
  assert.equal(value?.status, 'CLOSED');
  assert.equal(value?.closedAt?.getTime(), closedAt.getTime());
  assert.match(calls[0]!.sql, /status = 'OPEN'/);
  assert.match(calls[0]!.sql, /\$5 >= opened_at/);
  assert.deepEqual(calls[0]!.values, [tenantId, outletId, tableId, sessionId, closedAt]);
});

test('returns null when close does not match an open session', async () => {
  const { repository, calls } = harness();
  assert.equal(await repository.closeSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, closedAt,
  }), null);
  assert.match(calls[0]!.sql, /tenant_id = \$1 AND outlet_id = \$2/);
});

test('fails closed for inconsistent persisted session state', async () => {
  const { repository } = harness(() => [sessionRow({ status: 'CLOSED', closed_at: null })]);
  await assert.rejects(repository.findSession(tenantId, outletId, sessionId), ApplicationError);
});

test('does not hide unexpected database errors', async () => {
  const database: Database = {
    query: async () => queryResult([]),
    transaction: async () => { throw new Error('connection lost'); },
    close: async () => undefined,
  };
  const repository = new PostgresGuestSessionsRepository(database);
  await assert.rejects(repository.openSession({
    tenantId, outletId, serviceUnitId: tableId, serviceUnitSessionId: sessionId, openedAt,
  }), /connection lost/);
});
