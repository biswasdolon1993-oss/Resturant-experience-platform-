import type { QueryResultRow } from 'pg';
import type { Database, SqlExecutor } from './database.ts';
import type {
  RegistryInvitationRecord,
  StaffIdRegistryRepository,
} from '../../staff-identity/staff-id-registry.ts';

interface RegistryRow extends QueryResultRow {
  registry_id: string;
  tenant_id: string;
  outlet_id: string;
  invitation_kind: 'STAFF' | 'OWNER_ACTIVATION';
  identifier_fingerprint: string;
  fingerprint_key_version: number;
  activation_secret_hash: string;
  permitted_role: 'owner' | 'manager' | 'waiter' | 'kitchen';
  status: 'ISSUED' | 'DISTRIBUTED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
  expires_at: Date | string;
}

function toDate(value: Date | string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Registry returned an invalid expiry timestamp.');
  return date;
}

function mapRecord(row: RegistryRow): RegistryInvitationRecord {
  return Object.freeze({
    registryId: row.registry_id,
    tenantId: row.tenant_id,
    outletId: row.outlet_id,
    kind: row.invitation_kind,
    identifierFingerprint: row.identifier_fingerprint,
    fingerprintKeyVersion: Number(row.fingerprint_key_version),
    activationSecretHash: row.activation_secret_hash,
    permittedRole: row.permitted_role,
    status: row.status,
    expiresAt: toDate(row.expires_at),
  });
}

