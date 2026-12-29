import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresOrderRepository } from './order-repository.ts';
import { PostgresKitchenTicketRepository } from './kitchen-ticket-repository.ts';
import type { OrderLine, OrderScope } from '../../ordering/ordering.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresKitchenTicketRepository live PostgreSQL integration', {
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
    application_name: 'restaurant-kitchen-ticket-repository-integration-tests',
  });
  const orderRepository = new PostgresOrderRepository(database);
  const kitchenRepository = new PostgresKitchenTicketRepository();
  const tenantIds = new Set<string>();

  interface Fixture {
    scope: OrderScope;
    orderId: string;
    hotStationId: string;
    coldStationId: string;
    lineIds: string[];
    payload: Record<string, unknown>;
  }

  async function createFixture(label: string): Promise<Fixture> {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    const serviceUnitId = randomUUID();
    const serviceUnitSessionId = randomUUID();
    const orderId = randomUUID();
    const hotStationId = randomUUID();
    const coldStationId = randomUUID();

    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'kitchen-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Kitchen Integration Outlet ' + label],
    );
    await database.query(
      `INSERT INTO service_units
        (tenant_id, outlet_id, service_unit_id, unit_type, display_name, status)
       VALUES ($1, $2, $3, 'TABLE', $4, 'ACTIVE')`,
      [tenantId, outletId, serviceUnitId, 'Kitchen Test Table ' + label],
    );
    await database.query(
      `INSERT INTO service_unit_sessions
        (tenant_id, outlet_id, service_unit_id, service_unit_session_id, status, opened_at)
       VALUES ($1, $2, $3, $4, 'OPEN', now() - interval '1 minute')`,
      [tenantId, outletId, serviceUnitId, serviceUnitSessionId],
    );
    await database.query(
      `INSERT INTO kitchen_stations (tenant_id, outlet_id, station_id, name)
       VALUES ($1, $2, $3, 'Hot Kitchen')`,
      [tenantId, outletId, hotStationId],
    );
    await database.query(
      `INSERT INTO kitchen_stations (tenant_id, outlet_id, station_id, name)
       VALUES ($1, $2, $3, 'Cold Kitchen')`,
      [tenantId, outletId, coldStationId],
    );

    const scope: OrderScope = Object.freeze({
      tenantId, outletId, serviceUnitId, serviceUnitType: 'TABLE', serviceUnitSessionId,
    });
    await orderRepository.createDraft({
      ...scope,
      orderId,
      customerInstructions: 'Kitchen integration order',
      createdAt: new Date(Date.now() - 5_000),
    });

    const lines = [
      makeLine(scope, orderId, hotStationId, 'Paneer Bowl', 2),
      makeLine(scope, orderId, hotStationId, 'Dal Fry', 1),
      makeLine(scope, orderId, coldStationId, 'Fruit Salad', 1),
    ];
    let expectedVersion = 1;
    for (const line of lines) {
      const updated = await orderRepository.addLine({
        ...scope, orderId, expectedVersion, line,
      });
      assert.ok(updated, 'fixture order line should be accepted');
      expectedVersion = updated.version;
    }
    const submitted = await orderRepository.submit({
      ...scope, orderId, expectedVersion, submittedAt: new Date(),
    });
    assert.ok(submitted, 'fixture order should be submitted');

    const eventRows = await database.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events
       WHERE tenant_id = $1 AND outlet_id = $2
         AND aggregate_type = 'ORDER' AND aggregate_id = $3
         AND event_type = 'OrderSubmitted'`,
      [tenantId, outletId, orderId],
    );
    assert.equal(eventRows.rows.length, 1, 'submission should produce exactly one event');

    return {
      scope, orderId, hotStationId, coldStationId,
      lineIds: lines.map((line) => line.lineId),
      payload: eventRows.rows[0]!.payload,
    };
  }

  function makeLine(
    scope: OrderScope,
    orderId: string,
    stationId: string,
    itemName: string,
    quantity: number,
  ): OrderLine {
    const lineId = randomUUID();
    const itemId = randomUUID();
    return Object.freeze({
      lineId,
      orderId,
      tenantId: scope.tenantId,
      outletId: scope.outletId,
      quantity,
      unitPriceMinorUnits: 18_000,
      lineTotalMinorUnits: 18_000 * quantity,
      customerInstructions: itemName + ' instructions',
      snapshot: Object.freeze({
        itemId,
        stationId,
        itemName,
        itemDescription: itemName + ' description',
        basePriceMinorUnits: 18_000,
        customizations: Object.freeze([]),
      }),
      status: 'DRAFT',
    });
  }

  async function countTickets(fixture: Fixture): Promise<{ tickets: string; items: string }> {
    const result = await database.query<{ tickets: string; items: string }>(
      `SELECT
         (SELECT count(*)::text FROM kitchen_tickets
          WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3) AS tickets,
         (SELECT count(*)::text FROM kitchen_ticket_items
          WHERE tenant_id = $1 AND outlet_id = $2 AND order_id = $3) AS items`,
      [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
    );
    return result.rows[0]!;
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM kitchen_ticket_items WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM kitchen_tickets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outbox_events WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM order_lines WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM customer_orders WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM service_unit_sessions WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM service_units WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM kitchen_stations WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('splits one submitted order by station and persists original item snapshots', async () => {
      const fixture = await createFixture('station-split');
      const tickets = await database.transaction((transaction) =>
        kitchenRepository.createFromOrderSubmitted(transaction, {
          tenantId: fixture.scope.tenantId,
          outletId: fixture.scope.outletId,
          orderId: fixture.orderId,
          payload: fixture.payload,
        }),
      );

      assert.equal(tickets.length, 2);
      assert.deepEqual(
        tickets.map((ticket) => ticket.stationId).sort(),
        [fixture.coldStationId, fixture.hotStationId].sort(),
      );
      const counts = await countTickets(fixture);
      assert.deepEqual(counts, { tickets: '2', items: '3' });

      const rows = await database.query<{
        station_id: string;
        line_id: string;
        item_name: string;
        quantity: number;
        item_description: string;
      }>(
        `SELECT ticket.station_id, item.line_id, item.item_snapshot->>'itemName' AS item_name,
                item.quantity, item.item_snapshot->>'itemDescription' AS item_description
         FROM kitchen_tickets ticket
         JOIN kitchen_ticket_items item
           ON item.tenant_id = ticket.tenant_id AND item.outlet_id = ticket.outlet_id
          AND item.ticket_id = ticket.ticket_id
         WHERE ticket.tenant_id = $1 AND ticket.outlet_id = $2 AND ticket.order_id = $3
         ORDER BY item.item_snapshot->>'itemName'`,
        [fixture.scope.tenantId, fixture.scope.outletId, fixture.orderId],
      );
      assert.equal(rows.rows.length, 3);
      assert.deepEqual(rows.rows.map((row) => row.item_name), ['Dal Fry', 'Fruit Salad', 'Paneer Bowl']);
      assert.equal(rows.rows.find((row) => row.item_name === 'Paneer Bowl')?.quantity, 2);
      assert.ok(rows.rows.filter((row) => row.station_id === fixture.hotStationId).length === 2);
      assert.ok(rows.rows.filter((row) => row.station_id === fixture.coldStationId).length === 1);
      assert.ok(rows.rows.every((row) => row.item_description.endsWith('description')));
      assert.deepEqual(new Set(rows.rows.map((row) => row.line_id)), new Set(fixture.lineIds));
    });

    await t.test('a failed later item insert rolls back its ticket and earlier item inserts', async () => {
      const fixture = await createFixture('item-insert-rollback');
      const eventLines = (fixture.payload.lines as Array<Record<string, unknown>>);
      const validLine = eventLines[0]!;
      const invalidLine = {
        ...validLine,
        lineId: randomUUID(),
      };
      const payload = {
        ...fixture.payload,
        lines: [validLine, invalidLine],
      };

      await assert.rejects(
        database.transaction((transaction) =>
          kitchenRepository.createFromOrderSubmitted(transaction, {
            tenantId: fixture.scope.tenantId,
            outletId: fixture.scope.outletId,
            orderId: fixture.orderId,
            payload,
          }),
        ),
        (error: unknown) => (error as { code?: string }).code === '23503',
      );
      assert.deepEqual(await countTickets(fixture), { tickets: '0', items: '0' });
    });

    await t.test('PostgreSQL rejects cross-tenant or cross-outlet ticket ownership', async () => {
      const owner = await createFixture('scope-owner');
      const other = await createFixture('scope-other');

      await assert.rejects(
        database.transaction((transaction) =>
          kitchenRepository.createFromOrderSubmitted(transaction, {
            tenantId: other.scope.tenantId,
            outletId: other.scope.outletId,
            orderId: owner.orderId,
            payload: owner.payload,
          }),
        ),
        (error: unknown) => (error as { code?: string }).code === '23503',
      );
      assert.deepEqual(await countTickets(owner), { tickets: '0', items: '0' });
      assert.deepEqual(await countTickets(other), { tickets: '0', items: '0' });
    });

    await t.test('duplicate event delivery cannot create duplicate order-station tickets', async () => {
      const fixture = await createFixture('duplicate-delivery');
      const input = {
        tenantId: fixture.scope.tenantId,
        outletId: fixture.scope.outletId,
        orderId: fixture.orderId,
        payload: fixture.payload,
      };
      await database.transaction((transaction) =>
        kitchenRepository.createFromOrderSubmitted(transaction, input),
      );
      await assert.rejects(
        database.transaction((transaction) =>
          kitchenRepository.createFromOrderSubmitted(transaction, input),
        ),
        (error: unknown) => (error as { code?: string }).code === '23505',
      );
      assert.deepEqual(await countTickets(fixture), { tickets: '2', items: '3' });
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
