import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresTenancyRepository } from './tenancy-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresTenancyRepository live PostgreSQL integration', {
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
    max: 5,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'restaurant-tenancy-integration-tests',
  });
  const repository = new PostgresTenancyRepository(database);
  const tenantIds = new Set<string>();

  async function createTenant(label: string) {
    const tenant = await repository.createTenant({
      displayName: `integration-${label}-${randomUUID()}`,
    });
    tenantIds.add(tenant.tenantId);
    return tenant;
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('creates and reads tenant and outlet records using database defaults', async () => {
      const tenant = await createTenant('create-read');
      assert.match(tenant.tenantId, /^[0-9a-f-]{36}$/i);
      assert.equal(tenant.status, 'ACTIVE');
      assert.ok(tenant.createdAt instanceof Date);
      assert.ok(tenant.updatedAt instanceof Date);

      const foundTenant = await repository.findTenant(tenant.tenantId);
      assert.equal(foundTenant?.displayName, tenant.displayName);

      const outlet = await repository.createOutlet({
        tenantId: tenant.tenantId,
        displayName: 'Integration Outlet',
      });
      assert.match(outlet.outletId, /^[0-9a-f-]{36}$/i);
      assert.equal(outlet.status, 'ACTIVE');
      assert.equal(outlet.tenantId, tenant.tenantId);
      assert.equal((await repository.findOutlet(tenant.tenantId, outlet.outletId))?.displayName,
        'Integration Outlet');
    });

    await t.test('updates tenant and outlet names and returns persisted values', async () => {
      const tenant = await createTenant('update');
      const outlet = await repository.createOutlet({
        tenantId: tenant.tenantId,
        displayName: 'Before',
      });

      const updatedTenant = await repository.updateTenant(tenant.tenantId, {
        displayName: 'Updated Integration Tenant',
      });
      assert.equal(updatedTenant?.displayName, 'Updated Integration Tenant');

      const updatedOutlet = await repository.updateOutlet(tenant.tenantId, outlet.outletId, {
        displayName: 'After',
      });
      assert.equal(updatedOutlet?.displayName, 'After');
      assert.equal((await repository.findOutlet(tenant.tenantId, outlet.outletId))?.displayName, 'After');
    });

    await t.test('isolates outlets across tenants and returns null for cross-tenant access', async () => {
      const first = await createTenant('scope-a');
      const second = await createTenant('scope-b');
      const outlet = await repository.createOutlet({
        tenantId: first.tenantId,
        displayName: 'Private Outlet',
      });

      assert.equal(await repository.findOutlet(second.tenantId, outlet.outletId), null);
      assert.equal(await repository.updateOutlet(second.tenantId, outlet.outletId, {
        displayName: 'Unauthorized Change',
      }), null);
      assert.equal((await repository.findOutlet(first.tenantId, outlet.outletId))?.displayName,
        'Private Outlet');
      assert.deepEqual((await repository.listOutlets(second.tenantId)).length, 0);
    });

    await t.test('enforces valid outlet status transitions and CLOSED terminal state', async () => {
      const tenant = await createTenant('transitions');
      const outlet = await repository.createOutlet({
        tenantId: tenant.tenantId,
        displayName: 'Lifecycle Outlet',
      });

      assert.equal((await repository.updateOutlet(tenant.tenantId, outlet.outletId, {
        status: 'SUSPENDED',
      }))?.status, 'SUSPENDED');
      assert.equal((await repository.updateOutlet(tenant.tenantId, outlet.outletId, {
        status: 'ACTIVE',
      }))?.status, 'ACTIVE');
      assert.equal((await repository.updateOutlet(tenant.tenantId, outlet.outletId, {
        status: 'CLOSED',
      }))?.status, 'CLOSED');

      await assert.rejects(
        repository.updateOutlet(tenant.tenantId, outlet.outletId, { status: 'ACTIVE' }),
        (error: unknown) => (error as { code?: string }).code === 'CONFLICT_STATE',
      );
      assert.equal((await repository.findOutlet(tenant.tenantId, outlet.outletId))?.status, 'CLOSED');
    });

    await t.test('returns null for missing records and supports empty locked updates', async () => {
      const tenant = await createTenant('empty-missing');
      const outlet = await repository.createOutlet({
        tenantId: tenant.tenantId,
        displayName: 'Unchanged',
      });

      assert.equal(await repository.findTenant(randomUUID()), null);
      assert.equal(await repository.findOutlet(tenant.tenantId, randomUUID()), null);
      assert.equal(await repository.updateOutlet(tenant.tenantId, randomUUID(), {
        displayName: 'Missing',
      }), null);
      assert.equal((await repository.updateOutlet(tenant.tenantId, outlet.outletId, {}))?.displayName,
        'Unchanged');
    });

    await t.test('concurrent outlet update waits for the PostgreSQL row lock', async () => {
      const tenant = await createTenant('concurrency');
      const outlet = await repository.createOutlet({
        tenantId: tenant.tenantId,
        displayName: 'Locked Outlet',
      });

      let signalLocked!: () => void;
      let releaseLock!: () => void;
      const locked = new Promise<void>((resolve) => { signalLocked = resolve; });
      const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });

      const lockHolder = database.transaction(async (tx) => {
        await tx.query(
          'SELECT outlet_id FROM outlets WHERE tenant_id = $1 AND outlet_id = $2 FOR UPDATE',
          [tenant.tenantId, outlet.outletId],
        );
        signalLocked();
        await lockGate;
      });

      await locked;
      let updateSettled = false;
      const concurrentUpdate = repository.updateOutlet(tenant.tenantId, outlet.outletId, {
        displayName: 'Updated After Lock',
      }).then((value) => {
        updateSettled = true;
        return value;
      });

      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(updateSettled, false, 'repository update should wait while another transaction holds FOR UPDATE');
      } finally {
        releaseLock();
        await lockHolder;
      }

      assert.equal((await concurrentUpdate)?.displayName, 'Updated After Lock');
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
