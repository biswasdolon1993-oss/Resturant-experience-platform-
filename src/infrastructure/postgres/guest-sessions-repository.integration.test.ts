import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresGuestSessionsRepository } from './guest-sessions-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresGuestSessionsRepository live PostgreSQL integration', {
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
    application_name: 'restaurant-guest-sessions-integration-tests',
  });
  const repository = new PostgresGuestSessionsRepository(database);
  const tenantIds = new Set<string>();

  async function createTenantOutlet(label: string): Promise<{ tenantId: string; outletId: string }> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'guest-session-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Integration Outlet ' + label],
    );
    return { tenantId, outletId };
  }

  async function createTable(scope: { tenantId: string; outletId: string }, name = 'Table 1') {
    return repository.createServiceUnit({
      ...scope,
      serviceUnitId: randomUUID(),
      unitType: 'TABLE',
      displayName: name,
      createdAt: new Date(),
    });
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM service_unit_sessions WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM service_units WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('creates, lists and finds service units within tenant/outlet scope', async () => {
      const first = await createTenantOutlet('scope-a');
      const second = await createTenantOutlet('scope-b');
      const table = await createTable(first, 'Window Table');

      assert.equal(table.tenantId, first.tenantId);
      assert.equal(table.outletId, first.outletId);
      assert.equal(table.unitType, 'TABLE');
      assert.equal(table.status, 'ACTIVE');
      assert.ok(table.createdAt instanceof Date);
      assert.ok(table.updatedAt instanceof Date);
      assert.equal((await repository.findServiceUnit(first.tenantId, first.outletId, table.serviceUnitId))?.displayName,
        'Window Table');
      assert.deepEqual((await repository.listServiceUnits(first.tenantId, first.outletId))
        .map((unit) => unit.serviceUnitId), [table.serviceUnitId]);

      assert.equal(await repository.findServiceUnit(second.tenantId, second.outletId, table.serviceUnitId), null);
      assert.deepEqual(await repository.listServiceUnits(second.tenantId, second.outletId), []);
    });

    await t.test('opens, reads, closes and reopens a table session while preserving history', async () => {
      const scope = await createTenantOutlet('lifecycle');
      const table = await createTable(scope);
      const openedAt = new Date(Date.now() - 5_000);
      const firstSessionId = randomUUID();

      const opened = await repository.openSession({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: firstSessionId,
        openedAt,
      });
      assert.equal(opened?.status, 'OPEN');
      assert.equal(opened?.serviceUnitId, table.serviceUnitId);
      assert.equal((await repository.findOpenSession(scope.tenantId, scope.outletId, table.serviceUnitId))
        ?.serviceUnitSessionId, firstSessionId);
      assert.equal((await repository.findSession(scope.tenantId, scope.outletId, firstSessionId))?.status, 'OPEN');

      const closedAt = new Date();
      const closed = await repository.closeSession({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: firstSessionId,
        closedAt,
      });
      assert.equal(closed?.status, 'CLOSED');
      assert.equal(closed?.closedAt?.getTime(), closedAt.getTime());
      assert.equal(await repository.findOpenSession(scope.tenantId, scope.outletId, table.serviceUnitId), null);
      assert.equal(await repository.closeSession({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: firstSessionId,
        closedAt: new Date(),
      }), null);
      assert.equal((await repository.findSession(scope.tenantId, scope.outletId, firstSessionId))?.status, 'CLOSED');

      const secondSessionId = randomUUID();
      const reopened = await repository.openSession({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: secondSessionId,
        openedAt: new Date(),
      });
      assert.equal(reopened?.serviceUnitSessionId, secondSessionId);
      assert.equal(reopened?.status, 'OPEN');
      assert.equal((await repository.findSession(scope.tenantId, scope.outletId, firstSessionId))?.status, 'CLOSED');
    });

    await t.test('rejects inactive tables and isolates session reads across tenants', async () => {
      const first = await createTenantOutlet('inactive-a');
      const second = await createTenantOutlet('inactive-b');
      const table = await createTable(first);
      await database.query(
        "UPDATE service_units SET status = 'INACTIVE' WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3",
        [first.tenantId, first.outletId, table.serviceUnitId],
      );

      assert.equal(await repository.openSession({
        ...first,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: randomUUID(),
        openedAt: new Date(),
      }), null);
      assert.equal(await repository.findServiceUnit(second.tenantId, second.outletId, table.serviceUnitId), null);

      await database.query(
        "UPDATE service_units SET status = 'ACTIVE' WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3",
        [first.tenantId, first.outletId, table.serviceUnitId],
      );
      const sessionId = randomUUID();
      const session = await repository.openSession({
        ...first,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: sessionId,
        openedAt: new Date(),
      });
      assert.ok(session);
      assert.equal(await repository.findSession(second.tenantId, second.outletId, sessionId), null);
      assert.equal(await repository.findOpenSession(second.tenantId, second.outletId, table.serviceUnitId), null);
      assert.equal(await repository.openSession({
        ...second,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: randomUUID(),
        openedAt: new Date(),
      }), null);
    });

    await t.test('serializes concurrent opens so only one OPEN session exists per table', async () => {
      const scope = await createTenantOutlet('concurrency');
      const table = await createTable(scope);
      const openedAt = new Date();
      const outcomes = await Promise.all([
        repository.openSession({
          ...scope,
          serviceUnitId: table.serviceUnitId,
          serviceUnitSessionId: randomUUID(),
          openedAt,
        }),
        repository.openSession({
          ...scope,
          serviceUnitId: table.serviceUnitId,
          serviceUnitSessionId: randomUUID(),
          openedAt,
        }),
      ]);

      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.equal(outcomes.filter((value) => value === null).length, 1);
      const persisted = await repository.findOpenSession(scope.tenantId, scope.outletId, table.serviceUnitId);
      assert.ok(persisted);
      assert.equal(persisted.status, 'OPEN');
      const count = await database.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM service_unit_sessions WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3 AND status = 'OPEN'",
        [scope.tenantId, scope.outletId, table.serviceUnitId],
      );
      assert.equal(count.rows[0]?.count, '1');
    });

    await t.test('does not close a session with a timestamp before it opened', async () => {
      const scope = await createTenantOutlet('invalid-close-time');
      const table = await createTable(scope);
      const openedAt = new Date();
      const sessionId = randomUUID();
      const opened = await repository.openSession({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: sessionId,
        openedAt,
      });
      assert.ok(opened);

      const result = await repository.closeSession({
        ...scope,
        serviceUnitId: table.serviceUnitId,
        serviceUnitSessionId: sessionId,
        closedAt: new Date(openedAt.getTime() - 1),
      });
      assert.equal(result, null);
      assert.equal((await repository.findSession(scope.tenantId, scope.outletId, sessionId))?.status, 'OPEN');
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
