import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type {
  ActiveStaffSessionRecord,
  NewStaffSessionRecord,
  StaffSessionRepository,
} from '../../shared-kernel/staff-sessions.ts';

interface SessionRow extends QueryResultRow {
  tenant_id: string;
  session_id: string;
  account_id: string;
  token_hash: string;
  credential_version: string | number;
  created_at: Date | string;
  last_seen_at: Date | string;
  idle_expires_at: Date | string;
  absolute_expires_at: Date | string;
  revoked_at: Date | string | null;
  account_status?: 'ACTIVE' | 'SUSPENDED' | 'DISABLED';
  current_credential_version?: string | number;
}

const HASH = /^[a-f0-9]{64}$/;

function toMillis(value: Date | string): number {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  const milliseconds = date.getTime();
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid session timestamp.');
  }
  return milliseconds;
}

function toVersion(value: string | number): number {
  const version = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApplicationError('INTERNAL', 'Database returned an invalid credential version.');
  }
  return version;
}

function toDate(value: number): Date {
  if (!Number.isSafeInteger(value) || value < 0 || !Number.isFinite(new Date(value).getTime())) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid session timestamp.');
  }
  return new Date(value);
}

function requireHash(value: string): void {
  if (typeof value !== 'string' || !HASH.test(value)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid session token hash.');
  }
}

function mapSession(row: SessionRow): ActiveStaffSessionRecord {
  if (!row.account_status || row.current_credential_version === undefined) {
    throw new ApplicationError('INTERNAL', 'Database returned an incomplete staff session record.');
  }
  return Object.freeze({
    sessionId: row.session_id,
    accountId: row.account_id,
    tokenHash: row.token_hash,
    credentialVersion: toVersion(row.credential_version),
    createdAt: toMillis(row.created_at),
    lastSeenAt: toMillis(row.last_seen_at),
    idleExpiresAt: toMillis(row.idle_expires_at),
    absoluteExpiresAt: toMillis(row.absolute_expires_at),
    revokedAt: row.revoked_at === null ? null : toMillis(row.revoked_at),
    accountStatus: row.account_status,
    currentCredentialVersion: toVersion(row.current_credential_version),
  });
}

/**
 * PostgreSQL-backed staff sessions. Account IDs are globally unique in the
 * tenancy schema, so tenant scope is derived from the canonical account row;
 * it is never accepted from the caller or inferred from a client request.
 */
export class PostgresStaffSessionRepository implements StaffSessionRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async create(record: NewStaffSessionRecord): Promise<void> {
    requireHash(record.tokenHash);
    const createdAt = toDate(record.createdAt);
    const lastSeenAt = toDate(record.lastSeenAt);
    const idleExpiresAt = toDate(record.idleExpiresAt);
    const absoluteExpiresAt = toDate(record.absoluteExpiresAt);
    if (
      !record.sessionId || !record.accountId
      || !Number.isSafeInteger(record.credentialVersion) || record.credentialVersion < 1
      || record.revokedAt !== null
      || record.createdAt > record.lastSeenAt
      || record.idleExpiresAt <= record.lastSeenAt
      || record.idleExpiresAt > record.absoluteExpiresAt
      || record.lastSeenAt >= record.absoluteExpiresAt
    ) {
      throw new ApplicationError('VALIDATION_FAILED', 'Invalid new staff session record.');
    }

