import type { Database } from './database.ts';

export interface StaffAuthIdentity {
  readonly tenantId: string;
  readonly accountId: string;
  readonly credentialVersion: number;
}

interface IdentityRow {
  tenantId: string;
  accountId: string;
  credentialVersion: number | string;
}

/** Database boundary for provider subjects. Provider email is never an account lookup key. */
export class PostgresStaffAuthIdentityRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async findActiveAccount(provider: 'GOOGLE' | 'APPLE', subject: string): Promise<StaffAuthIdentity | null> {
    if (!['GOOGLE', 'APPLE'].includes(provider) || typeof subject !== 'string' || !subject.trim() || subject.length > 255) {
      throw new TypeError('Invalid provider identity.');
    }
    const result = await this.database.query<IdentityRow>(
      `UPDATE staff_auth_identities i
       SET last_authenticated_at=now()
       FROM staff_accounts a
       WHERE a.tenant_id=i.tenant_id AND a.account_id=i.account_id
         AND i.provider=$1 AND i.provider_subject=$2
         AND i.revoked_at IS NULL AND a.status='ACTIVE'
       RETURNING i.tenant_id AS "tenantId", i.account_id AS "accountId",
                 a.credential_version AS "credentialVersion"`,
      [provider, subject],
    );
    if (result.rows.length > 1) throw new Error('Provider identity uniqueness invariant failed.');
    const row = result.rows[0];
    if (!row) return null;
    const credentialVersion = Number(row.credentialVersion);
    if (!Number.isSafeInteger(credentialVersion) || credentialVersion < 1) {
      throw new Error('Staff credential version is invalid.');
    }
    return Object.freeze({ tenantId: row.tenantId, accountId: row.accountId, credentialVersion });
  }

  /** Explicitly links a verified provider subject to an already authenticated account. */
  async linkToAuthenticatedAccount(input: {
    readonly accountId: string;
    readonly provider: 'GOOGLE' | 'APPLE';
    readonly subject: string;
    readonly email: string | null;
    readonly emailVerified: boolean;
    readonly at: Date;
  }): Promise<void> {
    if (typeof input.accountId !== 'string' || !input.accountId.trim() || !['GOOGLE', 'APPLE'].includes(input.provider) || typeof input.emailVerified !== 'boolean' ||
        typeof input.subject !== 'string' || !input.subject.trim() || input.subject.length > 255 ||
        (input.email !== null && (typeof input.email !== 'string' || input.email !== input.email.trim().toLowerCase() || input.email.length < 3 || input.email.length > 254)) ||
        !(input.at instanceof Date) || !Number.isFinite(input.at.getTime())) {
      throw new TypeError('Invalid staff provider identity link.');
    }
    await this.database.transaction(async transaction => {
      const account = await transaction.query(
        `SELECT tenant_id AS "tenantId" FROM staff_accounts
         WHERE account_id=$1 AND status='ACTIVE'
         FOR UPDATE`,
        [input.accountId],
      );
      if (account.rows.length !== 1) throw new Error('Only one active authenticated staff account can be linked.');
      const tenantId = String((account.rows[0] as {tenantId: string}).tenantId);
      await transaction.query(
        `INSERT INTO staff_auth_identities
          (tenant_id, account_id, provider, provider_subject, provider_email,
           provider_email_verified, linked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tenantId, input.accountId, input.provider, input.subject,
         input.email, input.emailVerified, input.at],
      );
    });
  }
}
