import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from '../../../src/infrastructure/postgres/database.ts';
import { createApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';

const connectionString = process.env.TEST_DATABASE_URL;
const signingSecret = randomBytes(32).toString('base64url');

test('guest QR-to-order HTTP journey against live PostgreSQL', {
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
    throw new Error('Refusing integration cleanup against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing integration cleanup against a database not explicitly named as a test database.');
  }

  const seedDatabase = createPostgresDatabase({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'vyora-guest-orders-http-integration-seed',
  });
  const tenantIds = new Set<string>();
  let app: Awaited<ReturnType<typeof buildApiApp>> | undefined;

  async function createFixture(label: string) {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    const stationId = randomUUID();
    const categoryId = randomUUID();
    const itemId = randomUUID();
    const serviceUnitId = randomUUID();
    const credentialId = randomUUID();
    const qrSecret = randomBytes(32).toString('base64url');
    tenantIds.add(tenantId);

    await seedDatabase.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'guest-http-test-' + label + '-' + tenantId],
    );
    await seedDatabase.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Guest HTTP Test Outlet ' + label],
    );
    await seedDatabase.query(
      'INSERT INTO kitchen_stations (tenant_id, outlet_id, station_id, name) VALUES ($1, $2, $3, $4)',
      [tenantId, outletId, stationId, 'Main Kitchen ' + label],
    );
    await seedDatabase.query(
      'INSERT INTO menu_categories (tenant_id, outlet_id, category_id, name, sort_order) VALUES ($1, $2, $3, $4, 1)',
      [tenantId, outletId, categoryId, 'Main Course'],
    );
    await seedDatabase.query(
      `INSERT INTO menu_items
        (tenant_id, outlet_id, item_id, category_id, station_id, name, description, base_price_minor_units)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1000)`,
      [tenantId, outletId, itemId, categoryId, stationId, 'Paneer Bowl', 'Paneer with rice'],
    );
    await seedDatabase.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO customization_groups
          (tenant_id, outlet_id, item_id, group_id, name, required, min_selections, max_selections)
         VALUES ($1, $2, $3, 'portion', 'Portion', TRUE, 1, 1)`,
        [tenantId, outletId, itemId],
      );
      await tx.query(
        `INSERT INTO customization_options
          (tenant_id, outlet_id, item_id, group_id, option_id, name, price_delta_minor_units, active)
         VALUES ($1, $2, $3, 'portion', 'large', 'Large', 150, TRUE)`,
        [tenantId, outletId, itemId],
      );
    });
    await seedDatabase.query(
      `INSERT INTO service_units
        (tenant_id, outlet_id, service_unit_id, unit_type, display_name, status)
       VALUES ($1, $2, $3, 'TABLE', $4, 'ACTIVE')`,
      [tenantId, outletId, serviceUnitId, 'Table ' + label],
    );
    const credentialHash = createHash('sha256').update(qrSecret, 'utf8').digest('hex');
    await seedDatabase.query(
      `INSERT INTO service_unit_qr_credentials
        (tenant_id, outlet_id, service_unit_id, credential_id, credential_hash, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', now())`,
      [tenantId, outletId, serviceUnitId, credentialId, credentialHash],
    );
    return { tenantId, outletId, serviceUnitId, itemId, credentialId, qrSecret };
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await seedDatabase.query('DELETE FROM outbox_events WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM order_lines WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM customer_orders WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM service_unit_qr_credentials WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM service_unit_sessions WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM service_units WHERE tenant_id = $1', [tenantId]);
      // Deleting the group cascades to its options. Delete the parent first:
      // deleting the final option separately fires the deferred cardinality trigger
      // while the group still exists and correctly rejects an empty group.
      await seedDatabase.query('DELETE FROM customization_groups WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM menu_items WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM menu_categories WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM kitchen_stations WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await seedDatabase.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    const primary = await createFixture('primary');
    const other = await createFixture('other-tenant');

    const dependencies = await createApiDependencies({
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 4000,
      logLevel: 'silent',
      databaseUrl: connectionString!,
      guestSessionSigningSecret: signingSecret,
      staffWebOrigins: ['http://localhost:3000'],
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
        staffWebOrigins: ['http://localhost:3000'],
      },
      dependencies,
    });
    app = api;

    await t.test('rejects guest menu access without a valid session token', async () => {
      const response = await api.inject({ method: 'GET', url: '/api/v1/guest/menu' });
      assert.equal(response.statusCode, 403);
    });

    const initialized = await api.inject({
      method: 'POST',
      url: '/api/v1/guest/sessions/initialize',
      payload: { qrSecret: primary.qrSecret },
    });
    assert.equal(initialized.statusCode, 201);
    const guestToken = initialized.json<{ token: string; serviceUnitId: string; serviceUnitSessionId: string }>().token;
    assert.ok(guestToken);

    await t.test('verified QR session reads only its real outlet menu', async () => {
      const response = await api.inject({
        method: 'GET',
        url: '/api/v1/guest/menu',
        headers: { authorization: 'Bearer ' + guestToken },
      });
      assert.equal(response.statusCode, 200);
      const menu = response.json<{ categories: Array<{ name: string }>; items: Array<{ itemId: string; name: string; customizationGroups: Array<{ options: Array<{ optionId: string }> }> }> }>();
      assert.deepEqual(menu.categories.map((category) => category.name), ['Main Course']);
      assert.equal(menu.items.length, 1);
      assert.equal(menu.items[0]?.itemId, primary.itemId);
      assert.equal(menu.items[0]?.customizationGroups[0]?.options[0]?.optionId, 'large');
      assert.equal(menu.items.some((item) => item.itemId === other.itemId), false);
    });

    const draftResponse = await api.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { authorization: 'Bearer ' + guestToken },
      payload: { customerInstructions: 'Please serve fresh' },
    });
    assert.equal(draftResponse.statusCode, 201);
    const draft = draftResponse.json<{ orderId: string; status: string; version: number }>();
    assert.equal(draft.status, 'DRAFT');
    assert.equal(draft.version, 1);

    await t.test('rejects unavailable customizations without persisting a line', async () => {
      const response = await api.inject({
        method: 'POST',
        url: '/api/v1/orders/' + draft.orderId + '/lines',
        headers: { authorization: 'Bearer ' + guestToken },
        payload: {
          itemId: primary.itemId,
          quantity: 1,
          customizations: [{ groupId: 'portion', optionIds: ['not-an-option'] }],
        },
      });
      assert.equal(response.statusCode, 400);
      const persisted = await seedDatabase.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM order_lines WHERE order_id = $1',
        [draft.orderId],
      );
      assert.equal(persisted.rows[0]?.count, '0');
    });

    const lineResponse = await api.inject({
      method: 'POST',
      url: '/api/v1/orders/' + draft.orderId + '/lines',
      headers: { authorization: 'Bearer ' + guestToken },
      payload: {
        itemId: primary.itemId,
        quantity: 2,
        customizations: [{ groupId: 'portion', optionIds: ['large'] }],
        customerInstructions: 'Sauce on the side',
      },
    });
    assert.equal(lineResponse.statusCode, 200);
    const withLine = lineResponse.json<{ version: number; subtotalMinorUnits: number; lines: Array<{ lineTotalMinorUnits: number; status: string }> }>();
    assert.equal(withLine.version, 2);
    assert.equal(withLine.subtotalMinorUnits, 2300);
    assert.equal(withLine.lines[0]?.lineTotalMinorUnits, 2300);
    assert.equal(withLine.lines[0]?.status, 'DRAFT');

    const submitResponse = await api.inject({
      method: 'POST',
      url: '/api/v1/orders/' + draft.orderId + '/submit',
      headers: { authorization: 'Bearer ' + guestToken },
    });
    assert.equal(submitResponse.statusCode, 200);
    const submitted = submitResponse.json<{ status: string; version: number; lines: Array<{ status: string }> }>();
    assert.equal(submitted.status, 'SUBMITTED');
    assert.equal(submitted.version, 3);
    assert.equal(submitted.lines[0]?.status, 'SUBMITTED');

    await t.test('retrieves the submitted order for its owning guest session only', async () => {
      const own = await api.inject({
        method: 'GET',
        url: '/api/v1/orders/' + draft.orderId,
        headers: { authorization: 'Bearer ' + guestToken },
      });
      assert.equal(own.statusCode, 200);
      assert.equal(own.json<{ status: string }>().status, 'SUBMITTED');

      const otherInitialized = await api.inject({
        method: 'POST',
        url: '/api/v1/guest/sessions/initialize',
        payload: { qrSecret: other.qrSecret },
      });
      assert.equal(otherInitialized.statusCode, 201);
      const otherToken = otherInitialized.json<{ token: string }>().token;
      const foreign = await api.inject({
        method: 'GET',
        url: '/api/v1/orders/' + draft.orderId,
        headers: { authorization: 'Bearer ' + otherToken },
      });
      assert.equal(foreign.statusCode, 404);
    });

    await t.test('revoked QR credentials cannot initialize a new guest session', async () => {
      await seedDatabase.query(
        `UPDATE service_unit_qr_credentials
         SET status = 'REVOKED', revoked_at = now()
         WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3 AND credential_id = $4`,
        [primary.tenantId, primary.outletId, primary.serviceUnitId, primary.credentialId],
      );
      const response = await api.inject({
        method: 'POST',
        url: '/api/v1/guest/sessions/initialize',
        payload: { qrSecret: primary.qrSecret },
      });
      assert.notEqual(response.statusCode, 201);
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