/** PostgreSQL persistence for the privacy-preserving Staff ID registry. */
export class PostgresStaffIdRegistryRepository implements StaffIdRegistryRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async createInvitation(input: {
    readonly tenantId: string;
    readonly outletId: string;
    readonly kind: 'STAFF' | 'OWNER_ACTIVATION';
    readonly identifierFingerprint: string;
    readonly fingerprintKeyVersion: number;
    readonly activationSecretHash: string;
    readonly permittedRole: 'owner' | 'manager' | 'waiter' | 'kitchen';
    readonly expiresAt: Date;
  }): Promise<boolean> {
    return this.database.transaction(async (transaction: SqlExecutor) => {
      if (input.kind === 'OWNER_ACTIVATION') {
        // Serialize activation issuance against redemption and reject issuing
        // an initial-owner credential after the tenant has already been claimed.
        const tenant = await transaction.query(
          `SELECT tenant_id FROM tenants
           WHERE tenant_id=$1 AND status='ACTIVE'
           FOR UPDATE`,
          [input.tenantId],
        );
        if (tenant.rows.length !== 1) return false;
        const owner = await transaction.query(
          `SELECT account_id FROM tenant_owners
           WHERE tenant_id=$1
           FOR UPDATE`,
          [input.tenantId],
        );
        if (owner.rows.length !== 0) return false;
        // Expired, unredeemed Owner Activation records must not permanently
        // block a replacement activation. Expiry and its audit event are atomic.
        await transaction.query(
          `WITH expired AS (
             UPDATE staff_id_registry
             SET status='EXPIRED'
             WHERE tenant_id=$1 AND invitation_kind='OWNER_ACTIVATION'
               AND status IN ('ISSUED', 'DISTRIBUTED') AND expires_at <= now()
             RETURNING registry_id, tenant_id, outlet_id
           )
           INSERT INTO staff_id_registry_events
             (registry_id, tenant_id, outlet_id, event_type)
           SELECT registry_id, tenant_id, outlet_id, 'EXPIRED'
           FROM expired`,
          [input.tenantId],
        );
        const pendingActivation = await transaction.query(
          `SELECT registry_id FROM staff_id_registry
           WHERE tenant_id=$1 AND invitation_kind='OWNER_ACTIVATION'
             AND status IN ('ISSUED', 'DISTRIBUTED', 'REDEEMED')
           FOR UPDATE`,
          [input.tenantId],
        );
        if (pendingActivation.rows.length !== 0) return false;
      }

      const inserted = await transaction.query<Pick<RegistryRow, 'registry_id'>>(
        `INSERT INTO staff_id_registry
          (tenant_id, outlet_id, invitation_kind, identifier_fingerprint,
           fingerprint_key_version, activation_secret_hash, permitted_role, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (tenant_id, fingerprint_key_version, identifier_fingerprint) DO NOTHING
         RETURNING registry_id`,
        [input.tenantId, input.outletId, input.kind, input.identifierFingerprint,
         input.fingerprintKeyVersion, input.activationSecretHash, input.permittedRole, input.expiresAt],
      );
      const row = inserted.rows[0];
      if (!row) return false;
      await transaction.query(
        `INSERT INTO staff_id_registry_events
          (registry_id, tenant_id, outlet_id, event_type)
         VALUES ($1,$2,$3,'ISSUED')`,
        [row.registry_id, input.tenantId, input.outletId],
      );
      return true;
    });
  }

  async findInvitation(input: {
    readonly tenantId: string;
    readonly identifierFingerprint: string;
    readonly fingerprintKeyVersion: number;
  }): Promise<RegistryInvitationRecord | null> {
    const result = await this.database.query<RegistryRow>(
      `SELECT registry_id, tenant_id, outlet_id, invitation_kind,
              identifier_fingerprint, fingerprint_key_version,
              activation_secret_hash, permitted_role, status, expires_at
       FROM staff_id_registry
       WHERE tenant_id=$1 AND identifier_fingerprint=$2 AND fingerprint_key_version=$3
       LIMIT 2`,
      [input.tenantId, input.identifierFingerprint, input.fingerprintKeyVersion],
    );
    if (result.rows.length > 1) throw new Error('Staff ID registry fingerprint uniqueness invariant failed.');
    return result.rows[0] ? mapRecord(result.rows[0]) : null;
  }

  async redeemOwnerActivation(input: {
    readonly registryId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly accountId: string;
    readonly at: Date;
  }): Promise<boolean> {
    return this.database.transaction(async (transaction: SqlExecutor) => {
      // Serialize all initial-owner claims for this tenant, including claims using
      // different activation records. The tenant row is the stable lock target.
      const tenant = await transaction.query(
        `SELECT tenant_id FROM tenants
         WHERE tenant_id=$1 AND status='ACTIVE'
         FOR UPDATE`,
        [input.tenantId],
      );
      if (tenant.rows.length !== 1) return false;

      const existingOwner = await transaction.query(
        `SELECT account_id FROM tenant_owners
         WHERE tenant_id=$1
         FOR UPDATE`,
        [input.tenantId],
      );
      if (existingOwner.rows.length !== 0) return false;

      const invitation = await transaction.query<Pick<RegistryRow,
        'registry_id' | 'tenant_id' | 'outlet_id' | 'invitation_kind' | 'status' | 'expires_at'>>(
        `SELECT r.registry_id, r.tenant_id, r.outlet_id, r.invitation_kind, r.status, r.expires_at
         FROM staff_id_registry r
         INNER JOIN outlets o ON o.tenant_id=r.tenant_id AND o.outlet_id=r.outlet_id AND o.status='ACTIVE'
         WHERE r.registry_id=$1 AND r.tenant_id=$2 AND r.outlet_id=$3
         FOR UPDATE OF r`,
        [input.registryId, input.tenantId, input.outletId],
      );
      const row = invitation.rows[0];
      if (!row || row.invitation_kind !== 'OWNER_ACTIVATION' || row.status !== 'ISSUED' ||
          toDate(row.expires_at).getTime() <= input.at.getTime()) return false;

      const account = await transaction.query(
        `SELECT account_id FROM staff_accounts
         WHERE tenant_id=$1 AND account_id=$2 AND status='ACTIVE'
         FOR UPDATE`,
        [input.tenantId, input.accountId],
      );
      if (account.rows.length !== 1) return false;

      // Mark the activation redeemed before claiming ownership. Migration 0021
      // requires every new tenant_owners row to reference this exact redeemed
      // Owner Activation record and account. The transaction rolls this update
      // back if the ownership claim or membership provisioning fails.
      const updated = await transaction.query(
        `UPDATE staff_id_registry
         SET status='REDEEMED', redeemed_account_id=$4, redeemed_at=$5
         WHERE registry_id=$1 AND tenant_id=$2 AND outlet_id=$3 AND status='ISSUED'
         RETURNING registry_id`,
        [input.registryId, input.tenantId, input.outletId, input.accountId, input.at],
      );
      if (updated.rows.length !== 1) throw new Error('Owner activation redemption lost its locked registry row.');

      const claimed = await transaction.query(
        `INSERT INTO tenant_owners
          (tenant_id, account_id, activation_registry_id, activation_outlet_id, created_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id) DO NOTHING
         RETURNING tenant_id`,
        [input.tenantId, input.accountId, input.registryId, input.outletId, input.at],
      );
      if (claimed.rows.length !== 1) return false;

      // Owner authority is tenant-wide. Materialize an outlet membership for
      // every current outlet so existing outlet-scoped authorization remains
      // authoritative and unchanged.
      await transaction.query(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         SELECT $1, o.outlet_id, $2, 'owner', 'ACTIVE'
         FROM outlets o
         WHERE o.tenant_id=$1
         ON CONFLICT (tenant_id, outlet_id, account_id)
         DO UPDATE SET
           role='owner',
           status='ACTIVE',
           authorization_version=staff_outlet_memberships.authorization_version + 1,
           updated_at=$3`,
        [input.tenantId, input.accountId, input.at],
      );

      await transaction.query(
        `INSERT INTO staff_id_registry_events
          (registry_id, tenant_id, outlet_id, event_type, actor_account_id)
         VALUES ($1,$2,$3,'REDEEMED',$4)`,
        [input.registryId, input.tenantId, input.outletId, input.accountId],
      );
      return true;
    });
  }
}