    const result = await this.database.query(
      `WITH eligible_account AS (
         SELECT tenant_id, account_id
         FROM staff_accounts
         WHERE account_id = $1
           AND status = 'ACTIVE'
           AND credential_version = $4
         FOR SHARE
       )
       INSERT INTO staff_sessions (
         tenant_id, session_id, account_id, token_hash, credential_version,
         created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at
       )
       SELECT tenant_id, $2, account_id, $3, $4, $5, $6, $7, $8, NULL
       FROM eligible_account
       RETURNING session_id`,
      [
        record.accountId, record.sessionId, record.tokenHash,
        record.credentialVersion, createdAt, lastSeenAt, idleExpiresAt, absoluteExpiresAt,
      ],
    );
    if (result.rows.length !== 1) {
      throw new ApplicationError('CONFLICT_STATE', 'Staff account is not active or its credentials changed.');
    }
  }

  async findActiveByTokenHash(hash: string): Promise<ActiveStaffSessionRecord | null> {
    requireHash(hash);
    const result = await this.database.query<SessionRow>(
      `SELECT s.tenant_id, s.session_id, s.account_id, s.token_hash,
              s.credential_version, s.created_at, s.last_seen_at,
              s.idle_expires_at, s.absolute_expires_at, s.revoked_at,
              a.status AS account_status,
              a.credential_version AS current_credential_version
       FROM staff_sessions AS s
       INNER JOIN staff_accounts AS a
         ON a.tenant_id = s.tenant_id AND a.account_id = s.account_id
       WHERE s.token_hash = $1`,
      [hash],
    );
    return result.rows[0] ? mapSession(result.rows[0]) : null;
  }

  /**
   * One SQL statement takes a shared lock on the account row before updating
   * the session. Credential changes/suspension therefore serialize against
   * this renewal, and every expiry/version predicate is checked at write time.
   */
  async touch(input: {
    sessionId: string;
    credentialVersion: number;
    absoluteExpiresAt: number;
    at: number;
    idleExpiresAt: number;
  }): Promise<boolean> {
    const absolute = toDate(input.absoluteExpiresAt);
    const at = toDate(input.at);
    const idle = toDate(input.idleExpiresAt);
    if (
      !input.sessionId
      || !Number.isSafeInteger(input.credentialVersion) || input.credentialVersion < 1
      || input.idleExpiresAt <= input.at
      || input.idleExpiresAt > input.absoluteExpiresAt
    ) return false;

    const result = await this.database.query(
      `WITH eligible_account AS (
         SELECT a.tenant_id, a.account_id
         FROM staff_accounts AS a
         INNER JOIN staff_sessions AS existing
           ON existing.tenant_id = a.tenant_id AND existing.account_id = a.account_id
         WHERE existing.session_id = $1
           AND existing.credential_version = $2
           AND existing.absolute_expires_at = $3
           AND a.status = 'ACTIVE'
           AND a.credential_version = $2
         FOR SHARE OF a
       )
       UPDATE staff_sessions AS s
       SET last_seen_at = $4, idle_expires_at = $5
       FROM eligible_account AS a
       WHERE s.session_id = $1
         AND s.tenant_id = a.tenant_id
         AND s.account_id = a.account_id
         AND s.credential_version = $2
         AND s.absolute_expires_at = $3
         AND s.revoked_at IS NULL
         AND s.idle_expires_at > $4
         AND s.absolute_expires_at > $4
         AND s.last_seen_at <= $4
         AND $5 <= s.absolute_expires_at
       RETURNING s.session_id`,
      [input.sessionId, input.credentialVersion, absolute, at, idle],
    );
    return result.rows.length === 1;
  }

  async revokeById(input: { sessionId: string; at: number }): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE staff_sessions
       SET revoked_at = $2
       WHERE session_id = $1
         AND revoked_at IS NULL
         AND created_at <= $2
       RETURNING session_id`,
      [input.sessionId, toDate(input.at)],
    );
    return result.rows.length === 1;
  }

  async revokeAllByAccount(input: { accountId: string; at: number }): Promise<number> {
    const result = await this.database.query(
      `UPDATE staff_sessions
       SET revoked_at = $2
       WHERE account_id = $1
         AND revoked_at IS NULL
         AND created_at <= $2
       RETURNING session_id`,
      [input.accountId, toDate(input.at)],
    );
    return result.rowCount ?? result.rows.length;
  }

  /**
   * Locks in a consistent account-then-session order, revalidates all old
   * session predicates, revokes the old token, and inserts its replacement
   * in one transaction. Any insert failure rolls back the revocation.
   */
  async rotate(input: {
    oldSessionId: string;
    oldTokenHash: string;
    credentialVersion: number;
    expectedIdleExpiresAt: number;
    expectedAbsoluteExpiresAt: number;
    at: number;
    replacement: NewStaffSessionRecord;
  }): Promise<boolean> {
    requireHash(input.oldTokenHash);
    requireHash(input.replacement.tokenHash);
    const at = toDate(input.at);
    const expectedIdle = toDate(input.expectedIdleExpiresAt);
    const expectedAbsolute = toDate(input.expectedAbsoluteExpiresAt);
    const replacement = input.replacement;

    if (
      !input.oldSessionId
      || !Number.isSafeInteger(input.credentialVersion) || input.credentialVersion < 1
      || replacement.sessionId === input.oldSessionId
      || replacement.credentialVersion !== input.credentialVersion
      || replacement.createdAt !== input.at
      || replacement.lastSeenAt !== input.at
      || typeof replacement.accountId !== 'string'
      || replacement.accountId.trim().length === 0
      || typeof replacement.sessionId !== 'string'
      || replacement.sessionId.length === 0
      || replacement.revokedAt !== null
      || replacement.absoluteExpiresAt !== input.expectedAbsoluteExpiresAt
      || replacement.idleExpiresAt <= input.at
      || replacement.idleExpiresAt > input.expectedAbsoluteExpiresAt
      || input.at >= input.expectedIdleExpiresAt
      || input.at >= input.expectedAbsoluteExpiresAt
    ) return false;

    return this.database.transaction(async (transaction: SqlExecutor) => {
      const identity = await transaction.query<SessionRow>(
        `SELECT tenant_id, session_id, account_id, token_hash, credential_version,
                created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at
         FROM staff_sessions
         WHERE session_id = $1 AND token_hash = $2`,
        [input.oldSessionId, input.oldTokenHash],
      );
      const oldIdentity = identity.rows[0];
      if (!oldIdentity) return false;

      const account = await transaction.query(
        `SELECT tenant_id, account_id
         FROM staff_accounts
         WHERE tenant_id = $1 AND account_id = $2
           AND status = 'ACTIVE' AND credential_version = $3
         FOR UPDATE`,
        [oldIdentity.tenant_id, oldIdentity.account_id, input.credentialVersion],
      );
      if (account.rows.length !== 1) return false;

      const locked = await transaction.query<SessionRow>(
        `SELECT tenant_id, session_id, account_id, token_hash, credential_version,
                created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at
         FROM staff_sessions
         WHERE tenant_id = $1 AND session_id = $2 AND account_id = $3
           AND token_hash = $4 AND credential_version = $5
           AND idle_expires_at = $6 AND absolute_expires_at = $7
           AND revoked_at IS NULL
           AND idle_expires_at > $8 AND absolute_expires_at > $8
         FOR UPDATE`,
        [
          oldIdentity.tenant_id, input.oldSessionId, oldIdentity.account_id,
          input.oldTokenHash, input.credentialVersion, expectedIdle, expectedAbsolute, at,
        ],
      );
      const old = locked.rows[0];
      if (!old) return false;

      if (
        replacement.accountId !== old.account_id
        || toVersion(old.credential_version) !== input.credentialVersion
        || toMillis(old.idle_expires_at) !== input.expectedIdleExpiresAt
        || toMillis(old.absolute_expires_at) !== input.expectedAbsoluteExpiresAt
      ) return false;

      const revoked = await transaction.query(
        `UPDATE staff_sessions
         SET revoked_at = $1
         WHERE tenant_id = $2 AND session_id = $3
           AND token_hash = $4 AND revoked_at IS NULL
         RETURNING session_id`,
        [at, old.tenant_id, input.oldSessionId, input.oldTokenHash],
      );
      if (revoked.rows.length !== 1) return false;

      const inserted = await transaction.query(
        `INSERT INTO staff_sessions (
           tenant_id, session_id, account_id, token_hash, credential_version,
           created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL)
         RETURNING session_id`,
        [
          old.tenant_id, replacement.sessionId, replacement.accountId,
          replacement.tokenHash, replacement.credentialVersion,
          toDate(replacement.createdAt), toDate(replacement.lastSeenAt),
          toDate(replacement.idleExpiresAt), toDate(replacement.absoluteExpiresAt),
        ],
      );
      if (inserted.rows.length !== 1) {
        throw new ApplicationError('INTERNAL', 'Replacement staff session was not persisted.');
      }
      return true;
    });
  }
}
