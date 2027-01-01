import type { QueryResultRow } from 'pg';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type { ManagerLoginIdentity, ManagerLoginRepository } from '../../application/manager-login-service.ts';
import type { Database } from './database.ts';
import { createHash } from 'node:crypto';

interface ManagerLoginRow extends QueryResultRow {
  account_id: string;
  tenant_id: string;
  outlet_id: string;
  manager_id: string;
  full_name: string;
  pin_hash: string;
  credential_version: string | number;
  account_status: 'ACTIVE' | 'SUSPENDED' | 'DISABLED';
  membership_status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED';
  role: string;
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface StoredManagerWebAuthnCredential {
  readonly credentialId: string;
  readonly publicKey: Uint8Array;
  readonly signCount: number;
  readonly transports: readonly string[];
}

/** PostgreSQL repository for Manager login identity and one-use challenges. */
export class PostgresManagerLoginRepository implements ManagerLoginRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async findByManagerId(managerId: string): Promise<ManagerLoginIdentity | null> {
    const result = await this.database.query<ManagerLoginRow>(
      `SELECT a.account_id, a.tenant_id, m.outlet_id, p.manager_id, p.full_name,
              a.password_hash AS pin_hash, a.credential_version,
              a.status AS account_status, m.status AS membership_status, m.role
       FROM staff_manager_profiles p
       INNER JOIN staff_accounts a
         ON a.tenant_id=p.tenant_id AND a.account_id=p.account_id
       INNER JOIN staff_outlet_memberships m
         ON m.tenant_id=a.tenant_id AND m.account_id=a.account_id
       WHERE p.manager_id=$1 AND m.role='manager' AND m.status='ACTIVE'
       ORDER BY m.outlet_id
       LIMIT 2`,
      [managerId],
    );
    if (result.rows.length !== 1) return null;
    const row = result.rows[0]!;
    const credentialVersion = Number(row.credential_version);
    if (!Number.isSafeInteger(credentialVersion) || credentialVersion < 1) {
      throw new ApplicationError('INTERNAL', 'Manager credential record is invalid.');
    }
    return Object.freeze({
      accountId: row.account_id,
      tenantId: row.tenant_id,
      outletId: row.outlet_id,
      managerId: row.manager_id,
      fullName: row.full_name,
      pinHash: row.pin_hash,
      credentialVersion,
      accountStatus: row.account_status,
      membershipStatus: row.membership_status,
      role: row.role,
    });
  }

  async listWebAuthnCredentials(input: { tenantId: string; accountId: string }): Promise<readonly StoredManagerWebAuthnCredential[]> {
    if (typeof input.accountId !== 'string' || !input.accountId.trim() || typeof input.tenantId !== 'string' || !input.tenantId.trim()) {
      throw new ApplicationError('VALIDATION_FAILED', 'Manager account ID is invalid.');
    }
    const result = await this.database.query<{
      credential_id: string;
      public_key: Buffer;
      sign_count: string | number;
      transports: string[];
    }>(
      `SELECT credential_id, public_key, sign_count, transports
       FROM staff_webauthn_credentials
       WHERE tenant_id=$1 AND account_id=$2
       ORDER BY created_at, credential_id
       LIMIT 21`,
      [input.tenantId, input.accountId],
    );
    if (result.rows.length < 1 || result.rows.length > 20) {
      if (result.rows.length > 20) {
        throw new ApplicationError('INTERNAL', 'Manager passkey credential limit was exceeded.');
      }
      return Object.freeze([]);
    }
    return Object.freeze(result.rows.map((row) => {
      const signCount = Number(row.sign_count);
      if (!row.credential_id || !(row.public_key instanceof Uint8Array) ||
          row.public_key.length < 32 || row.public_key.length > 4096 ||
          !Number.isSafeInteger(signCount) || signCount < 0 ||
          !Array.isArray(row.transports) || row.transports.some((item) => typeof item !== 'string')) {
        throw new ApplicationError('INTERNAL', 'Stored Manager passkey credential is invalid.');
      }
      return Object.freeze({
        credentialId: row.credential_id,
        publicKey: new Uint8Array(row.public_key),
        signCount,
        transports: Object.freeze([...row.transports]),
      });
    }));
  }

