import assert from 'node:assert/strict';
import test from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresStaffContextRepository } from './staff-context-repository.ts';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const OUTLET = '33333333-3333-4333-8333-333333333333';
const SHIFT = '44444444-4444-4444-8444-444444444444';

function databaseWith(rows: QueryResultRow[]): { database: Database; calls: Array<{ sql: string; values: readonly unknown[] }> } {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const executor: SqlExecutor = {
    async query<R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) {
      calls.push({ sql, values });
      return { rows: rows as R[], rowCount: rows.length } as QueryResult<R>;
    },
  };
  return {
    database: {
      query: executor.query,
      async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>) { return work(executor); },
      async close() {},
    },
    calls,
  };
}

test('findActiveBinding returns only the canonical active tenant/outlet membership', async () => {
  const { database, calls } = databaseWith([{
    tenant_id: TENANT, outlet_id: OUTLET, role: 'manager', authorization_version: '7',
  }]);
  const repository = new PostgresStaffContextRepository(database);
  const binding = await repository.findActiveBinding({ accountId: ACCOUNT, outletSelector: OUTLET });

  assert.deepEqual(binding, {
    tenantId: TENANT, outletId: OUTLET, role: 'manager', authorizationVersion: 7,
  });
  assert.equal(Object.isFrozen(binding), true);
  assert.deepEqual(calls[0].values, [ACCOUNT, OUTLET]);
  assert.match(calls[0].sql, /m\.status = 'ACTIVE'/);
  assert.match(calls[0].sql, /a\.status = 'ACTIVE'/);
  assert.match(calls[0].sql, /t\.status = 'ACTIVE'/);
  assert.match(calls[0].sql, /o\.status = 'ACTIVE'/);
});

test('findActiveBinding returns null when there is no active binding', async () => {
  const { database } = databaseWith([]);
  const repository = new PostgresStaffContextRepository(database);
  assert.equal(await repository.findActiveBinding({ accountId: ACCOUNT, outletSelector: OUTLET }), null);
});

test('findActiveBinding rejects malformed UUID input before querying', async () => {
  const { database, calls } = databaseWith([]);
  const repository = new PostgresStaffContextRepository(database);
  await assert.rejects(
    () => repository.findActiveBinding({ accountId: 'not-an-id', outletSelector: OUTLET }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(calls.length, 0);
});

test('findActiveBinding detects impossible duplicate active bindings', async () => {
  const row = { tenant_id: TENANT, outlet_id: OUTLET, role: 'manager', authorization_version: 1 };
  const { database } = databaseWith([row, row]);
  const repository = new PostgresStaffContextRepository(database);
  await assert.rejects(
    () => repository.findActiveBinding({ accountId: ACCOUNT, outletSelector: OUTLET }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );
});

test('findActiveBinding rejects malformed database versions and identifiers', async () => {
  for (const row of [
    { tenant_id: TENANT, outlet_id: OUTLET, role: 'manager', authorization_version: 0 },
    { tenant_id: 'bad', outlet_id: OUTLET, role: 'manager', authorization_version: 1 },
  ]) {
    const { database } = databaseWith([row]);
    const repository = new PostgresStaffContextRepository(database);
    await assert.rejects(
      () => repository.findActiveBinding({ accountId: ACCOUNT, outletSelector: OUTLET }),
      (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
    );
  }
});

test('findActiveShift returns an active shift only for the exact account, tenant and outlet', async () => {
  const { database, calls } = databaseWith([{ shift_id: SHIFT }]);
  const repository = new PostgresStaffContextRepository(database);
  const at = 1_800_000_000_000;
  const shift = await repository.findActiveShift({
    accountId: ACCOUNT, tenantId: TENANT, outletId: OUTLET, at,
  });

  assert.deepEqual(shift, { shiftId: SHIFT });
  assert.equal(Object.isFrozen(shift), true);
  assert.deepEqual(calls[0].values, [TENANT, OUTLET, ACCOUNT, new Date(at)]);
  assert.match(calls[0].sql, /status = 'ACTIVE'/);
  assert.match(calls[0].sql, /started_at <= \$4/);
  assert.match(calls[0].sql, /ended_at IS NULL/);
});

test('findActiveShift returns null when the staff member has no active shift', async () => {
  const { database } = databaseWith([]);
  const repository = new PostgresStaffContextRepository(database);
  assert.equal(await repository.findActiveShift({
    accountId: ACCOUNT, tenantId: TENANT, outletId: OUTLET, at: 1_800_000_000_000,
  }), null);
});

test('findActiveShift rejects invalid scope and timestamp before querying', async () => {
  const { database, calls } = databaseWith([]);
  const repository = new PostgresStaffContextRepository(database);
  await assert.rejects(
    () => repository.findActiveShift({
      accountId: ACCOUNT, tenantId: TENANT, outletId: 'bad', at: 1_800_000_000_000,
    }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  await assert.rejects(
    () => repository.findActiveShift({
      accountId: ACCOUNT, tenantId: TENANT, outletId: OUTLET, at: Number.NaN,
    }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED',
  );
  assert.equal(calls.length, 0);
});

test('findActiveShift detects impossible duplicate active shifts and malformed rows', async () => {
  const { database: duplicateDatabase } = databaseWith([{ shift_id: SHIFT }, { shift_id: SHIFT }]);
  const duplicateRepository = new PostgresStaffContextRepository(duplicateDatabase);
  await assert.rejects(
    () => duplicateRepository.findActiveShift({
      accountId: ACCOUNT, tenantId: TENANT, outletId: OUTLET, at: 1_800_000_000_000,
    }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );

  const { database: malformedDatabase } = databaseWith([{ shift_id: 'bad' }]);
  const malformedRepository = new PostgresStaffContextRepository(malformedDatabase);
  await assert.rejects(
    () => malformedRepository.findActiveShift({
      accountId: ACCOUNT, tenantId: TENANT, outletId: OUTLET, at: 1_800_000_000_000,
    }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'INTERNAL',
  );
});
