import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { argon2id } from 'hash-wasm';
import { createPostgresDatabase } from '../../../src/infrastructure/postgres/database.ts';
import { createApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';

const connectionString = process.env.TEST_DATABASE_URL;
const signingSecret = randomBytes(32).toString('base64url');
const origin = 'http://localhost:3000';
const password = 'Waiter-Kitchen-Integration-Password-2026!';

test('waiter and kitchen HTTP workflows against live PostgreSQL', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async (t) => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');
  if (!loopback) throw new Error('Refusing integration cleanup against a non-loopback database host.');
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing integration cleanup against a database not explicitly named as a test database.');
  }

  const db = createPostgresDatabase({
    connectionString, max: 5, connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000, application_name: 'vyora-waiter-kitchen-http-integration',
  });
  const tenantId = randomUUID();
  const outletId = randomUUID();
  const unboundOutletId = randomUUID();
  const managerId = randomUUID();
  const waiterId = randomUUID();
  const kitchenId = randomUUID();
  const staff = [
    { id: managerId, role: 'manager' as const },
    { id: waiterId, role: 'waiter' as const },
    { id: kitchenId, role: 'kitchen' as const },
  ];
  const emails = new Map(staff.map((entry) => [entry.role, entry.role + '-' + tenantId + '@example.test']));
  const sectionA = randomUUID(), sectionB = randomUUID();
  const areaA = randomUUID(), areaB = randomUUID();
  const unitA = randomUUID(), unitB = randomUUID();
  const sessionA = randomUUID(), sessionB = randomUUID();
  const requestA = randomUUID(), requestB = randomUUID();
  const taskA = randomUUID(), taskB = randomUUID();
  const stationA = randomUUID(), stationB = randomUUID();
  const orderA = randomUUID(), orderB = randomUUID();
  const lineA = randomUUID(), lineB = randomUUID();
  const ticketA = randomUUID(), ticketB = randomUUID();
  const ticketItemA = randomUUID(), ticketItemB = randomUUID();
  const now = new Date();
  const earlier = new Date(now.getTime() - 120_000);
  let app: Awaited<ReturnType<typeof buildApiApp>> | undefined;

  async function passwordHash(): Promise<string> {
    return String(await argon2id({
      password, salt: randomBytes(16), parallelism: 1, iterations: 2,
      memorySize: 19_456, hashLength: 32, outputType: 'encoded',
    }));
  }

  async function login(role: 'manager' | 'waiter' | 'kitchen') {
    const csrf = await app!.inject({ method: 'GET', url: '/api/v1/staff/csrf', headers: { origin } });
    assert.equal(csrf.statusCode, 200);
    const csrfToken = csrf.json<{ csrfToken: string }>().csrfToken;
    const loginResponse = await app!.inject({
      method: 'POST', url: '/api/v1/staff/login',
      headers: { origin, cookie: '__Host-staff_csrf=' + csrfToken, 'x-csrf-token': csrfToken },
      payload: { identifier: emails.get(role), password },
    });
    assert.equal(loginResponse.statusCode, 200, role + ' login failed: ' + loginResponse.body);
    const setCookie = loginResponse.headers['set-cookie'];
    const cookies = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    const sessionToken = cookies.match(/__Host-staff_session=([A-Za-z0-9_-]{43})/)?.[1];
    assert.ok(sessionToken);
    return {
      csrfToken,
      cookie: '__Host-staff_session=' + sessionToken,
      headers: { cookie: '__Host-staff_session=' + sessionToken, 'x-outlet-id': outletId },
      mutationHeaders: {
        origin, cookie: '__Host-staff_session=' + sessionToken + '; __Host-staff_csrf=' + csrfToken,
        'x-csrf-token': csrfToken, 'x-outlet-id': outletId,
      },
    };
  }

  async function cleanup() {
    await db.transaction(async (tx) => {
      for (const table of [
        'waiter_task_events', 'kitchen_station_assignment_events', 'order_line_serving_audit',
      ]) await tx.query('ALTER TABLE ' + table + ' DISABLE TRIGGER USER');
      await tx.query('DELETE FROM outbox_events WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM waiter_task_events WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM waiter_tasks WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM assistance_request_events WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM assistance_requests WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM kitchen_station_assignment_events WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM kitchen_station_staff_assignments WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM order_line_serving_audit WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM kitchen_ticket_items WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM kitchen_tickets WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM order_lines WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM customer_orders WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM service_unit_sessions WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM floor_section_waiter_assignments WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM floor_table_positions WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM floor_outlet_versions WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM floor_areas WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM floor_sections WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM service_units WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM kitchen_stations WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM staff_shifts WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM staff_sessions WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM staff_outlet_memberships WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM staff_accounts WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM outlets WHERE tenant_id=$1', [tenantId]);
      await tx.query('DELETE FROM tenants WHERE tenant_id=$1', [tenantId]);
      for (const table of [
        'waiter_task_events', 'kitchen_station_assignment_events', 'order_line_serving_audit',
      ]) await tx.query('ALTER TABLE ' + table + ' ENABLE TRIGGER USER');
    });
  }

  try {
    const hash = await passwordHash();
    await db.query('INSERT INTO tenants (tenant_id,display_name) VALUES ($1,$2)', [tenantId, 'Waiter Kitchen Test ' + tenantId]);
    await db.query(
      'INSERT INTO outlets (tenant_id,outlet_id,display_name) VALUES ($1,$2,$3),($1,$4,$5)',
      [tenantId, outletId, 'Main Test Outlet', unboundOutletId, 'Unbound Outlet'],
    );
    for (const entry of staff) {
      await db.query(
        'INSERT INTO staff_accounts (tenant_id,account_id,email_normalized,password_hash) VALUES ($1,$2,$3,$4)',
        [tenantId, entry.id, emails.get(entry.role), hash],
      );
      await db.query(
        'INSERT INTO staff_outlet_memberships (tenant_id,outlet_id,account_id,role,status) VALUES ($1,$2,$3,$4,\'ACTIVE\')',
        [tenantId, outletId, entry.id, entry.role],
      );
      await db.query(
        "INSERT INTO staff_shifts (tenant_id,outlet_id,shift_id,account_id,status,started_at,started_by_account_id) VALUES ($1,$2,$3,$4,'ACTIVE',$5,$4)",
        [tenantId, outletId, randomUUID(), entry.id, earlier],
      );
    }

    await db.query(
      "INSERT INTO service_units (tenant_id,outlet_id,service_unit_id,unit_type,display_name,status) VALUES ($1,$2,$3,'TABLE','Table A1','ACTIVE'),($1,$2,$4,'TABLE','Table B1','ACTIVE')",
      [tenantId, outletId, unitA, unitB],
    );
    await db.query(
      'INSERT INTO service_unit_sessions (tenant_id,outlet_id,service_unit_id,service_unit_session_id,status,opened_at,created_at) VALUES ($1,$2,$3,$4,\'OPEN\',$5,$5),($1,$2,$6,$7,\'OPEN\',$5,$5)',
      [tenantId, outletId, unitA, sessionA, earlier, unitB, sessionB],
    );
    await db.query(
      'INSERT INTO floor_sections (tenant_id,outlet_id,section_id,name) VALUES ($1,$2,$3,$4),($1,$2,$5,$6)',
      [tenantId, outletId, sectionA, 'Section A', sectionB, 'Section B'],
    );
    await db.query(
      'INSERT INTO floor_areas (tenant_id,outlet_id,area_id,section_id,name,level_name) VALUES ($1,$2,$3,$4,$5,$6),($1,$2,$7,$8,$9,$6)',
      [tenantId, outletId, areaA, sectionA, 'Area A', 'Ground', areaB, sectionB, 'Area B'],
    );
    await db.query(
      'INSERT INTO floor_table_positions (tenant_id,outlet_id,service_unit_id,area_id,x,y,width,height,rotation_degrees,sort_order) VALUES ($1,$2,$3,$4,100,100,800,800,0,1),($1,$2,$5,$6,100,100,800,800,0,1)',
      [tenantId, outletId, unitA, areaA, unitB, areaB],
    );
    await db.query(
      'INSERT INTO floor_section_waiter_assignments (tenant_id,outlet_id,section_id,waiter_account_id,assigned_by_account_id) VALUES ($1,$2,$3,$4,$5)',
      [tenantId, outletId, sectionA, waiterId, managerId],
    );
    await db.query(
      'INSERT INTO floor_outlet_versions (tenant_id,outlet_id) VALUES ($1,$2)',
      [tenantId, outletId],
    );

    await db.query(
      "INSERT INTO assistance_requests (tenant_id,outlet_id,request_id,service_unit_id,service_unit_session_id,request_type,customer_message,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'WAITER','Please send a waiter.','OPEN',$6,$6),($1,$2,$7,$8,$9,'BILL','Please bring the bill.','OPEN',$6,$6)",
      [tenantId, outletId, requestA, unitA, sessionA, earlier, requestB, unitB, sessionB],
    );
    await db.query(
      "INSERT INTO waiter_tasks (tenant_id,outlet_id,task_id,service_unit_id,service_unit_session_id,source_type,source_id,task_type,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'ASSISTANCE_REQUEST',$6,'ASSISTANCE','OPEN',$7,$7),($1,$2,$8,$9,$10,'ASSISTANCE_REQUEST',$11,'BILL','OPEN',$7,$7)",
      [tenantId, outletId, taskA, unitA, sessionA, requestA, earlier, taskB, unitB, sessionB, requestB],
    );
    await db.query(
      "INSERT INTO waiter_task_events (tenant_id,outlet_id,task_id,actor_type,event_type,previous_status,next_status,occurred_at) VALUES ($1,$2,$3,'SYSTEM','CREATED',NULL,'OPEN',$4),($1,$2,$5,'SYSTEM','CREATED',NULL,'OPEN',$4)",
      [tenantId, outletId, taskA, earlier, taskB],
    );

    await db.query(
      'INSERT INTO kitchen_stations (tenant_id,outlet_id,station_id,name) VALUES ($1,$2,$3,$4),($1,$2,$5,$6)',
      [tenantId, outletId, stationA, 'Hot Kitchen', stationB, 'Cold Kitchen'],
    );
    await db.query(
      "INSERT INTO customer_orders (tenant_id,outlet_id,order_id,service_unit_id,service_unit_session_id,status,version,subtotal_minor_units,created_at,updated_at,submitted_at) VALUES ($1,$2,$3,$4,$5,'SUBMITTED',2,1000,$6,$7,$7),($1,$2,$8,$9,$10,'SUBMITTED',2,1000,$6,$7,$7)",
      [tenantId, outletId, orderA, unitA, sessionA, earlier, now, orderB, unitB, sessionB],
    );
    await db.query(
      `INSERT INTO order_lines (tenant_id,outlet_id,order_id,line_id,quantity,unit_price_minor_units,line_total_minor_units,item_snapshot,status,created_at) VALUES ($1,$2,$3,$4,1,1000,1000,
        '{"itemId":"00000000-0000-4000-8000-000000000001","stationId":"00000000-0000-4000-8000-000000000002","itemName":"Test item","itemDescription":"","basePriceMinorUnits":1000,"customizations":[]}'::jsonb,
        'READY',$5),
        ($1,$2,$6,$7,1,1000,1000,
        '{"itemId":"00000000-0000-4000-8000-000000000001","stationId":"00000000-0000-4000-8000-000000000002","itemName":"Test item","itemDescription":"","basePriceMinorUnits":1000,"customizations":[]}'::jsonb,
        'READY',$5)`,
      [tenantId, outletId, orderA, lineA, earlier, orderB, lineB],
    );
    await db.query(
      "INSERT INTO kitchen_tickets (tenant_id,outlet_id,ticket_id,order_id,station_id,status,queued_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'QUEUED',$6,$6,$6),($1,$2,$7,$8,$9,'QUEUED',$6,$6,$6)",
      [tenantId, outletId, ticketA, orderA, stationA, earlier, ticketB, orderB, stationB],
    );
    await db.query(
      "INSERT INTO kitchen_ticket_items (tenant_id,outlet_id,ticket_id,order_id,ticket_item_id,line_id,quantity,unit_price_minor_units,line_total_minor_units,item_snapshot,created_at) VALUES ($1,$2,$3,$4,$5,$6,1,1000,1000,'{}'::jsonb,$7),($1,$2,$8,$9,$10,$11,1,1000,1000,'{}'::jsonb,$7)",
      [tenantId, outletId, ticketA, orderA, ticketItemA, lineA, earlier, ticketB, orderB, ticketItemB, lineB],
    );

    const dependencies = await createApiDependencies({
      nodeEnv: 'test', host: '127.0.0.1', port: 4000, logLevel: 'silent',
      databaseUrl: connectionString!, guestSessionSigningSecret: signingSecret, staffWebOrigins: [origin],
      deviceVerificationMode: 'disabled', networkVerificationMode: 'disabled',
      rateLimitIdentitySecret: signingSecret, staffIdHmacSecret: signingSecret,
      managerRegistrationOtpPepper: signingSecret,
      webauthnRpId: 'localhost',
      webauthnExpectedOrigin: 'http://localhost:3000',
    });
    app = await buildApiApp({
      environment: { nodeEnv: 'test', logLevel: 'silent', guestSessionSigningSecret: signingSecret, staffWebOrigins: [origin] },
      dependencies,
    });

    const manager = await login('manager');
    const waiter = await login('waiter');
    const kitchen = await login('kitchen');

    await t.test('waiter queue is restricted to assigned floor sections', async () => {
      const anonymous = await app!.inject({ method: 'GET', url: '/api/v1/waiter/tasks' });
      assert.equal(anonymous.statusCode, 403);
      const queue = await app!.inject({ method: 'GET', url: '/api/v1/waiter/tasks', headers: waiter.headers });
      assert.equal(queue.statusCode, 200, queue.body);
      const values = queue.json<Array<{ taskId: string; status: string }>>();
      assert.deepEqual(values.map((value) => value.taskId), [taskA]);
      const foreignOutlet = await app!.inject({
        method: 'GET', url: '/api/v1/waiter/tasks',
        headers: { ...waiter.headers, 'x-outlet-id': unboundOutletId },
      });
      assert.equal(foreignOutlet.statusCode, 403);
    });

    await t.test('manager dashboard and floor map expose verified outlet data', async () => {
      const dashboard = await app!.inject({
        method: 'GET', url: '/api/v1/manager/dashboard', headers: manager.headers,
      });
      assert.equal(dashboard.statusCode, 200, dashboard.body);
      const snapshot = dashboard.json<{floor:{configuredTables:number};orders:{submittedOrders:number;readyLines:number};assistance:{open:number};waiterTasks:{open:number}}>();
      assert.equal(snapshot.floor.configuredTables, 2);
      assert.equal(snapshot.orders.submittedOrders, 2);
      assert.equal(snapshot.orders.readyLines, 2);
      assert.equal(snapshot.assistance.open, 2);
      assert.equal(snapshot.waiterTasks.open, 2);

      const managerMap = await app!.inject({
        method: 'GET', url: '/api/v1/floor/map', headers: manager.headers,
      });
      assert.equal(managerMap.statusCode, 200, managerMap.body);
      assert.equal(managerMap.json<{tables:unknown[]}>().tables.length, 2);
      const waiterMap = await app!.inject({
        method: 'GET', url: '/api/v1/floor/map', headers: waiter.headers,
      });
      assert.equal(waiterMap.statusCode, 200, waiterMap.body);
      assert.equal(waiterMap.json<{tables:unknown[]}>().tables.length, 1);

      const waiterAssistance = await app!.inject({
        method: 'GET', url: '/api/v1/assistance/queue', headers: waiter.headers,
      });
      assert.equal(waiterAssistance.statusCode, 200, waiterAssistance.body);
      assert.deepEqual(waiterAssistance.json<Array<{requestId:string}>>().map(value=>value.requestId),[requestA]);
    });

    await t.test('waiter confirms and completes a task with append-only history', async () => {
      const noCsrf = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/tasks/' + taskA + '/confirm', headers: waiter.headers,
      });
      assert.equal(noCsrf.statusCode, 403);
      const confirmed = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/tasks/' + taskA + '/confirm', headers: waiter.mutationHeaders,
      });
      assert.equal(confirmed.statusCode, 200, confirmed.body);
      assert.equal(confirmed.json<{ status: string }>().status, 'CONFIRMED');
      const completed = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/tasks/' + taskA + '/complete', headers: waiter.mutationHeaders,
      });
      assert.equal(completed.statusCode, 200, completed.body);
      assert.equal(completed.json<{ status: string }>().status, 'DONE');
      const history = await db.query<{ event_type: string; next_status: string }>(
        'SELECT event_type,next_status FROM waiter_task_events WHERE tenant_id=$1 AND outlet_id=$2 AND task_id=$3 ORDER BY occurred_at,event_id',
        [tenantId, outletId, taskA],
      );
      assert.deepEqual(history.rows.map((row) => [row.event_type, row.next_status]), [
        ['CREATED', 'OPEN'], ['CONFIRMED', 'CONFIRMED'], ['DONE', 'DONE'],
      ]);
      const hidden = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/tasks/' + taskB + '/confirm', headers: waiter.mutationHeaders,
      });
      assert.equal(hidden.statusCode, 404);
    });

    await t.test('manager assigns kitchen station and kitchen staff sees only assigned tickets', async () => {
      const assigned = await app!.inject({
        method: 'PUT', url: '/api/v1/manager/kitchen/stations/' + stationA + '/assignments',
        headers: manager.mutationHeaders, payload: { staffAccountIds: [kitchenId] },
      });
      assert.equal(assigned.statusCode, 200, assigned.body);
      const tickets = await app!.inject({
        method: 'GET', url: '/api/v1/kitchen/tickets', headers: kitchen.headers,
      });
      assert.equal(tickets.statusCode, 200, tickets.body);
      const values = tickets.json<Array<{ ticketId: string; status: string }>>();
      assert.deepEqual(values.map((value) => value.ticketId), [ticketA]);
      const managerTickets = await app!.inject({
        method: 'GET', url: '/api/v1/kitchen/tickets', headers: manager.headers,
      });
      assert.equal(managerTickets.statusCode, 200, managerTickets.body);
      assert.deepEqual(managerTickets.json<Array<{ ticketId: string }>>().map((value) => value.ticketId).sort(), [ticketA, ticketB].sort());
    });

    await t.test('kitchen starts and marks ready only tickets in its assigned station', async () => {
      const denied = await app!.inject({
        method: 'POST', url: '/api/v1/kitchen/tickets/' + ticketB + '/start', headers: kitchen.mutationHeaders,
      });
      assert.equal(denied.statusCode, 403);
      const start = await app!.inject({
        method: 'POST', url: '/api/v1/kitchen/tickets/' + ticketA + '/start', headers: kitchen.mutationHeaders,
      });
      assert.equal(start.statusCode, 200, start.body);
      assert.equal(start.json<{ status: string }>().status, 'IN_PREPARATION');
      const ready = await app!.inject({
        method: 'POST', url: '/api/v1/kitchen/tickets/' + ticketA + '/ready', headers: kitchen.mutationHeaders,
      });
      assert.equal(ready.statusCode, 200, ready.body);
      assert.equal(ready.json<{ status: string }>().status, 'READY');
      const persisted = await db.query<{ status: string }>(
        'SELECT status FROM kitchen_tickets WHERE tenant_id=$1 AND outlet_id=$2 AND ticket_id=$3',
        [tenantId, outletId, ticketA],
      );
      assert.equal(persisted.rows[0]?.status, 'READY');
      const events = await db.query<{ event_type: string; aggregate_sequence: string }>(
        "SELECT event_type,aggregate_sequence::text FROM outbox_events WHERE tenant_id=$1 AND outlet_id=$2 AND aggregate_id=$3 ORDER BY aggregate_sequence",
        [tenantId, outletId, ticketA],
      );
      assert.deepEqual(events.rows.map((row) => [row.event_type, row.aggregate_sequence]), [
        ['TicketStatusChanged', '1'], ['TicketStatusChanged', '2'],
      ]);
    });

    await t.test('ready-order queue follows waiter floor assignment and manager outlet scope', async () => {
      const waiterQueue = await app!.inject({
        method: 'GET', url: '/api/v1/waiter/orders/ready', headers: waiter.headers,
      });
      assert.equal(waiterQueue.statusCode, 200, waiterQueue.body);
      assert.deepEqual(waiterQueue.json<Array<{ orderId: string }>>().map(value => value.orderId), [orderA]);
      const managerQueue = await app!.inject({
        method: 'GET', url: '/api/v1/waiter/orders/ready', headers: manager.headers,
      });
      assert.equal(managerQueue.statusCode, 200, managerQueue.body);
      assert.deepEqual(managerQueue.json<Array<{ orderId: string }>>().map(value => value.orderId).sort(), [orderA, orderB].sort());
    });

    await t.test('waiter serving requires assigned table scope and is idempotent', async () => {
      const missingKey = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/orders/' + orderA + '/lines/' + lineA + '/serve',
        headers: waiter.mutationHeaders,
      });
      assert.equal(missingKey.statusCode, 400);
      const key = randomUUID();
      const served = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/orders/' + orderA + '/lines/' + lineA + '/serve',
        headers: { ...waiter.mutationHeaders, 'idempotency-key': key },
      });
      assert.equal(served.statusCode, 200, served.body);
      assert.ok(served.json<{ lines: Array<{ lineId: string; status: string }> }>().lines.some((line) => line.lineId === lineA && line.status === 'SERVED'));
      const remainingReady = await app!.inject({
        method: 'GET', url: '/api/v1/waiter/orders/ready', headers: waiter.headers,
      });
      assert.equal(remainingReady.statusCode, 200, remainingReady.body);
      assert.equal(remainingReady.json<Array<{ orderId: string }>>().some(value => value.orderId === orderA), false);
      const retry = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/orders/' + orderA + '/lines/' + lineA + '/serve',
        headers: { ...waiter.mutationHeaders, 'idempotency-key': key },
      });
      assert.equal(retry.statusCode, 200, retry.body);
      const audit = await db.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM order_line_serving_audit WHERE tenant_id=$1 AND outlet_id=$2 AND line_id=$3',
        [tenantId, outletId, lineA],
      );
      assert.equal(audit.rows[0]?.count, '1');
      const foreignServe = await app!.inject({
        method: 'POST', url: '/api/v1/waiter/orders/' + orderB + '/lines/' + lineB + '/serve',
        headers: { ...waiter.mutationHeaders, 'idempotency-key': randomUUID() },
      });
      assert.equal(foreignServe.statusCode, 403);
    });
  } finally {
    if (app) await app.close();
    try { await cleanup(); } finally { await db.close(); }
  }
});