  async updateWebAuthnSignCount(input: {
    tenantId: string;
    accountId: string;
    credentialId: string;
    expectedSignCount: number;
    newSignCount: number;
    at: Date;
  }): Promise<boolean> {
    if (!input.tenantId || !input.accountId || !input.credentialId ||
        !Number.isSafeInteger(input.expectedSignCount) || input.expectedSignCount < 0 ||
        !Number.isSafeInteger(input.newSignCount) || input.newSignCount < 0 ||
        !(input.at instanceof Date) || !Number.isFinite(input.at.getTime())) {
      throw new ApplicationError('VALIDATION_FAILED', 'Manager passkey counter update is invalid.');
    }
    const result = await this.database.query(
      `UPDATE staff_webauthn_credentials
       SET sign_count=$5, last_used_at=$6
       WHERE tenant_id=$1 AND account_id=$2 AND credential_id=$3 AND sign_count=$4
         AND ($5 >= $4 OR ($4 = 0 AND $5 = 0))
       RETURNING credential_id`,
      [input.tenantId, input.accountId, input.credentialId, input.expectedSignCount, input.newSignCount, input.at],
    );
    return result.rows.length === 1;
  }

  async createChallenge(input: {
    managerId: string;
    deviceId: string;
    nonceHash: string;
    expiresAt: Date;
    at: Date;
  }): Promise<{ challengeId: string; managerId: string; deviceId: string; expiresAt: Date }> {
    const result = await this.database.query<{
      challenge_id: string;
      manager_id: string;
      expires_at: Date;
    }>(
      `INSERT INTO manager_login_challenges
         (manager_id, device_id_hash, nonce_hash, created_at, expires_at)
       SELECT p.manager_id, $2, $3, $4, $5
       FROM staff_manager_profiles p
       INNER JOIN staff_accounts a
         ON a.tenant_id=p.tenant_id AND a.account_id=p.account_id
       INNER JOIN staff_outlet_memberships m
         ON m.tenant_id=a.tenant_id AND m.account_id=a.account_id
       WHERE p.manager_id=$1 AND a.status='ACTIVE'
         AND m.role='manager' AND m.status='ACTIVE'
         AND (SELECT count(*) FROM staff_outlet_memberships active_membership
              WHERE active_membership.tenant_id=a.tenant_id
                AND active_membership.account_id=a.account_id
                AND active_membership.role='manager'
                AND active_membership.status='ACTIVE')=1
       RETURNING challenge_id, manager_id, expires_at`,
      [input.managerId, hash(input.deviceId), input.nonceHash, input.at, input.expiresAt],
    );
    if (result.rows.length !== 1) {
      throw new ApplicationError('UNAUTHENTICATED', 'Manager authentication could not be completed.');
    }
    const row = result.rows[0]!;
    return Object.freeze({
      challengeId: row.challenge_id,
      managerId: row.manager_id,
      deviceId: input.deviceId,
      expiresAt: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
    });
  }

  async consumeChallenge(input: {
    challengeId: string;
    managerId: string;
    deviceId: string;
    nonceHash: string;
    at: Date;
  }): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE manager_login_challenges
       SET consumed_at=$5
       WHERE challenge_id=$1 AND manager_id=$2
         AND device_id_hash=$3 AND nonce_hash=$4
         AND consumed_at IS NULL AND expires_at>$5 AND created_at<=$5
       RETURNING challenge_id`,
      [input.challengeId, input.managerId, hash(input.deviceId), input.nonceHash, input.at],
    );
    return result.rows.length === 1;
  }
}
