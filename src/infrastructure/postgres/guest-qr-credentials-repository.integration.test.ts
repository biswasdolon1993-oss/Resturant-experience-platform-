import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresGuestSessionsRepository } from './guest-sessions-repository.ts';
import { PostgresGuestQrCredentialsRepository } from './guest-qr-credentials-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresGuestQrCredentialsRepository live PostgreSQL integration', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async (t) => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopbackHost = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');

  if (!isLoopbackHost) {
    throw new Error('Refusing to run destructive integration cleanup against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing to run destructive integration cleanup against a database not explicitly named as a test database.');
  }

  const database = createPostgresDatabase({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'restaurant-guest-qr-credentials-integration-tests',
  });
  const units = new PostgresGuestSessionsRepository(database);
  const repository = new PostgresGuestQrCredentialsRepository(database);
  const tenantIds = new Set<string>();

  async function createTenantOutlet(label: string): Promise<{ tenantId: string; outletId: string }> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'guest-qr-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Integration Outlet ' + label],
    );
    return { tenantId, outletId };
  }

  async function createTable(scope: { tenantId: string; outletId: string }, label: string) {
    return units.createServiceUnit({
      ...scope,
      serviceUnitId: randomUUID(),
      unitType: 'TABLE',
      displayName: 'QR ' + label,
      createdAt: new Date(),
    });
  }

  function newCredential(scope: { tenantId: string; outletId: string }, serviceUnitId: string, label: string) {
    const rawSecret = randomBytes(32).toString('base64url');
    const credentialHash = createHash('sha256').update(rawSecret).digest('hex');
    return {
      input: {
        ...scope,
        serviceUnitId,
        credentialId: randomUUID(),
        credentialHash,
        createdAt: new Date(),
      },
      rawSecret,
    };
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM service_unit_qr_credentials WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM service_unit_sessions WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM service_units WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('creates and retrieves an active credential while persisting only its hash', async () => {
      const scope = await createTenantOutlet('create-read');
      const table = await createTable(scope, 'create-read');
      const { input, rawSecret } = newCredential(scope, table.serviceUnitId, 'create-read');

      const created = await repository.create(input);
      assert.ok(created);
      assert.equal(created.credentialId, input.credentialId);
      assert.equal(created.status, 'ACTIVE');
      assert.equal(created.revokedAt, null);
      assert.equal(JSON.stringify(created).includes(input.credentialHash), false);
      assert.equal(JSON.stringify(created).includes(rawSecret), false);

      const persisted = await database.query<{ credential_hash: string }>(
        'SELECT credential_hash FROM service_unit_qr_credentials WHERE credential_id = $1',
        [input.credentialId],
      );
      assert.equal(persisted.rows[0]?.credential_hash, input.credentialHash);
      assert.equal(persisted.rows.some((row) => row.credential_hash === rawSecret), false);

      const found = await repository.findActiveByHash(input.credentialHash);
      assert.equal(found?.credentialId, input.credentialId);
      assert.equal(found?.tenantId, scope.tenantId);
      assert.equal(found?.outletId, scope.outletId);
      assert.equal(found?.serviceUnitId, table.serviceUnitId);
    });

    await t.test('does not issue or resolve credentials for inactive tables', async () => {
      const scope = await createTenantOutlet('inactive');
      const table = await createTable(scope, 'inactive');
      const credential = newCredential(scope, table.serviceUnitId, 'inactive');
      assert.ok(await repository.create(credential.input));

      await database.query(
        "UPDATE service_units SET status = 'INACTIVE' WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3",
        [scope.tenantId, scope.outletId, table.serviceUnitId],
      );

      assert.equal(await repository.create(newCredential(scope, table.serviceUnitId, 'inactive-next').input), null);
      assert.equal(await repository.findActiveByHash(credential.input.credentialHash), null);
    });

    await t.test('revokes a credential and makes it unavailable to active lookup', async () => {
      const scope = await createTenantOutlet('revoke');
      const table = await createTable(scope, 'revoke');
      const credential = newCredential(scope, table.serviceUnitId, 'revoke');
      const created = await repository.create(credential.input);
      assert.ok(created);

      const revokedAt = new Date(Math.max(Date.now(), credential.input.createdAt.getTime()));
      const revoked = await repository.revoke({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        credentialId: credential.input.credentialId,
        revokedAt,
      });
      assert.equal(revoked?.status, 'REVOKED');
      assert.equal(revoked?.revokedAt?.getTime(), revokedAt.getTime());
      assert.equal(await repository.findActiveByHash(credential.input.credentialHash), null);

      const history = await database.query<{ status: string; revoked_at: Date | null }>(
        'SELECT status, revoked_at FROM service_unit_qr_credentials WHERE credential_id = $1',
        [credential.input.credentialId],
      );
      assert.equal(history.rows[0]?.status, 'REVOKED');
      assert.equal(history.rows[0]?.revoked_at?.getTime(), revokedAt.getTime());
    });

    await t.test('rotates atomically and leaves exactly one active credential', async () => {
      const scope = await createTenantOutlet('rotate');
      const table = await createTable(scope, 'rotate');
      const old = newCredential(scope, table.serviceUnitId, 'rotate-old');
      assert.ok(await repository.create(old.input));

      const replacement = newCredential(scope, table.serviceUnitId, 'rotate-new');
      const revokedAt = new Date(Math.max(Date.now(), replacement.input.createdAt.getTime()));
      const rotated = await repository.rotate({
        ...replacement.input,
        revokedAt,
      });
      assert.ok(rotated);
      assert.equal(rotated.credentialId, replacement.input.credentialId);
      assert.equal(rotated.status, 'ACTIVE');
      assert.equal(await repository.findActiveByHash(old.input.credentialHash), null);
      assert.equal((await repository.findActiveByHash(replacement.input.credentialHash))?.credentialId,
        replacement.input.credentialId);

      const counts = await database.query<{ active_count: string; total_count: string }>(
        `SELECT count(*) FILTER (WHERE status = 'ACTIVE')::text AS active_count,
                count(*)::text AS total_count
         FROM service_unit_qr_credentials
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3`,
        [scope.tenantId, scope.outletId, table.serviceUnitId],
      );
      assert.equal(counts.rows[0]?.active_count, '1');
      assert.equal(counts.rows[0]?.total_count, '2');
    });

    await t.test('rolls back revocation when replacement insertion violates a unique constraint', async () => {
      const scope = await createTenantOutlet('rollback');
      const firstTable = await createTable(scope, 'rollback-first');
      const secondTable = await createTable(scope, 'rollback-second');
      const old = newCredential(scope, firstTable.serviceUnitId, 'rollback-old');
      const collision = newCredential(scope, secondTable.serviceUnitId, 'rollback-collision');
      assert.ok(await repository.create(old.input));
      assert.ok(await repository.create(collision.input));

      await assert.rejects(repository.rotate({
        ...newCredential(scope, firstTable.serviceUnitId, 'rollback-replacement').input,
        credentialHash: collision.input.credentialHash,
        revokedAt: new Date(),
      }));

      assert.equal((await repository.findActiveByHash(old.input.credentialHash))?.credentialId,
        old.input.credentialId);
      const oldState = await database.query<{ status: string; revoked_at: Date | null }>(
        'SELECT status, revoked_at FROM service_unit_qr_credentials WHERE credential_id = $1',
        [old.input.credentialId],
      );
      assert.equal(oldState.rows[0]?.status, 'ACTIVE');
      assert.equal(oldState.rows[0]?.revoked_at, null);
      assert.equal((await repository.findActiveByHash(collision.input.credentialHash))?.credentialId,
        collision.input.credentialId);
    });

    await t.test('serializes concurrent rotations and preserves the one-active-credential invariant', async () => {
      const scope = await createTenantOutlet('concurrent-rotate');
      const table = await createTable(scope, 'concurrent-rotate');
      const old = newCredential(scope, table.serviceUnitId, 'concurrent-old');
      assert.ok(await repository.create(old.input));

      const makeRotation = (label: string) => {
        const replacement = newCredential(scope, table.serviceUnitId, label);
        const revokedAt = new Date(Math.max(Date.now(), replacement.input.createdAt.getTime()));
        return repository.rotate({ ...replacement.input, revokedAt });
      };
      const outcomes = await Promise.all([
        makeRotation('concurrent-a'),
        makeRotation('concurrent-b'),
      ]);
      assert.ok(outcomes.every(Boolean), 'each serialized rotation should replace the active credential it observes');

      const rows = await database.query<{ credential_id: string; status: string }>(
        `SELECT credential_id, status FROM service_unit_qr_credentials
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3
         ORDER BY created_at, credential_id`,
        [scope.tenantId, scope.outletId, table.serviceUnitId],
      );
      assert.equal(rows.rows.filter((row) => row.status === 'ACTIVE').length, 1);
      assert.equal(rows.rows.length, 3);
      assert.equal(rows.rows.filter((row) => row.status === 'REVOKED').length, 2);
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
