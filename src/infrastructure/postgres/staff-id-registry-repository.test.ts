import assert from 'node:assert/strict';
import test from 'node:test';
import type { Database } from './database.ts';
import { PostgresStaffIdRegistryRepository } from './staff-id-registry-repository.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const outletId = '22222222-2222-4222-8222-222222222222';
const registryId = '33333333-3333-4333-8333-333333333333';
const accountId = '44444444-4444-4444-8444-444444444444';
const expiresAt = new Date('2027-01-30T00:00:00.000Z');
const redeemedAt = new Date('2026-12-31T00:00:00.000Z');

test('creates invitation and ISSUED audit event in one transaction without plaintext ID', async () => {
  const statements: { sql: string; values: readonly unknown[] }[] = [];
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql, values = []) {
        statements.push({ sql, values });
        return { rows: sql.includes('RETURNING registry_id') ? [{ registry_id: registryId }] : [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const created = await repository.createInvitation({
    tenantId, outletId, kind: 'STAFF', identifierFingerprint: 'a'.repeat(64),
    fingerprintKeyVersion: 1, activationSecretHash: '$argon2id$' + 'x'.repeat(90),
    permittedRole: 'waiter', expiresAt,
  });
  assert.equal(created, true);
  assert.equal(statements.length, 2);
  assert.match(statements[0]!.sql, /ON CONFLICT/);
  assert.match(statements[1]!.sql, /'ISSUED'/);
  assert.equal(statements[0]!.values.includes('ROHAN-27'), false);
  assert.equal(statements[0]!.values.includes('plaintext-secret'), false);
});

test('returns null when fingerprint lookup has no matching registry row', async () => {
  const database = {
    async query() { return { rows: [] }; },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const found = await repository.findInvitation({
    tenantId, identifierFingerprint: 'b'.repeat(64), fingerprintKeyVersion: 1,
  });
  assert.equal(found, null);
});

test('maps registry lookup using tenant and fingerprint scope', async () => {
  let sql = '';
  let values: readonly unknown[] = [];
  const database = {
    async query(statement: string, params: readonly unknown[] = []) {
      sql = statement;
      values = params;
      return { rows: [{
        registry_id: registryId, tenant_id: tenantId, outlet_id: outletId,
        invitation_kind: 'OWNER_ACTIVATION', identifier_fingerprint: 'c'.repeat(64),
        fingerprint_key_version: 1, activation_secret_hash: '$argon2id$' + 'x'.repeat(90),
        permitted_role: 'owner', status: 'ISSUED', expires_at: expiresAt,
      }] };
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const found = await repository.findInvitation({
    tenantId, identifierFingerprint: 'c'.repeat(64), fingerprintKeyVersion: 1,
  });
  assert.equal(found?.registryId, registryId);
  assert.equal(found?.kind, 'OWNER_ACTIVATION');
  assert.match(sql, /tenant_id=\$1 AND identifier_fingerprint=\$2 AND fingerprint_key_version=\$3/);
  assert.deepEqual(values, [tenantId, 'c'.repeat(64), 1]);
});

test('claims one tenant Owner and provisions memberships for every outlet in one transaction', async () => {
  const statements: { sql: string; values: readonly unknown[] }[] = [];
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql, values = []) {
        statements.push({ sql, values });
        if (sql.includes('FROM tenants')) return { rows: [{ tenant_id: tenantId }] };
        if (sql.includes('FROM tenant_owners')) return { rows: [] };
        if (sql.includes('FROM staff_id_registry')) return { rows: [{
          registry_id: registryId, tenant_id: tenantId, outlet_id: outletId,
          invitation_kind: 'OWNER_ACTIVATION', status: 'ISSUED', expires_at: expiresAt,
        }] };
        if (sql.includes('FROM staff_accounts')) return { rows: [{ account_id: accountId }] };
        if (sql.includes('INSERT INTO tenant_owners')) return { rows: [{ tenant_id: tenantId }] };
        if (sql.includes('UPDATE staff_id_registry')) return { rows: [{ registry_id: registryId }] };
        return { rows: [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const redeemed = await repository.redeemOwnerActivation({
    registryId, tenantId, outletId, accountId, at: redeemedAt,
  });
  assert.equal(redeemed, true);
  assert.equal(statements.length, 8);
  assert.match(statements[0]!.sql, /FROM tenants[\s\S]*FOR UPDATE/);
  assert.match(statements[1]!.sql, /FROM tenant_owners[\s\S]*FOR UPDATE/);
  assert.match(statements[4]!.sql, /status='REDEEMED'/);
  assert.match(statements[5]!.sql, /INSERT INTO tenant_owners/);
  assert.match(statements[6]!.sql, /SELECT \\$1, o\\.outlet_id, \\$2, 'owner', 'ACTIVE'/);
  assert.match(statements[6]!.sql, /ON CONFLICT/);
  assert.match(statements[7]!.sql, /'REDEEMED'/);
});

test('rejects a second Owner claim before reading or consuming another activation', async () => {
  const statements: string[] = [];
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql) {
        statements.push(sql);
        if (sql.includes('FROM tenants')) return { rows: [{ tenant_id: tenantId }] };
        if (sql.includes('FROM tenant_owners')) return { rows: [{ account_id: accountId }] };
        return { rows: [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const redeemed = await repository.redeemOwnerActivation({
    registryId, tenantId, outletId, accountId, at: redeemedAt,
  });
  assert.equal(redeemed, false);
  assert.equal(statements.length, 2);
  assert.equal(statements.some(sql => sql.includes('UPDATE staff_id_registry')), false);
});

test('does not claim ownership when tenant is missing or inactive', async () => {
  const statements: string[] = [];
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql) {
        statements.push(sql);
        return { rows: [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const redeemed = await repository.redeemOwnerActivation({
    registryId, tenantId, outletId, accountId, at: redeemedAt,
  });
  assert.equal(redeemed, false);
  assert.equal(statements.length, 1);
});

test('does not claim ownership if invitation is missing or expired', async () => {
  let ownerClaimAttempted = false;
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql) {
        if (sql.includes('FROM tenants')) return { rows: [{ tenant_id: tenantId }] };
        if (sql.includes('FROM tenant_owners')) return { rows: [] };
        if (sql.includes('FROM staff_id_registry')) return { rows: [] };
        if (sql.includes('INSERT INTO tenant_owners')) ownerClaimAttempted = true;
        return { rows: [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const redeemed = await repository.redeemOwnerActivation({
    registryId, tenantId, outletId, accountId, at: redeemedAt,
  });
  assert.equal(redeemed, false);
  assert.equal(ownerClaimAttempted, false);
});

test('refuses Owner Activation issuance after the tenant has an Owner', async () => {
  const statements: string[] = [];
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql) {
        statements.push(sql);
        if (sql.includes('FROM tenants')) return { rows: [{ tenant_id: tenantId }] };
        if (sql.includes('FROM tenant_owners')) return { rows: [{ account_id: accountId }] };
        return { rows: [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const created = await repository.createInvitation({
    tenantId, outletId, kind: 'OWNER_ACTIVATION', identifierFingerprint: 'd'.repeat(64),
    fingerprintKeyVersion: 1, activationSecretHash: '$argon2id$' + 'x'.repeat(90),
    permittedRole: 'owner', expiresAt,
  });
  assert.equal(created, false);
  assert.equal(statements.length, 2);
  assert.equal(statements.some(sql => sql.includes('INSERT INTO staff_id_registry')), false);
});

test('expires stale Owner Activation records with an audit event before issuing a replacement', async () => {
  const statements: string[] = [];
  const database = {
    async query() { throw new Error('top-level query must not be used'); },
    async transaction(work: (tx: { query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) {
      return work({ async query(sql) {
        statements.push(sql);
        if (sql.includes('FROM tenants')) return { rows: [{ tenant_id: tenantId }] };
        if (sql.includes('FROM tenant_owners')) return { rows: [] };
        if (sql.includes('WITH expired AS')) return { rows: [] };
        if (sql.includes('FROM staff_id_registry')) return { rows: [] };
        if (sql.includes('INSERT INTO staff_id_registry')) return { rows: [{ registry_id: registryId }] };
        return { rows: [] };
      }});
    },
  } as unknown as Database;
  const repository = new PostgresStaffIdRegistryRepository(database);
  const created = await repository.createInvitation({
    tenantId, outletId, kind: 'OWNER_ACTIVATION', identifierFingerprint: 'e'.repeat(64),
    fingerprintKeyVersion: 1, activationSecretHash: '$argon2id$' + 'x'.repeat(90),
    permittedRole: 'owner', expiresAt,
  });
  assert.equal(created, true);
  assert.equal(statements.length, 6);
  assert.match(statements[2]!, /SET status='EXPIRED'/);
  assert.match(statements[2]!, /staff_id_registry_events/);
  assert.match(statements[3]!, /status IN \('ISSUED', 'DISTRIBUTED', 'REDEEMED'\)/);
});
