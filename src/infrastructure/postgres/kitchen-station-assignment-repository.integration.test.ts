import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { PostgresKitchenStationAssignmentRepository } from './kitchen-station-assignment-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresKitchenStationAssignmentRepository live PostgreSQL integration', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async (t) => {
  let databaseUrl: URL;
  try {
    databaseUrl = new URL(connectionString!);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
    throw new Error('Refusing integration tests: TEST_DATABASE_URL must use PostgreSQL.');
  }

  const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopbackHost = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');

  if (!isLoopbackHost) {
    throw new Error('Refusing integration tests against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing integration tests against a database not explicitly named as a test database.');
  }

  // One checked-out connection and an outer transaction isolate all fixtures.
  // Repository transactions become savepoints, so append-only audit rows can
  // be tested without leaving permanent fixture data in the test database.
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'restaurant-kitchen-station-assignment-integration-tests',
  });
  const client = await pool.connect();
  await client.query('BEGIN');
  let savepointSequence = 0;

  const executor: SqlExecutor = {
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<QueryResult<R>> {
      return client.query<R>(text, [...values]);
    },
  };

  const database: Database = {
    query: executor.query,
    async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
      const savepoint = 'assignment_repo_' + (++savepointSequence);
      await client.query('SAVEPOINT ' + savepoint);
      try {
        const result = await work(executor);
        await client.query('RELEASE SAVEPOINT ' + savepoint);
        return result;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT ' + savepoint);
        await client.query('RELEASE SAVEPOINT ' + savepoint);
        throw error;
      }
    },
    async close(): Promise<void> {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
        await pool.end();
      }
    },
  };

  const repository = new PostgresKitchenStationAssignmentRepository(database);

  interface Fixture {
    tenantId: string;
    outletId: string;
    otherOutletId: string;
    stationId: string;
    actorAccountId: string;
    kitchenAId: string;
    kitchenBId: string;
    waiterId: string;
    removedKitchenId: string;
    otherOutletKitchenId: string;
  }

  async function createFixture(label: string): Promise<Fixture> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    const otherOutletId = randomUUID();
    const stationId = randomUUID();
    const actorId = randomUUID();
    const kitchenAId = randomUUID();
    const kitchenBId = randomUUID();
    const waiterId = randomUUID();
    const removedKitchenId = randomUUID();
    const otherOutletKitchenId = randomUUID();

    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'station-assignment-' + label + '-' + tenantId],
    );
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Station Assignment Outlet ' + label],
    );
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, otherOutletId, 'Station Assignment Other Outlet ' + label],
    );

    const accounts = [
      { id: actorId, role: 'manager', status: 'ACTIVE' },
      { id: kitchenAId, role: 'kitchen', status: 'ACTIVE' },
      { id: kitchenBId, role: 'kitchen', status: 'ACTIVE' },
      { id: waiterId, role: 'waiter', status: 'ACTIVE' },
      { id: removedKitchenId, role: 'kitchen', status: 'REMOVED' },
      { id: otherOutletKitchenId, role: 'kitchen', status: 'ACTIVE' },
    ];

    for (const account of accounts) {
      await database.query(
        `INSERT INTO staff_accounts
           (tenant_id, account_id, email_normalized, password_hash)
         VALUES ($1, $2, $3, 'integration-only-placeholder-hash')`,
        [tenantId, account.id, 'station-' + account.id + '@example.test'],
      );
    }

    for (const account of accounts.slice(0, 5)) {
      await database.query(
        `INSERT INTO staff_outlet_memberships
           (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1, $2, $3, $4, $5)`,
        [tenantId, outletId, account.id, account.role, account.status],
      );
    }
    await database.query(
      `INSERT INTO staff_outlet_memberships
         (tenant_id, outlet_id, account_id, role, status)
       VALUES ($1, $2, $3, 'kitchen', 'ACTIVE')`,
      [tenantId, otherOutletId, otherOutletKitchenId],
    );
    await database.query(
      `INSERT INTO kitchen_stations (tenant_id, outlet_id, station_id, name)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, outletId, stationId, 'Assignment Test Station ' + label],
    );

    return {
      tenantId, outletId, otherOutletId, stationId, actorAccountId: actorId,
      kitchenAId, kitchenBId, waiterId, removedKitchenId, otherOutletKitchenId,
    };
  }

  async function readEvents(fixture: Fixture): Promise<Array<{
    event_id: string;
    staff_account_id: string;
    event_type: string;
  }>> {
    const result = await database.query<{
      staff_account_id: string;
      event_type: string;
    }>(
      `SELECT event_id, staff_account_id, event_type
       FROM kitchen_station_assignment_events
       WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3
       ORDER BY occurred_at, event_id`,
      [fixture.tenantId, fixture.outletId, fixture.stationId],
    );
    return result.rows;
  }

  try {
    await t.test('assigns only active kitchen members and scopes reads to tenant and outlet', async () => {
      const fixture = await createFixture('scope-and-role');
      const changedAt = new Date('2026-12-30T06:00:00.000Z');

      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenAId, fixture.kitchenBId],
        changedAt,
      });

      assert.deepEqual(
        await repository.listForStaff({
          tenantId: fixture.tenantId,
          outletId: fixture.outletId,
          staffAccountId: fixture.kitchenAId,
        }),
        [fixture.stationId],
      );
      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId,
        outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId,
        stationId: fixture.stationId,
      }), true);
      assert.equal(await database.transaction((tx) => repository.canAccessInTransaction({
        tenantId: fixture.tenantId,
        outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId,
        stationId: fixture.stationId,
      }, tx)), true);

      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId,
        outletId: fixture.outletId,
        staffAccountId: fixture.waiterId,
        stationId: fixture.stationId,
      }), false);
      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId,
        outletId: fixture.otherOutletId,
        staffAccountId: fixture.kitchenAId,
        stationId: fixture.stationId,
      }), false);
      assert.deepEqual(await repository.listForStaff({
        tenantId: randomUUID(),
        outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId,
      }), []);

      await assert.rejects(repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.waiterId],
        changedAt: new Date(),
      }), (error: unknown) =>
        (error as { code?: string }).code === 'VALIDATION_FAILED');

      await assert.rejects(repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.removedKitchenId],
        changedAt: new Date(),
      }), (error: unknown) =>
        (error as { code?: string }).code === 'VALIDATION_FAILED');

      await assert.rejects(repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.otherOutletKitchenId],
        changedAt: new Date(),
      }), (error: unknown) =>
        (error as { code?: string }).code === 'VALIDATION_FAILED');

      assert.equal((await readEvents(fixture)).length, 2);
    });

    await t.test('replaces, reactivates and removes assignments while preserving event history', async () => {
      const fixture = await createFixture('history');
      const changedAt = new Date('2026-12-30T06:10:00.000Z');

      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenAId, fixture.kitchenBId],
        changedAt,
      });
      assert.equal((await readEvents(fixture)).length, 2);

      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenBId],
        changedAt: new Date(changedAt.getTime() + 1_000),
      });
      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId, outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId, stationId: fixture.stationId,
      }), false);
      assert.equal((await readEvents(fixture)).length, 3);

      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenAId, fixture.kitchenBId],
        changedAt: new Date(changedAt.getTime() + 2_000),
      });
      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId, outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId, stationId: fixture.stationId,
      }), true);
      assert.equal((await readEvents(fixture)).length, 4);

      const beforeNoop = await readEvents(fixture);
      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenBId, fixture.kitchenAId, fixture.kitchenAId],
        changedAt: new Date(changedAt.getTime() + 3_000),
      });
      assert.deepEqual(await readEvents(fixture), beforeNoop);

      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [],
        changedAt: new Date(changedAt.getTime() + 4_000),
      });
      assert.deepEqual(await repository.listForStaff({
        tenantId: fixture.tenantId, outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId,
      }), []);
      assert.deepEqual(
        (await readEvents(fixture)).map((event) => event.event_type),
        ['ASSIGNED', 'ASSIGNED', 'UNASSIGNED', 'ASSIGNED', 'UNASSIGNED', 'UNASSIGNED'],
      );
    });

    await t.test('inactive stations and inactive memberships immediately lose access', async () => {
      const fixture = await createFixture('inactive');
      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenAId],
        changedAt: new Date(),
      });

      await database.query(
        `UPDATE kitchen_stations SET active = FALSE
         WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3`,
        [fixture.tenantId, fixture.outletId, fixture.stationId],
      );
      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId, outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId, stationId: fixture.stationId,
      }), false);
      assert.deepEqual(await repository.listForStaff({
        tenantId: fixture.tenantId, outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId,
      }), []);

      await database.query(
        `UPDATE kitchen_stations SET active = TRUE
         WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3`,
        [fixture.tenantId, fixture.outletId, fixture.stationId],
      );
      await database.query(
        `UPDATE staff_outlet_memberships SET status = 'SUSPENDED'
         WHERE tenant_id = $1 AND outlet_id = $2 AND account_id = $3`,
        [fixture.tenantId, fixture.outletId, fixture.kitchenAId],
      );
      assert.equal(await repository.canAccess({
        tenantId: fixture.tenantId, outletId: fixture.outletId,
        staffAccountId: fixture.kitchenAId, stationId: fixture.stationId,
      }), false);
    });

    await t.test('failed assignment rolls back and audit history rejects update, delete and truncate', async () => {
      const fixture = await createFixture('rollback-and-audit');

      await assert.rejects(repository.replaceForStation({
        ...fixture,
        actorAccountId: randomUUID(),
        staffAccountIds: [fixture.kitchenAId],
        changedAt: new Date(),
      }), (error: unknown) => (error as { code?: string }).code === '23503');

      const assignmentsAfterFailure = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM kitchen_station_staff_assignments
         WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3 AND active = TRUE`,
        [fixture.tenantId, fixture.outletId, fixture.stationId],
      );
      assert.equal(assignmentsAfterFailure.rows[0]?.count, '0');
      assert.equal((await readEvents(fixture)).length, 0);

      await repository.replaceForStation({
        ...fixture,
        staffAccountIds: [fixture.kitchenAId],
        changedAt: new Date(),
      });
      const event = (await readEvents(fixture))[0]!;

      await assert.rejects(database.transaction((tx) => tx.query(
        `UPDATE kitchen_station_assignment_events
         SET event_type = 'UNASSIGNED'
         WHERE tenant_id = $1 AND outlet_id = $2 AND station_id = $3`,
        [fixture.tenantId, fixture.outletId, fixture.stationId],
      )), (error: unknown) => (error as { code?: string }).code === '55000');

      await assert.rejects(database.transaction((tx) => tx.query(
        `DELETE FROM kitchen_station_assignment_events
         WHERE tenant_id = $1 AND outlet_id = $2 AND event_id = $3`,
        [fixture.tenantId, fixture.outletId, event.event_id],
      )), (error: unknown) => (error as { code?: string }).code === '55000');

      await assert.rejects(database.transaction((tx) => tx.query(
        'TRUNCATE TABLE kitchen_station_assignment_events',
      )), (error: unknown) => (error as { code?: string }).code === '55000');

      assert.equal((await readEvents(fixture)).length, 1);
    });
  } finally {
    await database.close();
  }
});
