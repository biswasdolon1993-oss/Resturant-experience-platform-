import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { argon2id } from 'hash-wasm';
import { createPostgresDatabase } from './database.ts';
import { PostgresManagerRegistrationRepository } from './manager-registration-repository.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('Manager registration repository commits activation atomically and rolls back partial activation', {
  skip: !connectionString
    ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.'
    : false,
}, async () => {
  const databaseUrl = new URL(connectionString!);
  const databaseName = databaseUrl.pathname.replace(/^\/+/, '');
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopbackHost = hostname === 'localhost'
    || (isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127)
    || (isIP(hostname) === 6 && hostname === '::1');
  if (!isLoopbackHost) throw new Error('Refusing Manager repository integration cleanup against a non-loopback database host.');
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing Manager repository integration cleanup against a database not explicitly named as a test database.');
  }

  const database = createPostgresDatabase({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'vyora-manager-registration-repository-integration',
  });
  const repository = new PostgresManagerRegistrationRepository(database);
  const tenantId = randomUUID();
  const outletId = randomUUID();
  const ownerAccountId = randomUUID();
  const registryIds = [randomUUID(), randomUUID()];
  const invitationIds: string[] = [];
  const ownerEmail = 'manager-repository-owner-' + tenantId + '@example.test';
  const emails = [
    'manager-repository-first-' + tenantId + '@example.test',
    'manager-repository-second-' + tenantId + '@example.test',
  ];
  const managerIds = ['VYR-MGR-A1B2C3D4', 'VYR-MGR-E5F6A7B8'];
  const credentialId = 'vyora-integration-credential-' + tenantId;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  async function activationHash(secret: string): Promise<string> {
    return String(await argon2id({
      password: secret,
      salt: Buffer.from('vyora-manager-integration-salt'),
      parallelism: 1,
      iterations: 2,
      memorySize: 19_456,
      hashLength: 32,
      outputType: 'encoded',
    }));
  }

  async function issue(index: number) {
    const invitationId = randomUUID();
    invitationIds.push(invitationId);
    await repository.issueInvitation({
      registryId: registryIds[index]!,
      tenantId,
      outletId,
      issuedByAccountId: ownerAccountId,
      tokenHash: createHash('sha256').update('token-' + index + tenantId).digest('hex'),
      identifierFingerprint: createHash('sha256').update('manager-id-' + index + tenantId).digest('hex'),
      fingerprintKeyVersion: 1,
      activationSecretHash: await activationHash('high-entropy-test-secret-' + index + tenantId),
      managerId: managerIds[index]!,
      authorizedEmail: emails[index]!,
      expiresAt,
    });
    const found = await repository.findByTokenHash(
      createHash('sha256').update('token-' + index + tenantId).digest('hex'),
    );
    assert.ok(found);
    return found;
  }

  async function verifyEmailAndPasskey(invitationId: string, index: number): Promise<void> {
    const sentAt = new Date();
    assert.equal(await repository.setFullNameAndOtp({
      invitationId,
      fullName: index === 0 ? 'First Manager' : 'Second Manager',
      otpHash: createHash('sha256').update('otp-' + index).digest('hex'),
      otpExpiresAt: new Date(sentAt.getTime() + 10 * 60 * 1000),
      sentAt,
      resendAfter: new Date(sentAt.getTime() + 45_000),
    }), true);
    assert.equal(await repository.verifyOtpAtomically({
      invitationId,
      candidateOtpHash: createHash('sha256').update('otp-' + index).digest('hex'),
      at: new Date(),
      maxAttempts: 5,
    }), true);
    const challenge = Buffer.from('manager-registration-challenge-' + index).toString('base64url');
    const challengeAt = new Date();
    assert.equal(await repository.saveWebAuthnChallenge({
      invitationId,
      challenge,
      expiresAt: new Date(challengeAt.getTime() + 5 * 60 * 1000),
      at: challengeAt,
    }), true);
    assert.equal(await repository.markWebAuthnVerified({
      invitationId,
      expectedChallenge: challenge,
      credentialId,
      publicKey: new Uint8Array(32).fill(index + 1),
      signCount: 0,
      transports: ['internal'],
      at: new Date(),
    }), true);
  }

  try {
    await database.query(
      'INSERT INTO tenants (tenant_id, display_name) VALUES ($1, $2)',
      [tenantId, 'Manager Registration Repository Test ' + tenantId],
    );
    await database.query(
      'INSERT INTO outlets (tenant_id, outlet_id, display_name) VALUES ($1, $2, $3)',
      [tenantId, outletId, 'Manager Registration Test Outlet'],
    );
    await database.query(
      'INSERT INTO staff_accounts (tenant_id, account_id, email_normalized, password_hash) VALUES ($1, $2, $3, $4)',
      [tenantId, ownerAccountId, ownerEmail, 'integration-owner-hash'],
    );
    await database.query(
      "INSERT INTO staff_outlet_memberships (tenant_id, outlet_id, account_id, role, status) VALUES ($1, $2, $3, 'owner', 'ACTIVE')",
      [tenantId, outletId, ownerAccountId],
    );

    const first = await issue(0);
    await verifyEmailAndPasskey(first.invitationId, 0);
    const activated = await repository.completeRegistration({
      invitationId: first.invitationId,
      pinHash: 'argon2id-manager-pin-hash-first',
      at: new Date(),
    });
    assert.ok(activated);
    assert.equal(activated.managerId, managerIds[0]);

    const firstAccount = await database.query<{ account_id: string; password_hash: string }>(
      'SELECT account_id, password_hash FROM staff_accounts WHERE tenant_id=$1 AND email_normalized=$2',
      [tenantId, emails[0]],
    );
    assert.equal(firstAccount.rows.length, 1);
    assert.equal(firstAccount.rows[0]?.password_hash, 'argon2id-manager-pin-hash-first');

    const firstMembership = await database.query<{ role: string }>(
      'SELECT role FROM staff_outlet_memberships WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3',
      [tenantId, outletId, activated.accountId],
    );
    assert.equal(firstMembership.rows[0]?.role, 'manager');

    const firstCredential = await database.query<{ credential_id: string; key_bytes: number }>(
      'SELECT credential_id, octet_length(public_key) AS key_bytes FROM staff_webauthn_credentials WHERE credential_id=$1',
      [credentialId],
    );
    assert.equal(firstCredential.rows[0]?.credential_id, credentialId);
    assert.equal(firstCredential.rows[0]?.key_bytes, 32);

    const second = await issue(1);
    await verifyEmailAndPasskey(second.invitationId, 1);
    await assert.rejects(
      () => repository.completeRegistration({
        invitationId: second.invitationId,
        pinHash: 'argon2id-manager-pin-hash-second',
        at: new Date(),
      }),
    );

    const rollbackState = await database.query<{
      accounts: string;
      memberships: string;
      profiles: string;
      registry_status: string;
      invitation_status: string;
    }>(
      `SELECT
        (SELECT count(*)::text FROM staff_accounts WHERE tenant_id=$1 AND email_normalized=$2) AS accounts,
        (SELECT count(*)::text FROM staff_outlet_memberships WHERE tenant_id=$1 AND outlet_id=$3 AND role='manager') AS memberships,
        (SELECT count(*)::text FROM staff_manager_profiles WHERE tenant_id=$1 AND manager_id=$4) AS profiles,
        (SELECT status FROM staff_id_registry WHERE registry_id=$5) AS registry_status,
        (SELECT status FROM manager_registration_invitations WHERE invitation_id=$6) AS invitation_status`,
      [tenantId, emails[1], outletId, managerIds[1], registryIds[1], second.invitationId],
    );
    assert.deepEqual(rollbackState.rows[0], {
      accounts: '0',
      memberships: '1',
      profiles: '0',
      registry_status: 'ISSUED',
      invitation_status: 'WEBAUTHN_VERIFIED',
    });
  } finally {
    try {
      await database.transaction(async (tx) => {
        await tx.query('ALTER TABLE staff_id_registry_events DISABLE TRIGGER USER');
        await tx.query('DELETE FROM manager_registration_invitations WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM staff_manager_profiles WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM staff_webauthn_credentials WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM staff_id_registry_events WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM staff_id_registry WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM staff_outlet_memberships WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM staff_accounts WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM outlets WHERE tenant_id=$1', [tenantId]);
        await tx.query('DELETE FROM tenants WHERE tenant_id=$1', [tenantId]);
        await tx.query('ALTER TABLE staff_id_registry_events ENABLE TRIGGER USER');
      });
    } finally {
      await database.close();
    }
  }
});
