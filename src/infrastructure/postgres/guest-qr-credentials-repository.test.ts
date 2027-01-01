import test from 'node:test';
import assert from 'node:assert/strict';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import { PostgresGuestQrCredentialsRepository } from './guest-qr-credentials-repository.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const outletId = '20000000-0000-4000-8000-000000000001';
const tableId = '30000000-0000-4000-8000-000000000001';
const credentialId = '40000000-0000-4000-8000-000000000001';
const replacementId = '40000000-0000-4000-8000-000000000002';
const createdAt = new Date('2026-01-01T10:00:00.000Z');
const revokedAt = new Date('2026-01-01T11:00:00.000Z');
const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);

function row(overrides: Record<string, unknown> = {}): QueryResultRow {
  return {
    tenant_id: tenantId, outlet_id: outletId, service_unit_id: tableId,
    credential_id: credentialId, status: 'ACTIVE', created_at: createdAt, revoked_at: null,
    ...overrides,
  } as QueryResultRow;
}
interface Call { readonly sql: string; readonly values: readonly unknown[]; readonly transaction: boolean; }
function result<R extends QueryResultRow>(rows: R[]): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}
function harness(handler: (call: Call) => QueryResultRow[] = () => []): {
  repository: PostgresGuestQrCredentialsRepository; calls: Call[];
} {
  const calls: Call[] = [];
  const execute = async <R extends QueryResultRow>(sql: string, values: readonly unknown[], transaction: boolean) => {
    calls.push({ sql, values, transaction });
    return result(handler({ sql, values, transaction }) as R[]);
  };
  const executor: SqlExecutor = {
    query: <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) =>
      execute<R>(sql, values, false),
  };
  const database: Database = {
    query: executor.query,
    transaction: async <T>(work: (tx: SqlExecutor) => Promise<T>) => work({
      query: <R extends QueryResultRow = QueryResultRow>(sql: string, values: readonly unknown[] = []) =>
        execute<R>(sql, values, true),
    }),
    close: async () => undefined,
  };
  return { repository: new PostgresGuestQrCredentialsRepository(database), calls };
}
const createInput = {
  tenantId, outletId, serviceUnitId: tableId, credentialId, credentialHash: hashA, createdAt,
};

test('creates a credential hash only after locking an active TABLE in scope', async () => {
  const { repository, calls } = harness((call) => /INSERT INTO service_unit_qr_credentials/.test(call.sql) ? [row()] : [{ service_unit_id: tableId }]);
  const value = await repository.create(createInput);
  assert.equal(value?.credentialId, credentialId);
  assert.equal(value?.status, 'ACTIVE');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.transaction));
  assert.match(calls[0]!.sql, /unit_type = 'TABLE'.*status = 'ACTIVE'[\s\S]*FOR UPDATE/);
  assert.deepEqual(calls[0]!.values, [tenantId, outletId, tableId]);
  assert.equal(calls[1]!.values[4], hashA);
  assert.equal(JSON.stringify(value).includes(hashA), false);
});

test('returns null and does not insert when the table is missing or inactive', async () => {
  const { repository, calls } = harness();
  assert.equal(await repository.create(createInput), null);
  assert.equal(calls.length, 1);
});

