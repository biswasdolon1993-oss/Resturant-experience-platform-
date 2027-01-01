import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { argon2id } from 'hash-wasm';
import { createPostgresDatabase } from '../../../src/infrastructure/postgres/database.ts';
import { createApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';

const connectionString = process.env.TEST_DATABASE_URL;
const signingSecret = randomBytes(32).toString('base64url');
const origin = 'http://localhost:3000';
const staffPassword = 'Assistance-Integration-Password-2026!';

test('guest assistance HTTP lifecycle, staff authorization and audit against live PostgreSQL', {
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

  if (!isLoopbackHost) throw new Error('Refusing integration cleanup against a non-loopback database host.');
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing integration cleanup against a database not explicitly named as a test database.');
  }

  const seedDatabase = createPostgresDatabase({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'vyora-assistance-http-integration-seed',
  });
  const tenantId = randomUUID();
  const outletId = randomUUID();
  const unboundOutletId = randomUUID();
  const staffAccountId = randomUUID();
  const sectionId = randomUUID();
  const areaId = randomUUID();
  const serviceUnitId = randomUUID();
  const otherServiceUnitId = randomUUID();
  const primaryCredentialId = randomUUID();
  const otherCredentialId = randomUUID();
  const primaryQrSecret = randomBytes(32).toString('base64url');
  const otherQrSecret = randomBytes(32).toString('base64url');
  const staffEmail = 'assistance-' + staffAccountId + '@example.test';
  let app: Awaited<ReturnType<typeof buildApiApp>> | undefined;

  async function createPasswordHash(): Promise<string> {
    return String(await argon2id({
      password: staffPassword,
      salt: randomBytes(16),
      parallelism: 1,
      iterations: 2,
      memorySize: 19_456,
      hashLength: 32,
      outputType: 'encoded',
    }));
  }

  async function cleanup(): Promise<void> {
    await seedDatabase.transaction(async (tx) => {
      // Test teardown is the only place these append-only guards are disabled.
      // Re-enable them before committing the cleanup transaction.
      await tx.query('ALTER TABLE assistance_request_events DISABLE TRIGGER USER');
      await tx.query('ALTER TABLE waiter_task_events DISABLE TRIGGER USER');
      await tx.query('DELETE FROM assistance_request_events WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM waiter_task_events WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM waiter_tasks WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM assistance_requests WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM service_unit_qr_credentials WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM service_unit_sessions WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM floor_table_positions WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM floor_areas WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM floor_sections WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM service_units WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM staff_shifts WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM staff_sessions WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM staff_outlet_memberships WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM staff_accounts WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await tx.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
      await tx.query('ALTER TABLE assistance_request_events ENABLE TRIGGER USER');
      await tx.query('ALTER TABLE waiter_task_events ENABLE TRIGGER USER');
    });
  }

  try {
    const passwordHash = await createPasswordHash();
    await seedDatabase.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'Assistance HTTP Integration Tenant ' + tenantId],
    );
    await seedDatabase.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3), ($1, $4, $5)',
      [tenantId, outletId, 'Assistance Test Outlet', unboundOutletId, 'Unbound Test Outlet'],
    );
    await seedDatabase.query(
      'INSERT INTO staff_accounts (tenant_id, account_id, email_normalized, password_hash) VALUES ($1, $2, $3, $4)',
      [tenantId, staffAccountId, staffEmail, passwordHash],
    );
    await seedDatabase.query(
      "INSERT INTO staff_outlet_memberships (tenant_id, outlet_id, account_id, role, status) VALUES ($1, $2, $3, 'manager', 'ACTIVE')",
      [tenantId, outletId, staffAccountId],
    );
    await seedDatabase.query(
      "INSERT INTO staff_shifts (tenant_id, outlet_id, shift_id, account_id, status, started_at, started_by_account_id) VALUES ($1, $2, $3, $4, 'ACTIVE', now() - interval '1 minute', $4)",
      [tenantId, outletId, randomUUID(), staffAccountId],
    );

    await seedDatabase.query(
      "INSERT INTO service_units (tenant_id, outlet_id, service_unit_id, unit_type, display_name, status) VALUES ($1, $2, $3, 'TABLE', 'Table A1', 'ACTIVE'), ($1, $2, $4, 'TABLE', 'Table A2', 'ACTIVE')",
      [tenantId, outletId, serviceUnitId, otherServiceUnitId],
    );
    await seedDatabase.query(
      'INSERT INTO floor_sections (tenant_id, outlet_id, section_id, name) VALUES ($1, $2, $3, $4)',
      [tenantId, outletId, sectionId, 'Main Dining'],
    );
    await seedDatabase.query(
      'INSERT INTO floor_areas (tenant_id, outlet_id, area_id, section_id, name, level_name) VALUES ($1, $2, $3, $4, $5, $6)',
      [tenantId, outletId, areaId, sectionId, 'Dining Area', 'Ground'],
    );
    await seedDatabase.query(
      'INSERT INTO floor_table_positions (tenant_id, outlet_id, service_unit_id, area_id, x, y, width, height, rotation_degrees, sort_order) VALUES ($1, $2, $3, $4, 100, 100, 800, 800, 0, 1), ($1, $2, $5, $4, 1100, 100, 800, 800, 0, 2)',
      [tenantId, outletId, serviceUnitId, areaId, otherServiceUnitId],
    );

    const primaryHash = createHash('sha256').update(primaryQrSecret, 'utf8').digest('hex');
    const otherHash = createHash('sha256').update(otherQrSecret, 'utf8').digest('hex');
    await seedDatabase.query(
      "INSERT INTO service_unit_qr_credentials (tenant_id, outlet_id, service_unit_id, credential_id, credential_hash, status, created_at) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', now()), ($1, $2, $6, $7, $8, 'ACTIVE', now())",
      [tenantId, outletId, serviceUnitId, primaryCredentialId, primaryHash,
        otherServiceUnitId, otherCredentialId, otherHash],
    );

    const dependencies = await createApiDependencies({
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 4000,
      logLevel: 'silent',
      databaseUrl: connectionString!,
      guestSessionSigningSecret: signingSecret,
      staffWebOrigins: [origin],
      deviceVerificationMode: 'disabled',
      networkVerificationMode: 'disabled',
      rateLimitIdentitySecret: signingSecret,
      staffIdHmacSecret: signingSecret,
      managerRegistrationOtpPepper: signingSecret,
      webauthnRpId: 'localhost',
      webauthnExpectedOrigin: 'http://localhost:3000',
    });
    const api = await buildApiApp({
      environment: {
        nodeEnv: 'test',
        logLevel: 'silent',
        guestSessionSigningSecret: signingSecret,
        staffWebOrigins: [origin],
      },
      dependencies,
    });
    app = api;

    const primaryInit = await api.inject({
      method: 'POST', url: '/api/v1/guest/sessions/initialize',
      payload: { qrSecret: primaryQrSecret },
    });
    assert.equal(primaryInit.statusCode, 201);
    const guestToken = primaryInit.json<{ token: string }>().token;

    const otherInit = await api.inject({
      method: 'POST', url: '/api/v1/guest/sessions/initialize',
      payload: { qrSecret: otherQrSecret },
    });
    assert.equal(otherInit.statusCode, 201);
    const otherGuestToken = otherInit.json<{ token: string }>().token;

    await t.test('guest assistance requires a verified QR session and strict request body', async () => {
      const unauthenticated = await api.inject({
        method: 'POST', url: '/api/v1/guest/assistance',
        payload: { requestType: 'WAITER' },
      });
      assert.equal(unauthenticated.statusCode, 403);

      const invalid = await api.inject({
        method: 'POST', url: '/api/v1/guest/assistance',
        headers: { authorization: 'Bearer ' + guestToken },
        payload: { requestType: 'WAITER', unexpected: true },
      });
      assert.equal(invalid.statusCode, 400);
    });

    const waiterRequest = await api.inject({
      method: 'POST', url: '/api/v1/guest/assistance',
      headers: { authorization: 'Bearer ' + guestToken },
      payload: { requestType: 'WAITER', customerMessage: 'Please send a waiter.' },
    });
    assert.equal(waiterRequest.statusCode, 201);
    const waiter = waiterRequest.json<{ requestId: string; status: string; serviceUnitId: string }>();
    assert.equal(waiter.status, 'OPEN');
    assert.equal(waiter.serviceUnitId, serviceUnitId);

    await t.test('duplicate active requests collapse to one durable request and task', async () => {
      const duplicate = await api.inject({
        method: 'POST', url: '/api/v1/guest/assistance',
        headers: { authorization: 'Bearer ' + guestToken },
        payload: { requestType: 'WAITER', customerMessage: 'Duplicate click.' },
      });
      assert.equal(duplicate.statusCode, 201);
      assert.equal(duplicate.json<{ requestId: string }>().requestId, waiter.requestId);
      const rows = await seedDatabase.query<{ requests: string; tasks: string }>(
        'SELECT (SELECT count(*)::text FROM assistance_requests WHERE tenant_id=$1 AND request_id=$2) AS requests, (SELECT count(*)::text FROM waiter_tasks WHERE tenant_id=$1 AND source_id=$2) AS tasks',
        [tenantId, waiter.requestId],
      );
      assert.equal(rows.rows[0]?.requests, '1');
      assert.equal(rows.rows[0]?.tasks, '1');
    });

    const billRequest = await api.inject({
      method: 'POST', url: '/api/v1/guest/assistance',
      headers: { authorization: 'Bearer ' + guestToken },
      payload: { requestType: 'BILL', customerMessage: 'Please bring the bill.' },
    });
    assert.equal(billRequest.statusCode, 201);
    const bill = billRequest.json<{ requestId: string; status: string }>();
    assert.equal(bill.status, 'OPEN');

    await t.test('guest can retrieve only requests from its own service-unit session', async () => {
      const own = await api.inject({
        method: 'GET', url: '/api/v1/guest/assistance/' + waiter.requestId,
        headers: { authorization: 'Bearer ' + guestToken },
      });
      assert.equal(own.statusCode, 200);
      assert.equal(own.json<{ requestId: string }>().requestId, waiter.requestId);

      const foreign = await api.inject({
        method: 'GET', url: '/api/v1/guest/assistance/' + waiter.requestId,
        headers: { authorization: 'Bearer ' + otherGuestToken },
      });
      assert.equal(foreign.statusCode, 404);
    });

    await t.test('staff queue requires a real staff session and outlet binding', async () => {
      const anonymous = await api.inject({ method: 'GET', url: '/api/v1/assistance/queue' });
      assert.equal(anonymous.statusCode, 403);

      const csrfResponse = await api.inject({
        method: 'GET', url: '/api/v1/staff/csrf', headers: { origin },
      });
      assert.equal(csrfResponse.statusCode, 200);
      const csrfSetCookie = csrfResponse.headers['set-cookie'];
      const csrfCookieHeader = Array.isArray(csrfSetCookie) ? csrfSetCookie.join('; ') : String(csrfSetCookie);
      const csrfToken = csrfCookieHeader.match(/__Host-staff_csrf=([A-Za-z0-9_-]{43})/)?.[1];
      assert.ok(csrfToken);

      const login = await api.inject({
        method: 'POST', url: '/api/v1/staff/login',
        headers: {
          origin,
          cookie: '__Host-staff_csrf=' + csrfToken,
          'x-csrf-token': csrfToken,
        },
        payload: { identifier: staffEmail, password: staffPassword },
      });
      assert.equal(login.statusCode, 200);
      const loginSetCookie = login.headers['set-cookie'];
      const loginCookies = Array.isArray(loginSetCookie) ? loginSetCookie.join('; ') : String(loginSetCookie);
      const staffToken = loginCookies.match(/__Host-staff_session=([A-Za-z0-9_-]{43})/)?.[1];
      assert.ok(staffToken);

      const staffCookie = '__Host-staff_session=' + staffToken;
      const staffHeaders = { cookie: staffCookie, 'x-outlet-id': outletId };
      const context = await api.inject({
        method: 'GET', url: '/api/v1/staff/context', headers: staffHeaders,
      });
      assert.equal(context.statusCode, 200);
      assert.equal(context.json<{ role: string }>().role, 'manager');

      const queue = await api.inject({
        method: 'GET', url: '/api/v1/assistance/queue', headers: staffHeaders,
      });
      assert.equal(queue.statusCode, 200);
      const queueItems = queue.json<Array<{ requestId: string; requestType: string; status: string }>>();
      assert.deepEqual(queueItems.map((item) => item.requestId).sort(), [waiter.requestId, bill.requestId].sort());

      const unboundOutlet = await api.inject({
        method: 'GET', url: '/api/v1/assistance/queue',
        headers: { ...staffHeaders, 'x-outlet-id': unboundOutletId },
      });
      assert.equal(unboundOutlet.statusCode, 403);

      const detail = await api.inject({
        method: 'GET', url: '/api/v1/assistance/' + waiter.requestId, headers: staffHeaders,
      });
      assert.equal(detail.statusCode, 200);
      assert.equal(detail.json<{ requestId: string }>().requestId, waiter.requestId);

      const noCsrf = await api.inject({
        method: 'POST', url: '/api/v1/assistance/' + waiter.requestId + '/acknowledge',
        headers: staffHeaders,
      });
      assert.equal(noCsrf.statusCode, 403);

      const csrfHeaders = {
        ...staffHeaders,
        origin,
        cookie: staffCookie + '; __Host-staff_csrf=' + csrfToken,
        'x-csrf-token': csrfToken,
      };
      const acknowledged = await api.inject({
        method: 'POST', url: '/api/v1/assistance/' + waiter.requestId + '/acknowledge',
        headers: csrfHeaders,
      });
      assert.equal(acknowledged.statusCode, 200);
      assert.equal(acknowledged.json<{ status: string }>().status, 'ACKNOWLEDGED');

      const resolved = await api.inject({
        method: 'POST', url: '/api/v1/assistance/' + waiter.requestId + '/resolve',
        headers: csrfHeaders,
      });
      assert.equal(resolved.statusCode, 200);
      assert.equal(resolved.json<{ status: string }>().status, 'RESOLVED');

      const finalQueue = await api.inject({
        method: 'GET', url: '/api/v1/assistance/queue', headers: staffHeaders,
      });
      assert.equal(finalQueue.statusCode, 200);
      assert.deepEqual(finalQueue.json<Array<{ requestId: string }>>().map((item) => item.requestId), [bill.requestId]);

      const history = await seedDatabase.query<{ event_type: string; previous_status: string | null; next_status: string }>(
        'SELECT event_type, previous_status, next_status FROM assistance_request_events WHERE tenant_id=$1 AND outlet_id=$2 AND request_id=$3 ORDER BY occurred_at, event_id',
        [tenantId, outletId, waiter.requestId],
      );
      assert.deepEqual(history.rows.map((row) => [row.event_type, row.previous_status, row.next_status]), [
        ['CREATED', null, 'OPEN'],
        ['ACKNOWLEDGED', 'OPEN', 'ACKNOWLEDGED'],
        ['RESOLVED', 'ACKNOWLEDGED', 'RESOLVED'],
      ]);

      const task = await seedDatabase.query<{ task_type: string; status: string }>(
        'SELECT task_type, status FROM waiter_tasks WHERE tenant_id=$1 AND outlet_id=$2 AND source_id=$3',
        [tenantId, outletId, waiter.requestId],
      );
      assert.equal(task.rows[0]?.task_type, 'ASSISTANCE');
      assert.equal(task.rows[0]?.status, 'CANCELLED');

      const taskEvents = await seedDatabase.query<{ event_type: string }>(
        'SELECT event_type FROM waiter_task_events WHERE tenant_id=$1 AND outlet_id=$2 AND task_id=(SELECT task_id FROM waiter_tasks WHERE tenant_id=$1 AND outlet_id=$2 AND source_id=$3) ORDER BY occurred_at, event_id',
        [tenantId, outletId, waiter.requestId],
      );
      assert.deepEqual(taskEvents.rows.map((row) => row.event_type), ['CREATED', 'CANCELLED']);

      const billAck = await api.inject({
        method: 'POST', url: '/api/v1/assistance/' + bill.requestId + '/acknowledge',
        headers: csrfHeaders,
      });
      assert.equal(billAck.statusCode, 200);
      const billResolved = await api.inject({
        method: 'POST', url: '/api/v1/assistance/' + bill.requestId + '/resolve',
        headers: csrfHeaders,
      });
      assert.equal(billResolved.statusCode, 200);
      assert.equal(billResolved.json<{ status: string }>().status, 'RESOLVED');
    });
  } finally {
    if (app) await app.close();
    try {
      await cleanup();
    } finally {
      await seedDatabase.close();
    }
  }
});
