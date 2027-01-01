import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { createPostgresDatabase } from './database.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('tenant-level Owner invariants hold in PostgreSQL', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async () => {
  let databaseUrl: URL;
  try {
    databaseUrl = new URL(connectionString!);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
    throw new Error('TEST_DATABASE_URL must use PostgreSQL.');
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

  const database = createPostgresDatabase({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'restaurant-tenant-owner-integration-tests',
  });
  const rollback = new Error('ROLLBACK_TENANT_OWNER_TEST_FIXTURE');

  try {
    await assert.rejects(database.transaction(async (tx) => {
      const tenantId = randomUUID();
      const secondTenantId = randomUUID();
      const firstOutletId = randomUUID();
      const secondOutletId = randomUUID();
      const otherTenantOutletId = randomUUID();
      const ownerAccountId = randomUUID();
      const otherAccountId = randomUUID();
      const otherTenantAccountId = randomUUID();

      await tx.query(
        'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
        [tenantId, `owner-test-${tenantId}`],
      );
      await tx.query(
        'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
        [secondTenantId, 'owner-test-' + secondTenantId],
      );
      await tx.query(
        'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
        [tenantId, firstOutletId, 'Owner Test Outlet One'],
      );
      await tx.query(
        'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
        [secondTenantId, otherTenantOutletId, 'Other Tenant Outlet'],
      );
      await tx.query(
        `INSERT INTO staff_accounts
          (tenant_id, account_id, email_normalized, password_hash)
         VALUES ($1,$2,$3,$4),($1,$5,$6,$4)`,
        [tenantId, ownerAccountId, `owner-${ownerAccountId}@example.test`,
          'integration-only-placeholder-hash', otherAccountId, `other-${otherAccountId}@example.test`],
      );

      await tx.query(
        'INSERT INTO staff_accounts (tenant_id, account_id, email_normalized, password_hash) VALUES ($1,$2,$3,$4)',
        [secondTenantId, otherTenantAccountId, 'other-tenant-' + otherTenantAccountId + '@example.test', 'integration-only-placeholder-hash'],
      );

      const ownerActivationRegistryId = randomUUID();
      await tx.query(
        `INSERT INTO staff_id_registry
          (registry_id, tenant_id, outlet_id, invitation_kind,
           identifier_fingerprint, fingerprint_key_version, activation_secret_hash,
           permitted_role, status, expires_at, redeemed_account_id, redeemed_at)
         VALUES ($1,$2,$3,'OWNER_ACTIVATION',$4,1,$5,'owner','REDEEMED',
                 now() + interval '1 day',$6,now())`,
        [ownerActivationRegistryId, tenantId, firstOutletId, 'a'.repeat(64),
          '$argon2id
      );
      await tx.query(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [tenantId, ownerAccountId, ownerActivationRegistryId, firstOutletId],
      );
      await tx.query(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      // The database trigger must provision the tenant Owner on outlets created later.
      await tx.query(
        'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
        [tenantId, secondOutletId, 'Owner Test Outlet Two'],
      );
      const memberships = await tx.query(
        `SELECT outlet_id FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND account_id=$2 AND role='owner' AND status='ACTIVE'
         ORDER BY outlet_id`,
        [tenantId, ownerAccountId],
      );
      assert.equal(memberships.rows.length, 2);

      async function assertDatabaseRejects(sql: string, values: readonly unknown[]): Promise<void> {
        await tx.query('SAVEPOINT expected_owner_guard_failure');
        let rejected = false;
        try {
          await tx.query(sql, values);
        } catch {
          rejected = true;
        }
        await tx.query('ROLLBACK TO SAVEPOINT expected_owner_guard_failure');
        await tx.query('RELEASE SAVEPOINT expected_owner_guard_failure');
        assert.equal(rejected, true, 'database trigger should reject the ownership violation');
      }

      // New Owner rows cannot bypass activation by inserting a tenant/account pair.
      await assertDatabaseRejects(
        'INSERT INTO tenant_owners (tenant_id, account_id) VALUES ($1,$2)',
        [secondTenantId, otherTenantAccountId],
      );

      const unredeemedRegistryId = randomUUID();
      await tx.query(
        `INSERT INTO staff_id_registry
          (registry_id, tenant_id, outlet_id, invitation_kind,
           identifier_fingerprint, fingerprint_key_version, activation_secret_hash,
           permitted_role, status, expires_at)
         VALUES ($1,$2,$3,'OWNER_ACTIVATION',$4,1,$5,'owner','ISSUED',
                 now() + interval '1 day')`,
        [unredeemedRegistryId, secondTenantId, otherTenantOutletId, 'b'.repeat(64),
          '$argon2id
      );
      await assertDatabaseRejects(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [secondTenantId, otherTenantAccountId, unredeemedRegistryId, otherTenantOutletId],
      );

      await assertDatabaseRejects(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, secondOutletId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships SET role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );
      await assertDatabaseRejects(
        'UPDATE tenant_owners SET account_id=$2 WHERE tenant_id=$1',
        [tenantId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships
         SET tenant_id=$4, outlet_id=$5, account_id=$6, role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId, secondTenantId, otherTenantOutletId, otherTenantAccountId],
      );
      await assertDatabaseRejects(
        `DELETE FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      throw rollback;
    }), (error: unknown) => error === rollback);
  } finally {
    await database.close();
  }
});
 + 'x'.repeat(90), ownerAccountId],
      );
      await tx.query(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [tenantId, ownerAccountId, ownerActivationRegistryId, firstOutletId],
      );
      await tx.query(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      // The database trigger must provision the tenant Owner on outlets created later.
      await tx.query(
        'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
        [tenantId, secondOutletId, 'Owner Test Outlet Two'],
      );
      const memberships = await tx.query(
        `SELECT outlet_id FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND account_id=$2 AND role='owner' AND status='ACTIVE'
         ORDER BY outlet_id`,
        [tenantId, ownerAccountId],
      );
      assert.equal(memberships.rows.length, 2);

      async function assertDatabaseRejects(sql: string, values: readonly unknown[]): Promise<void> {
        await tx.query('SAVEPOINT expected_owner_guard_failure');
        let rejected = false;
        try {
          await tx.query(sql, values);
        } catch {
          rejected = true;
        }
        await tx.query('ROLLBACK TO SAVEPOINT expected_owner_guard_failure');
        await tx.query('RELEASE SAVEPOINT expected_owner_guard_failure');
        assert.equal(rejected, true, 'database trigger should reject the ownership violation');
      }

      // New Owner rows cannot bypass activation by inserting a tenant/account pair.
      await assertDatabaseRejects(
        'INSERT INTO tenant_owners (tenant_id, account_id) VALUES ($1,$2)',
        [secondTenantId, otherTenantAccountId],
      );

      const unredeemedRegistryId = randomUUID();
      await tx.query(
        `INSERT INTO staff_id_registry
          (registry_id, tenant_id, outlet_id, invitation_kind,
           identifier_fingerprint, fingerprint_key_version, activation_secret_hash,
           permitted_role, status, expires_at)
         VALUES ($1,$2,$3,'OWNER_ACTIVATION',$4,1,$5,'owner','ISSUED',
                 now() + interval '1 day')`,
        [unredeemedRegistryId, secondTenantId, otherTenantOutletId, 'b'.repeat(64),
          '$argon2id$integration-test-placeholder'],
      );
      await assertDatabaseRejects(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [secondTenantId, otherTenantAccountId, unredeemedRegistryId, otherTenantOutletId],
      );

      await assertDatabaseRejects(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, secondOutletId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships SET role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );
      await assertDatabaseRejects(
        'UPDATE tenant_owners SET account_id=$2 WHERE tenant_id=$1',
        [tenantId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships
         SET tenant_id=$4, outlet_id=$5, account_id=$6, role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId, secondTenantId, otherTenantOutletId, otherTenantAccountId],
      );
      await assertDatabaseRejects(
        `DELETE FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      throw rollback;
    }), (error: unknown) => error === rollback);
  } finally {
    await database.close();
  }
});
 + 'x'.repeat(90)],
      );
      await assertDatabaseRejects(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [secondTenantId, otherTenantAccountId, unredeemedRegistryId, otherTenantOutletId],
      );

      await assertDatabaseRejects(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, secondOutletId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships SET role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );
      await assertDatabaseRejects(
        'UPDATE tenant_owners SET account_id=$2 WHERE tenant_id=$1',
        [tenantId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships
         SET tenant_id=$4, outlet_id=$5, account_id=$6, role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId, secondTenantId, otherTenantOutletId, otherTenantAccountId],
      );
      await assertDatabaseRejects(
        `DELETE FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      throw rollback;
    }), (error: unknown) => error === rollback);
  } finally {
    await database.close();
  }
});
 + 'x'.repeat(90), ownerAccountId],
      );
      await tx.query(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [tenantId, ownerAccountId, ownerActivationRegistryId, firstOutletId],
      );
      await tx.query(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      // The database trigger must provision the tenant Owner on outlets created later.
      await tx.query(
        'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
        [tenantId, secondOutletId, 'Owner Test Outlet Two'],
      );
      const memberships = await tx.query(
        `SELECT outlet_id FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND account_id=$2 AND role='owner' AND status='ACTIVE'
         ORDER BY outlet_id`,
        [tenantId, ownerAccountId],
      );
      assert.equal(memberships.rows.length, 2);

      async function assertDatabaseRejects(sql: string, values: readonly unknown[]): Promise<void> {
        await tx.query('SAVEPOINT expected_owner_guard_failure');
        let rejected = false;
        try {
          await tx.query(sql, values);
        } catch {
          rejected = true;
        }
        await tx.query('ROLLBACK TO SAVEPOINT expected_owner_guard_failure');
        await tx.query('RELEASE SAVEPOINT expected_owner_guard_failure');
        assert.equal(rejected, true, 'database trigger should reject the ownership violation');
      }

      // New Owner rows cannot bypass activation by inserting a tenant/account pair.
      await assertDatabaseRejects(
        'INSERT INTO tenant_owners (tenant_id, account_id) VALUES ($1,$2)',
        [secondTenantId, otherTenantAccountId],
      );

      const unredeemedRegistryId = randomUUID();
      await tx.query(
        `INSERT INTO staff_id_registry
          (registry_id, tenant_id, outlet_id, invitation_kind,
           identifier_fingerprint, fingerprint_key_version, activation_secret_hash,
           permitted_role, status, expires_at)
         VALUES ($1,$2,$3,'OWNER_ACTIVATION',$4,1,$5,'owner','ISSUED',
                 now() + interval '1 day')`,
        [unredeemedRegistryId, secondTenantId, otherTenantOutletId, 'b'.repeat(64),
          '$argon2id$integration-test-placeholder'],
      );
      await assertDatabaseRejects(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id)
         VALUES ($1,$2,$3,$4)`,
        [secondTenantId, otherTenantAccountId, unredeemedRegistryId, otherTenantOutletId],
      );

      await assertDatabaseRejects(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'owner','ACTIVE')`,
        [tenantId, secondOutletId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships SET role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );
      await assertDatabaseRejects(
        'UPDATE tenant_owners SET account_id=$2 WHERE tenant_id=$1',
        [tenantId, otherAccountId],
      );
      await assertDatabaseRejects(
        `UPDATE staff_outlet_memberships
         SET tenant_id=$4, outlet_id=$5, account_id=$6, role='manager'
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId, secondTenantId, otherTenantOutletId, otherTenantAccountId],
      );
      await assertDatabaseRejects(
        `DELETE FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3`,
        [tenantId, firstOutletId, ownerAccountId],
      );

      throw rollback;
    }), (error: unknown) => error === rollback);
  } finally {
    await database.close();
  }
});