test('rejects malformed hashes before SQL', async () => {
  const { repository, calls } = harness();
  await assert.rejects(repository.create({ ...createInput, credentialHash: 'not-a-hash' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');
  assert.equal(calls.length, 0);
});

test('finds an active credential by hash and requires its TABLE to remain active', async () => {
  const { repository, calls } = harness(() => [row()]);
  const value = await repository.findActiveByHash(hashA);
  assert.equal(value?.credentialId, credentialId);
  assert.match(calls[0]!.sql, /c\.status = 'ACTIVE'/);
  assert.match(calls[0]!.sql, /u\.status = 'ACTIVE'/);
  assert.match(calls[0]!.sql, /u\.unit_type = 'TABLE'/);
  assert.deepEqual(calls[0]!.values, [hashA]);
});

test('does not query for malformed lookup hashes', async () => {
  const { repository, calls } = harness();
  assert.equal(await repository.findActiveByHash('bad'), null);
  assert.equal(calls.length, 0);
});

test('returns null for an unknown or revoked credential', async () => {
  const { repository } = harness();
  assert.equal(await repository.findActiveByHash(hashA), null);
});

test('revokes only the matching active credential within tenant and outlet scope', async () => {
  const { repository, calls } = harness((call) => /UPDATE service_unit_qr_credentials/.test(call.sql)
    ? [row({ status: 'REVOKED', revoked_at: revokedAt })] : []);
  const value = await repository.revoke({ tenantId, outletId, serviceUnitId: tableId, credentialId, revokedAt });
  assert.equal(value?.status, 'REVOKED');
  assert.deepEqual(calls[0]!.values, [tenantId, outletId, tableId, credentialId, revokedAt]);
  assert.match(calls[0]!.sql, /status = 'ACTIVE'/);
  assert.match(calls[0]!.sql, /\$5 >= created_at/);
});

test('returns null when a credential is already revoked or outside scope', async () => {
  const { repository } = harness();
  assert.equal(await repository.revoke({ tenantId, outletId, serviceUnitId: tableId, credentialId, revokedAt }), null);
});

test('rejects invalid revocation timestamps before SQL', async () => {
  const { repository, calls } = harness();
  await assert.rejects(repository.revoke({
    tenantId, outletId, serviceUnitId: tableId, credentialId, revokedAt: new Date('invalid'),
  }), ApplicationError);
  assert.equal(calls.length, 0);
});

test('rotates credentials atomically under a service-unit row lock', async () => {
  const { repository, calls } = harness((call) => {
    if (/SELECT service_unit_id FROM service_units/.test(call.sql)) return [{ service_unit_id: tableId }];
    if (/SELECT credential_id, created_at FROM service_unit_qr_credentials/.test(call.sql)) return [{ credential_id: credentialId, created_at: createdAt }];
    if (/UPDATE service_unit_qr_credentials/.test(call.sql)) return [{ credential_id: credentialId }];
    if (/INSERT INTO service_unit_qr_credentials/.test(call.sql)) return [row({ credential_id: replacementId })];
    return [];
  });
  const value = await repository.rotate({
    ...createInput, credentialId: replacementId, credentialHash: hashB, revokedAt,
  });
  assert.equal(value?.credentialId, replacementId);
  assert.equal(value?.status, 'ACTIVE');
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.transaction));
  assert.match(calls[0]!.sql, /FOR UPDATE/);
  assert.match(calls[1]!.sql, /status = 'ACTIVE'[\s\S]*FOR UPDATE/);
  assert.match(calls[2]!.sql, /SET status = 'REVOKED'/);
  assert.match(calls[3]!.sql, /INSERT INTO service_unit_qr_credentials/);
});

test('rejects a rotation timestamp earlier than the current credential creation time', async () => {
  const { repository, calls } = harness((call) => {
    if (/SELECT service_unit_id FROM service_units/.test(call.sql)) return [{ service_unit_id: tableId }];
    if (/SELECT credential_id, created_at FROM service_unit_qr_credentials/.test(call.sql)) {
      return [{ credential_id: credentialId, created_at: new Date('2026-01-01T12:00:00.000Z') }];
    }
    return [];
  });
  await assert.rejects(repository.rotate({
    ...createInput, credentialId: replacementId, credentialHash: hashB, revokedAt,
  }), (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION_FAILED');
  assert.equal(calls.length, 2);
});

test('does not rotate when no active TABLE exists', async () => {
  const { repository, calls } = harness();
  assert.equal(await repository.rotate({ ...createInput, credentialId: replacementId, credentialHash: hashB, revokedAt }), null);
  assert.equal(calls.length, 1);
});

test('does not rotate when the table has no current active credential', async () => {
  const { repository, calls } = harness((call) => /SELECT service_unit_id FROM service_units/.test(call.sql)
    ? [{ service_unit_id: tableId }] : []);
  assert.equal(await repository.rotate({ ...createInput, credentialId: replacementId, credentialHash: hashB, revokedAt }), null);
  assert.equal(calls.length, 2);
});

test('rejects a rotation timestamp earlier than credential creation', async () => {
  const { repository, calls } = harness();
  await assert.rejects(repository.rotate({
    ...createInput, credentialId: replacementId, credentialHash: hashB,
    revokedAt: new Date('2025-12-31T23:00:00.000Z'),
  }), ApplicationError);
  assert.equal(calls.length, 0);
});

test('fails closed for inconsistent persisted credential state', async () => {
  const { repository } = harness(() => [row({ status: 'REVOKED', revoked_at: null })]);
  await assert.rejects(repository.findActiveByHash(hashA), ApplicationError);
});

test('does not hide unexpected database errors', async () => {
  const database: Database = {
    query: async () => result([]),
    transaction: async () => { throw new Error('connection lost'); },
    close: async () => undefined,
  };
  const repository = new PostgresGuestQrCredentialsRepository(database);
  await assert.rejects(repository.create(createInput), /connection lost/);
});
