import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database } from './database.ts';
import { PostgresManagerLoginRepository } from './manager-login-repository.ts';

interface Call { readonly sql: string; readonly values: readonly unknown[]; }
function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, rowCount: rows.length, command: 'TEST' } as QueryResult<R>;
}
class FakeDatabase implements Database {
  readonly calls: Call[] = [];
  handler: (sql: string, values: readonly unknown[]) => QueryResult<QueryResultRow> = () => result();
  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string, values: readonly unknown[] = [],
  ): Promise<QueryResult<R>> {
    this.calls.push({ sql, values });
    return this.handler(sql, values) as QueryResult<R>;
  }
  async transaction<T>(): Promise<T> { throw new Error('Unexpected transaction.'); }
  async close(): Promise<void> {}
}
const deviceIdHash = createHash('sha256').update('device-1', 'utf8').digest('hex');

const identityRow = {
  account_id: 'account-1',
  tenant_id: 'tenant-1',
  outlet_id: 'outlet-1',
  manager_id: 'VYR-MGR-A1B2C3D4',
  full_name: 'Test Manager',
  pin_hash: 'argon2id-hash',
  credential_version: '3',
  account_status: 'ACTIVE',
  membership_status: 'ACTIVE',
  role: 'manager',
} as unknown as QueryResultRow;

test('findByManagerId maps the canonical active Manager membership', async () => {
  const db = new FakeDatabase();
  db.handler = () => result([identityRow]);
  const identity = await new PostgresManagerLoginRepository(db).findByManagerId('VYR-MGR-A1B2C3D4');
  assert.equal(identity?.accountId, 'account-1');
  assert.equal(identity?.tenantId, 'tenant-1');
  assert.equal(identity?.outletId, 'outlet-1');
  assert.equal(identity?.credentialVersion, 3);
  assert.match(db.calls[0].sql, /m\.status='ACTIVE'/);
  assert.match(db.calls[0].sql, /m\.role='manager'/);
  assert.deepEqual(db.calls[0].values, ['VYR-MGR-A1B2C3D4']);
});

test('findByManagerId fails closed when an account has multiple active Manager outlets', async () => {
  const db = new FakeDatabase();
  db.handler = () => result([identityRow, { ...identityRow, outlet_id: 'outlet-2' }]);
  const identity = await new PostgresManagerLoginRepository(db).findByManagerId('VYR-MGR-A1B2C3D4');
  assert.equal(identity, null);
});

test('createChallenge permits only one active Manager outlet membership', async () => {
  const db = new FakeDatabase();
  db.handler = () => result([{
    challenge_id: 'challenge-1',
    manager_id: 'VYR-MGR-A1B2C3D4',
    expires_at: new Date('2027-01-01T00:02:00.000Z'),
  } as unknown as QueryResultRow]);
  const at = new Date('2027-01-01T00:00:00.000Z');
  const challenge = await new PostgresManagerLoginRepository(db).createChallenge({
    managerId: 'VYR-MGR-A1B2C3D4',
    deviceId: 'device-1',
    nonceHash: 'a'.repeat(64),
    expiresAt: new Date(at.getTime() + 120_000),
    at,
  });
  assert.equal(challenge.challengeId, 'challenge-1');
  assert.match(db.calls[0].sql, /SELECT count\(\*\) FROM staff_outlet_memberships/);
  assert.match(db.calls[0].sql, /\)=1/);
  assert.deepEqual(db.calls[0].values, [
    'VYR-MGR-A1B2C3D4', deviceIdHash, 'a'.repeat(64), at,
    new Date(at.getTime() + 120_000),
  ]);
});

test('consumeChallenge binds challenge, Manager, device hash and nonce hash and is one-use', async () => {
  const db = new FakeDatabase();
  db.handler = () => result([{ challenge_id: 'challenge-1' } as unknown as QueryResultRow]);
  const at = new Date('2027-01-01T00:00:30.000Z');
  const consumed = await new PostgresManagerLoginRepository(db).consumeChallenge({
    challengeId: 'challenge-1',
    managerId: 'VYR-MGR-A1B2C3D4',
    deviceId: 'device-1',
    nonceHash: 'a'.repeat(64),
    at,
  });
  assert.equal(consumed, true);
  assert.match(db.calls[0].sql, /consumed_at IS NULL/);
  assert.match(db.calls[0].sql, /expires_at>\$5/);
  assert.match(db.calls[0].sql, /nonce_hash=\$4/);
  assert.deepEqual(db.calls[0].values, [
    'challenge-1', 'VYR-MGR-A1B2C3D4', deviceIdHash, 'a'.repeat(64), at,
  ]);
});

test('createChallenge rejects when no eligible active Manager membership exists', async () => {
  const db = new FakeDatabase();
  await assert.rejects(
    new PostgresManagerLoginRepository(db).createChallenge({
      managerId: 'VYR-MGR-A1B2C3D4',
      deviceId: 'device-1',
      nonceHash: 'a'.repeat(64),
      expiresAt: new Date('2027-01-01T00:02:00.000Z'),
      at: new Date('2027-01-01T00:00:00.000Z'),
    }),
    /could not be completed/,
  );
});

test('listWebAuthnCredentials loads only persisted passkey public material', async () => {
  const db = new FakeDatabase();
  db.handler = () => result([{
    credential_id: 'credential-1',
    public_key: Buffer.alloc(64, 7),
    sign_count: '4',
    transports: ['internal'],
  } as unknown as QueryResultRow]);
  const credentials = await new PostgresManagerLoginRepository(db).listWebAuthnCredentials({ tenantId: 'tenant-1', accountId: 'account-1' });
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0]?.credentialId, 'credential-1');
  assert.equal(credentials[0]?.signCount, 4);
  assert.deepEqual(credentials[0]?.transports, ['internal']);
  assert.match(db.calls[0].sql, /FROM staff_webauthn_credentials/);
  assert.deepEqual(db.calls[0].values, ['tenant-1', 'account-1']);
});

test('updateWebAuthnSignCount uses compare-and-swap to prevent concurrent replay updates', async () => {
  const db = new FakeDatabase();
  db.handler = () => result([{ credential_id: 'credential-1' } as unknown as QueryResultRow]);
  const at = new Date('2027-01-01T00:00:30.000Z');
  const updated = await new PostgresManagerLoginRepository(db).updateWebAuthnSignCount({
    tenantId: 'tenant-1',
    accountId: 'account-1',
    credentialId: 'credential-1',
    expectedSignCount: 4,
    newSignCount: 5,
    at,
  });
  assert.equal(updated, true);
  assert.match(db.calls[0].sql, /tenant_id=\$1 AND account_id=\$2 AND credential_id=\$3 AND sign_count=\$4/);
  assert.match(db.calls[0].sql, /RETURNING credential_id/);
  assert.deepEqual(db.calls[0].values, ['tenant-1', 'account-1', 'credential-1', 4, 5, at]);
});
