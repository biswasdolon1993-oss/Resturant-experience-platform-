import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresGuestSessionsRepository } from './guest-sessions-repository.ts';
import { PostgresGuestQrCredentialsRepository } from './guest-qr-credentials-repository.ts';
import { GuestSessionInitializationService } from '../../guest-sessions/guest-session-initialization.ts';
import { verifyGuestSessionToken } from '../../guest-sessions/guest-session-tokens.ts';

const connectionString = process.env.TEST_DATABASE_URL;
const signingSecret = randomBytes(32);

test('GuestSessionInitializationService live PostgreSQL integration', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async (t) => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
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
    application_name: 'restaurant-guest-session-initialization-integration-tests',
  });
  const units = new PostgresGuestSessionsRepository(database);
  const credentials = new PostgresGuestQrCredentialsRepository(database);
  const tenantIds = new Set<string>();

  async function createScope(label: string) {
    const tenantId = randomUUID();
    const outletId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'guest-init-test-' + label + '-' + tenantId],
    );
    tenantIds.add(tenantId);
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Guest Init Integration Outlet ' + label],
    );
    return { tenantId, outletId };
  }

  async function createFixture(label: string) {
    const scope = await createScope(label);
    const table = await units.createServiceUnit({
      ...scope,
      serviceUnitId: randomUUID(),
      unitType: 'TABLE',
      displayName: 'Guest Init ' + label,
      createdAt: new Date(),
    });
    const rawQrSecret = randomBytes(32).toString('base64url');
    const credentialHash = createHash('sha256').update(rawQrSecret, 'utf8').digest('hex');
    const credential = await credentials.create({
      ...scope,
      serviceUnitId: table.serviceUnitId,
      credentialId: randomUUID(),
      credentialHash,
      createdAt: new Date(),
    });
    assert.ok(credential, 'active TABLE should accept a QR credential');
    const service = new GuestSessionInitializationService(
      credentials,
      units,
      signingSecret,
    );
    return { ...scope, table, rawQrSecret, credentialHash, credential, service };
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
    await t.test('initializes a real QR credential into an OPEN PostgreSQL session and issues a bound token', async () => {
      const fixture = await createFixture('first-scan');
      const result = await fixture.service.initialize(fixture.rawQrSecret);

      const claims = verifyGuestSessionToken(result.token, signingSecret, {
        tenantId: fixture.tenantId,
        outletId: fixture.outletId,
        serviceUnitId: fixture.table.serviceUnitId,
        serviceUnitSessionId: result.serviceUnitSessionId,
      });
      assert.ok(claims, 'issued token should verify against its exact database-backed scope');
      assert.equal(claims.tenantId, fixture.tenantId);
      assert.equal(claims.outletId, fixture.outletId);
      assert.equal(claims.serviceUnitId, fixture.table.serviceUnitId);
      assert.equal(claims.serviceUnitSessionId, result.serviceUnitSessionId);
      assert.ok(claims.expiresAt > claims.issuedAt);
      assert.ok(claims.expiresAt - claims.issuedAt <= 5 * 60 * 1000);

      const persisted = await units.findSession(
        fixture.tenantId, fixture.outletId, result.serviceUnitSessionId,
      );
      assert.equal(persisted?.status, 'OPEN');
      assert.equal(persisted?.serviceUnitId, fixture.table.serviceUnitId);

      const storedHash = await database.query<{ credential_hash: string }>(
        'SELECT credential_hash FROM service_unit_qr_credentials WHERE credential_id = $1',
        [fixture.credential.credentialId],
      );
      assert.equal(storedHash.rows[0]?.credential_hash, fixture.credentialHash);
      assert.equal(storedHash.rows.some((row) => row.credential_hash === fixture.rawQrSecret), false);
    });

    await t.test('repeated scans reuse the same OPEN session instead of creating duplicates', async () => {
      const fixture = await createFixture('repeat-scan');
      const first = await fixture.service.initialize(fixture.rawQrSecret);
      const second = await fixture.service.initialize(fixture.rawQrSecret);

      assert.equal(second.serviceUnitSessionId, first.serviceUnitSessionId);
      const count = await database.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM service_unit_sessions WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3 AND status = 'OPEN'",
        [fixture.tenantId, fixture.outletId, fixture.table.serviceUnitId],
      );
      assert.equal(count.rows[0]?.count, '1');
    });

    await t.test('concurrent scans converge on one persisted OPEN session and matching tokens', async () => {
      const fixture = await createFixture('concurrent-scans');
      const [first, second] = await Promise.all([
        fixture.service.initialize(fixture.rawQrSecret),
        fixture.service.initialize(fixture.rawQrSecret),
      ]);

      assert.equal(first.serviceUnitSessionId, second.serviceUnitSessionId);
      for (const result of [first, second]) {
        assert.ok(verifyGuestSessionToken(result.token, signingSecret, {
          tenantId: fixture.tenantId,
          outletId: fixture.outletId,
          serviceUnitId: fixture.table.serviceUnitId,
          serviceUnitSessionId: first.serviceUnitSessionId,
        }));
      }
      const count = await database.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM service_unit_sessions WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3 AND status = 'OPEN'",
        [fixture.tenantId, fixture.outletId, fixture.table.serviceUnitId],
      );
      assert.equal(count.rows[0]?.count, '1');
    });

    await t.test('revoked QR credentials cannot initialize another guest session', async () => {
      const fixture = await createFixture('revoked-qr');
      const revokedAt = new Date();
      const revoked = await credentials.revoke({
        tenantId: fixture.tenantId,
        outletId: fixture.outletId,
        serviceUnitId: fixture.table.serviceUnitId,
        credentialId: fixture.credential.credentialId,
        revokedAt,
      });
      assert.equal(revoked?.status, 'REVOKED');
      await assert.rejects(fixture.service.initialize(fixture.rawQrSecret), /invalid or unavailable/);
      assert.equal(await credentials.findActiveByHash(fixture.credentialHash), null);
      assert.equal(await units.findOpenSession(
        fixture.tenantId, fixture.outletId, fixture.table.serviceUnitId,
      ), null);
    });

    await t.test('inactive tables cannot initialize guest sessions even with an active QR credential', async () => {
      const fixture = await createFixture('inactive-table');
      await database.query(
        "UPDATE service_units SET status = 'INACTIVE' WHERE tenant_id = $1 AND outlet_id = $2 AND service_unit_id = $3",
        [fixture.tenantId, fixture.outletId, fixture.table.serviceUnitId],
      );

      await assert.rejects(fixture.service.initialize(fixture.rawQrSecret), /invalid or unavailable/);
      assert.equal(await units.findOpenSession(
        fixture.tenantId, fixture.outletId, fixture.table.serviceUnitId,
      ), null);
    });

    await t.test('a closed session is not reused; a later valid scan opens a new session', async () => {
      const fixture = await createFixture('closed-session');
      const first = await fixture.service.initialize(fixture.rawQrSecret);
      const closed = await units.closeSession({
        tenantId: fixture.tenantId,
        outletId: fixture.outletId,
        serviceUnitId: fixture.table.serviceUnitId,
        serviceUnitSessionId: first.serviceUnitSessionId,
        closedAt: new Date(),
      });
      assert.equal(closed?.status, 'CLOSED');

      const second = await fixture.service.initialize(fixture.rawQrSecret);
      assert.notEqual(second.serviceUnitSessionId, first.serviceUnitSessionId);
      assert.equal((await units.findSession(
        fixture.tenantId, fixture.outletId, first.serviceUnitSessionId,
      ))?.status, 'CLOSED');
      assert.equal((await units.findSession(
        fixture.tenantId, fixture.outletId, second.serviceUnitSessionId,
      ))?.status, 'OPEN');
    });

    await t.test('unknown QR secrets cannot initialize a session', async () => {
      const fixture = await createFixture('unknown-qr');
      const unknownSecret = randomBytes(32).toString('base64url');
      await assert.rejects(fixture.service.initialize(unknownSecret), /invalid or unavailable/);
      assert.equal(await units.findOpenSession(
        fixture.tenantId, fixture.outletId, fixture.table.serviceUnitId,
      ), null);
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
