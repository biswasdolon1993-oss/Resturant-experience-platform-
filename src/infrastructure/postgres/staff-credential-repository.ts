import type { QueryResultRow } from 'pg';
import type { Database } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import {
  normalizeStaffEmail,
  normalizeStaffPhone,
  type StaffAccountStatus,
  type StaffCredentialRecord,
  type StaffCredentialRepository,
} from '../../shared-kernel/staff-credentials.ts';

interface CredentialRow extends QueryResultRow {
  account_id: string;
  status: StaffAccountStatus;
  password_hash: string;
  credential_version: string | number;
}

function toCredentialVersion(value: string | number): number {
  const version = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid staff credential version.');
  }
  return version;
}

function mapCredential(row: CredentialRow): StaffCredentialRecord {
  if (
    typeof row.account_id !== 'string' || row.account_id.trim().length === 0 ||
    (row.status !== 'ACTIVE' && row.status !== 'SUSPENDED' && row.status !== 'DISABLED') ||
    typeof row.password_hash !== 'string' || row.password_hash.length === 0
  ) {
    throw new ApplicationError('INTERNAL', 'Database returned an incomplete staff credential record.');
  }

  return Object.freeze({
    accountId: row.account_id,
    status: row.status,
    passwordHash: row.password_hash,
    credentialVersion: toCredentialVersion(row.credential_version),
  });
}

/**
 * PostgreSQL-backed staff credential lookup. Email and phone identifiers are
 * globally unique in the tenancy schema, so lookups intentionally do not
 * accept tenant scope from the caller. Password verification remains the
 * responsibility of the credential authenticator.
 */
export class PostgresStaffCredentialRepository implements StaffCredentialRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async findByEmail(normalizedEmail: string): Promise<StaffCredentialRecord | null> {
    if (
      typeof normalizedEmail !== 'string' ||
      normalizeStaffEmail(normalizedEmail) !== normalizedEmail
    ) {
      throw new ApplicationError('VALIDATION_FAILED', 'Invalid normalized staff email.');
    }

    return this.findOne(
      'SELECT account_id, status, password_hash, credential_version FROM staff_accounts WHERE email_normalized = $1 LIMIT 2',
      normalizedEmail,
    );
  }

  async findByPhone(normalizedPhoneE164: string): Promise<StaffCredentialRecord | null> {
    if (
      typeof normalizedPhoneE164 !== 'string' ||
      normalizeStaffPhone(normalizedPhoneE164) !== normalizedPhoneE164
    ) {
      throw new ApplicationError('VALIDATION_FAILED', 'Invalid normalized staff phone number.');
    }

    return this.findOne(
      'SELECT account_id, status, password_hash, credential_version FROM staff_accounts WHERE phone_e164 = $1 LIMIT 2',
      normalizedPhoneE164,
    );
  }

  private async findOne(sql: string, identifier: string): Promise<StaffCredentialRecord | null> {
    const result = await this.database.query<CredentialRow>(sql, [identifier]);
    if (result.rows.length > 1) {
      throw new ApplicationError('INTERNAL', 'Staff credential identifier uniqueness was violated.');
    }
    return result.rows[0] ? mapCredential(result.rows[0]) : null;
  }
}
