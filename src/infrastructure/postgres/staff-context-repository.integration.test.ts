import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';
import { PostgresStaffContextRepository } from './staff-context-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgresStaffContextRepository live PostgreSQL integration', {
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
    throw new Error('Refusing destructive integration cleanup against a non-loopback database host.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing destructive integration cleanup against a database not explicitly named as a test database.');
  }

  const database = createPostgresDatabase({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'restaurant-staff-context-integration-tests',
  });
  const repository = new PostgresStaffContextRepository(database);
  const tenantIds = new Set<string>();
  const outletIds = new Set<string>();
  const accountIds = new Set<string>();

  async function createTenant(label: string, status = 'ACTIVE') {
    const tenantId = randomUUID();
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name, status) VALUES ($1, $2, $3)',
      [tenantId, `context-test-${label}-${tenantId}`, status],
    );
    tenantIds.add(tenantId);
    return tenantId;
  }

  async function createOutlet(tenantId: string, label: string, status = 'ACTIVE') {
    const outletId = randomUUID();
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name, status) VALUES ($1, $2, $3, $4)',
      [tenantId, outletId, `context-outlet-${label}-${outletId}`, status],
    );
    outletIds.add(outletId);
    return outletId;
  }

  async function createAccount(tenantId: string, label: string, status = 'ACTIVE') {
    const accountId = randomUUID();
    await database.query(
      `INSERT INTO staff_accounts (
         tenant_id, account_id, email_normalized, password_hash, status, credential_version
       ) VALUES ($1, $2, $3, $4, $5, 1)`,
      [tenantId, accountId, `staff-${accountId}@example.test`, 'integration-only-placeholder-hash', status],
    );
    accountIds.add(accountId);
    return accountId;
  }

  async function createMembership(
    tenantId: string,
    outletId: string,
    accountId: string,
    role = 'manager',
    status = 'ACTIVE',
    authorizationVersion = 1,
  ) {
    await database.query(
      `INSERT INTO staff_outlet_memberships (
         tenant_id, outlet_id, account_id, role, status, authorization_version
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, outletId, accountId, role, status, authorizationVersion],
    );
  }

  async function cleanup(): Promise<void> {
    for (const tenantId of tenantIds) {
      await database.query('DELETE FROM staff_shifts WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM staff_outlet_memberships WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM staff_sessions WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM staff_accounts WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM outlets WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM staff_security_events WHERE tenant_id = $1', [tenantId]);
      await database.query('DELETE FROM tenants WHERE tenant_id = $1', [tenantId]);
    }
  }

  try {
    await t.test('resolves active membership and returns canonical role and authorization version', async () => {
      const tenantId = await createTenant('active-binding');
      const outletId = await createOutlet(tenantId, 'active-binding');
      const accountId = await createAccount(tenantId, 'active-binding');
      await createMembership(tenantId, outletId, accountId, 'waiter', 'ACTIVE', 9);

      const binding = await repository.findActiveBinding({ accountId, outletSelector: outletId });
      assert.deepEqual(binding, {
        tenantId, outletId, role: 'waiter', authorizationVersion: 9,
      });
    });

    await t.test('denies binding resolution for inactive account, tenant, outlet or membership', async () => {
      const cases = [
        { label: 'suspended-account', tenantStatus: 'ACTIVE', outletStatus: 'ACTIVE', accountStatus: 'SUSPENDED', membershipStatus: 'ACTIVE' },
        { label: 'disabled-tenant', tenantStatus: 'DISABLED', outletStatus: 'ACTIVE', accountStatus: 'ACTIVE', membershipStatus: 'ACTIVE' },
        { label: 'suspended-outlet', tenantStatus: 'ACTIVE', outletStatus: 'SUSPENDED', accountStatus: 'ACTIVE', membershipStatus: 'ACTIVE' },
        { label: 'removed-membership', tenantStatus: 'ACTIVE', outletStatus: 'ACTIVE', accountStatus: 'ACTIVE', membershipStatus: 'REMOVED' },
      ];
      for (const item of cases) {
        const tenantId = await createTenant(item.label, item.tenantStatus);
        const outletId = await createOutlet(tenantId, item.label, item.outletStatus);
        const accountId = await createAccount(tenantId, item.label, item.accountStatus);
        await createMembership(tenantId, outletId, accountId, 'manager', item.membershipStatus);
        assert.equal(
          await repository.findActiveBinding({ accountId, outletSelector: outletId }),
          null,
          item.label,
        );
      }
    });

    await t.test('does not resolve an outlet membership belonging to another account or outlet', async () => {
      const tenantId = await createTenant('scope');
      const firstOutlet = await createOutlet(tenantId, 'scope-a');
      const secondOutlet = await createOutlet(tenantId, 'scope-b');
      const firstAccount = await createAccount(tenantId, 'scope-a');
      const secondAccount = await createAccount(tenantId, 'scope-b');
      await createMembership(tenantId, firstOutlet, firstAccount, 'manager');
      await createMembership(tenantId, secondOutlet, secondAccount, 'waiter');

      assert.equal(await repository.findActiveBinding({
        accountId: firstAccount, outletSelector: secondOutlet,
      }), null);
      assert.equal(await repository.findActiveBinding({
        accountId: secondAccount, outletSelector: firstOutlet,
      }), null);
    });

    await t.test('finds only the active shift for the exact staff, tenant and outlet at the requested time', async () => {
      const tenantId = await createTenant('shift');
      const outletId = await createOutlet(tenantId, 'shift');
      const otherOutletId = await createOutlet(tenantId, 'shift-other');
      const accountId = await createAccount(tenantId, 'shift');
      await createMembership(tenantId, outletId, accountId, 'waiter');
      await createMembership(tenantId, otherOutletId, accountId, 'waiter');

      const shiftId = randomUUID();
      const startedAt = new Date(Date.now() - 60_000);
      await database.query(
        `INSERT INTO staff_shifts (
           tenant_id, outlet_id, shift_id, account_id, status, started_at, started_by_account_id
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $4)`,
        [tenantId, outletId, shiftId, accountId, startedAt],
      );

      const found = await repository.findActiveShift({
        accountId, tenantId, outletId, at: Date.now(),
      });
      assert.deepEqual(found, { shiftId });
      assert.equal(await repository.findActiveShift({
        accountId, tenantId, outletId: otherOutletId, at: Date.now(),
      }), null);
      assert.equal(await repository.findActiveShift({
        accountId, tenantId, outletId, at: startedAt.getTime() - 1,
      }), null);
    });

    await t.test('returns null when no active shift exists and after a shift ends', async () => {
      const tenantId = await createTenant('ended-shift');
      const outletId = await createOutlet(tenantId, 'ended-shift');
      const accountId = await createAccount(tenantId, 'ended-shift');
      await createMembership(tenantId, outletId, accountId, 'waiter');

      assert.equal(await repository.findActiveShift({
        accountId, tenantId, outletId, at: Date.now(),
      }), null);

      const shiftId = randomUUID();
      const startedAt = new Date(Date.now() - 120_000);
      const endedAt = new Date(Date.now() - 60_000);
      await database.query(
        `INSERT INTO staff_shifts (
           tenant_id, outlet_id, shift_id, account_id, status, started_at,
           ended_at, started_by_account_id, ended_by_account_id
         ) VALUES ($1, $2, $3, $4, 'ENDED', $5, $6, $4, $4)`,
        [tenantId, outletId, shiftId, accountId, startedAt, endedAt],
      );
      assert.equal(await repository.findActiveShift({
        accountId, tenantId, outletId, at: Date.now(),
      }), null);
    });

    await t.test('rejects malformed identifiers and timestamps before querying', async () => {
      await assert.rejects(
        () => repository.findActiveBinding({ accountId: 'invalid', outletSelector: randomUUID() }),
        (error: unknown) => (error as { code?: string }).code === 'VALIDATION_FAILED',
      );
      await assert.rejects(
        () => repository.findActiveShift({
          accountId: randomUUID(), tenantId: randomUUID(), outletId: randomUUID(), at: Number.NaN,
        }),
        (error: unknown) => (error as { code?: string }).code === 'VALIDATION_FAILED',
      );
    });
  } finally {
    try {
      await cleanup();
    } finally {
      await database.close();
    }
  }
});
