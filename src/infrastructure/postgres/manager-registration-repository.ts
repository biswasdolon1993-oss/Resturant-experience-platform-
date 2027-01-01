import type { QueryResultRow } from 'pg';
import { ApplicationError } from '../../shared-kernel/errors.ts';
import type { Database, SqlExecutor } from './database.ts';
import type {
  ManagerRegistrationInvitation,
  ManagerRegistrationRepository,
} from '../../application/manager-registration-service.ts';

interface InvitationRow extends QueryResultRow {
  invitation_id: string;
  registry_id: string;
  registry_activation_secret_hash: string;
  registry_status: 'ISSUED' | 'DISTRIBUTED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
  registry_expires_at: Date | string;
  tenant_id: string;
  outlet_id: string;
  manager_id: string;
  authorized_email_normalized: string;
  status: ManagerRegistrationInvitation['status'];
  expires_at: Date | string;
  full_name: string | null;
  otp_expires_at: Date | string | null;
  otp_last_sent_at: Date | string | null;
  otp_failed_attempts: number;
  email_verified_at: Date | string | null;
  webauthn_challenge: string | null;
  webauthn_challenge_expires_at: Date | string | null;
  webauthn_verified_at: Date | string | null;
  webauthn_credential_id: string | null;
  webauthn_public_key: Buffer | null;
  webauthn_sign_count: string | number | null;
  webauthn_transports: string[];
}

function nullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Manager registration returned an invalid timestamp.');
  return date;
}

function mapInvitation(row: InvitationRow): ManagerRegistrationInvitation {
  const expiresAt = nullableDate(row.expires_at);
  if (!expiresAt) throw new Error('Manager registration invitation is missing its expiry.');
  return Object.freeze({
    invitationId: row.invitation_id,
    registryId: row.registry_id,
    registryActivationSecretHash: row.registry_activation_secret_hash,
    registryStatus: row.registry_status,
    registryExpiresAt: nullableDate(row.registry_expires_at)!,
    tenantId: row.tenant_id,
    outletId: row.outlet_id,
    managerId: row.manager_id,
    authorizedEmail: row.authorized_email_normalized,
    status: row.status,
    expiresAt,
    fullName: row.full_name,
    otpExpiresAt: nullableDate(row.otp_expires_at),
    otpLastSentAt: nullableDate(row.otp_last_sent_at),
    otpFailedAttempts: Number(row.otp_failed_attempts),
    emailVerifiedAt: nullableDate(row.email_verified_at),
    webauthnChallenge: row.webauthn_challenge,
    webauthnChallengeExpiresAt: nullableDate(row.webauthn_challenge_expires_at),
    webauthnVerifiedAt: nullableDate(row.webauthn_verified_at),
  });
}

const INVITATION_SELECT = `
  SELECT i.invitation_id, i.registry_id, r.activation_secret_hash AS registry_activation_secret_hash,
         r.status AS registry_status, r.expires_at AS registry_expires_at,
         i.tenant_id, i.outlet_id, i.manager_id, i.authorized_email_normalized,
         i.status, i.expires_at, i.full_name, i.otp_expires_at, i.otp_last_sent_at,
         i.otp_failed_attempts, i.email_verified_at, i.webauthn_challenge,
         i.webauthn_challenge_expires_at, i.webauthn_verified_at,
         i.webauthn_credential_id, i.webauthn_public_key, i.webauthn_sign_count,
         i.webauthn_transports
  FROM manager_registration_invitations i
  INNER JOIN staff_id_registry r
    ON r.registry_id=i.registry_id AND r.tenant_id=i.tenant_id AND r.outlet_id=i.outlet_id
`;

/** Transactional PostgreSQL implementation for Manager registration. */
export class PostgresManagerRegistrationRepository implements ManagerRegistrationRepository {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async issueInvitation(input: Parameters<ManagerRegistrationRepository['issueInvitation']>[0]): Promise<void> {
    await this.database.transaction(async (tx: SqlExecutor) => {
      const existingEmail = await tx.query(
        'SELECT 1 FROM staff_accounts WHERE email_normalized=$1 LIMIT 1',
        [input.authorizedEmail],
      );
      if (existingEmail.rows.length) {
        throw new ApplicationError('CONFLICT_STATE', 'This email is already associated with a staff account.');
      }

      const outlet = await tx.query(
        `SELECT 1 FROM tenants t
         INNER JOIN outlets o ON o.tenant_id=t.tenant_id
         WHERE t.tenant_id=$1 AND o.outlet_id=$2
           AND t.status='ACTIVE' AND o.status='ACTIVE'`,
        [input.tenantId, input.outletId],
      );
      if (outlet.rows.length !== 1) throw new Error('Cannot issue a Manager invitation for an inactive outlet.');

      const issuer = await tx.query(
        `SELECT 1 FROM staff_outlet_memberships
         WHERE tenant_id=$1 AND outlet_id=$2 AND account_id=$3
           AND role='owner' AND status='ACTIVE' FOR UPDATE`,
        [input.tenantId, input.outletId, input.issuedByAccountId],
      );
      if (issuer.rows.length !== 1) throw new Error('Owner membership is not active for this outlet.');

      await tx.query(
        `INSERT INTO staff_id_registry
          (registry_id, tenant_id, outlet_id, invitation_kind,
           identifier_fingerprint, fingerprint_key_version, activation_secret_hash,
           permitted_role, status, expires_at, issued_by_account_id)
         VALUES ($1,$2,$3,'STAFF',$4,$5,$6,'manager','ISSUED',$7,$8)`,
        [input.registryId, input.tenantId, input.outletId, input.identifierFingerprint,
         input.fingerprintKeyVersion, input.activationSecretHash, input.expiresAt, input.issuedByAccountId],
      );
      await tx.query(
        `INSERT INTO staff_id_registry_events
          (registry_id, tenant_id, outlet_id, event_type, actor_account_id)
         VALUES ($1,$2,$3,'ISSUED',$4)`,
        [input.registryId, input.tenantId, input.outletId, input.issuedByAccountId],
      );
      await tx.query(
        `INSERT INTO manager_registration_invitations
          (registry_id, tenant_id, outlet_id, issued_by_account_id,
           invitation_token_hash, manager_id, authorized_email_normalized, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [input.registryId, input.tenantId, input.outletId, input.issuedByAccountId,
         input.tokenHash, input.managerId, input.authorizedEmail, input.expiresAt],
      );
    });
  }

  async findByTokenHash(tokenHash: string): Promise<ManagerRegistrationInvitation | null> {
    const result = await this.database.query<InvitationRow>(
      INVITATION_SELECT + ` WHERE i.invitation_token_hash=$1 LIMIT 2`,
      [tokenHash],
    );
    if (result.rows.length > 1) throw new Error('Manager invitation token uniqueness invariant failed.');
    return result.rows[0] ? mapInvitation(result.rows[0]) : null;
  }

  async setFullNameAndOtp(input: Parameters<ManagerRegistrationRepository['setFullNameAndOtp']>[0]): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE manager_registration_invitations
       SET full_name=$2, otp_hash=$3, otp_expires_at=$4, otp_last_sent_at=$5,
           otp_failed_attempts=0, status='OTP_SENT', updated_at=$5
       WHERE invitation_id=$1 AND status IN ('ISSUED','OTP_SENT')
         AND email_verified_at IS NULL AND expires_at>$5
         AND otp_failed_attempts<5
         AND (otp_last_sent_at IS NULL OR otp_last_sent_at <= $5 - interval '45 seconds')
       RETURNING invitation_id`,
      [input.invitationId, input.fullName, input.otpHash, input.otpExpiresAt, input.sentAt],
    );
    return result.rows.length === 1;
  }

  async verifyOtpAtomically(input: Parameters<ManagerRegistrationRepository['verifyOtpAtomically']>[0]): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE manager_registration_invitations
       SET otp_failed_attempts = CASE WHEN otp_hash=$2 THEN otp_failed_attempts ELSE otp_failed_attempts+1 END,
           status = CASE WHEN otp_hash=$2 THEN 'EMAIL_VERIFIED' ELSE status END,
           email_verified_at = CASE WHEN otp_hash=$2 THEN $3 ELSE email_verified_at END,
           updated_at=$3
       WHERE invitation_id=$1 AND status='OTP_SENT'
         AND email_verified_at IS NULL AND expires_at>$3
         AND otp_expires_at>$3 AND otp_failed_attempts<$4
       RETURNING email_verified_at`,
      [input.invitationId, input.candidateOtpHash, input.at, input.maxAttempts],
    );
    return result.rows.length === 1 && result.rows[0]?.email_verified_at !== null;
  }

  async saveWebAuthnChallenge(input: Parameters<ManagerRegistrationRepository['saveWebAuthnChallenge']>[0]): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE manager_registration_invitations
       SET webauthn_challenge=$2, webauthn_challenge_expires_at=$3, updated_at=$4
       WHERE invitation_id=$1 AND status='EMAIL_VERIFIED'
         AND email_verified_at IS NOT NULL AND expires_at>$4
       RETURNING invitation_id`,
      [input.invitationId, input.challenge, input.expiresAt, input.at],
    );
    return result.rows.length === 1;
  }

  async markWebAuthnVerified(input: Parameters<ManagerRegistrationRepository['markWebAuthnVerified']>[0]): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE manager_registration_invitations
       SET webauthn_credential_id=$2, webauthn_public_key=$3, webauthn_sign_count=$4,
           webauthn_transports=$5, webauthn_verified_at=$6,
           webauthn_challenge=NULL, webauthn_challenge_expires_at=NULL,
           status='WEBAUTHN_VERIFIED', updated_at=$6
       WHERE invitation_id=$1 AND status='EMAIL_VERIFIED'
         AND webauthn_challenge=$7
         AND webauthn_challenge_expires_at>$6 AND expires_at>$6
         AND email_verified_at IS NOT NULL
       RETURNING invitation_id`,
      [input.invitationId, input.credentialId, Buffer.from(input.publicKey),
       input.signCount, [...input.transports], input.at, input.expectedChallenge],
    );
    return result.rows.length === 1;
  }

  async completeRegistration(input: Parameters<ManagerRegistrationRepository['completeRegistration']>[0]): Promise<{ accountId: string; managerId: string } | null> {
    return this.database.transaction(async (tx: SqlExecutor) => {
      const selected = await tx.query<InvitationRow>(
        INVITATION_SELECT + ` WHERE i.invitation_id=$1 FOR UPDATE OF i`,
        [input.invitationId],
      );
      const invitationRow = selected.rows[0];
      if (!invitationRow) return null;
      const invitation = mapInvitation(invitationRow);
      if (invitation.status !== 'WEBAUTHN_VERIFIED' ||
          !invitation.emailVerifiedAt || !invitation.webauthnVerifiedAt ||
          invitation.expiresAt.getTime() <= input.at.getTime()) return null;

      const registry = await tx.query(
        `SELECT registry_id FROM staff_id_registry
         WHERE registry_id=$1 AND tenant_id=$2 AND outlet_id=$3
           AND invitation_kind='STAFF' AND permitted_role='manager'
           AND status IN ('ISSUED','DISTRIBUTED') AND expires_at>$4
         FOR UPDATE`,
        [invitation.registryId, invitation.tenantId, invitation.outletId, input.at],
      );
      if (registry.rows.length !== 1) return null;

      const account = await tx.query<{ account_id: string }>(
        `INSERT INTO staff_accounts
          (tenant_id, email_normalized, password_hash, email_verified_at, status)
         VALUES ($1,$2,$3,$4,'ACTIVE')
         RETURNING account_id`,
        [invitation.tenantId, invitation.authorizedEmail, input.pinHash, invitation.emailVerifiedAt],
      );
      const accountId = account.rows[0]?.account_id;
      if (!accountId) throw new Error('Staff account insert did not return an account ID.');

      await tx.query(
        `INSERT INTO staff_outlet_memberships
          (tenant_id, outlet_id, account_id, role, status)
         VALUES ($1,$2,$3,'manager','ACTIVE')`,
        [invitation.tenantId, invitation.outletId, accountId],
      );
      await tx.query(
        `INSERT INTO staff_manager_profiles (tenant_id, account_id, manager_id, full_name)
         VALUES ($1,$2,$3,$4)`,
        [invitation.tenantId, accountId, invitation.managerId, invitation.fullName],
      );
      await tx.query(
        `INSERT INTO staff_webauthn_credentials
          (credential_id, tenant_id, account_id, public_key, sign_count, transports)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [invitationRow.webauthn_credential_id, invitation.tenantId, accountId,
         invitationRow.webauthn_public_key, invitationRow.webauthn_sign_count,
         invitationRow.webauthn_transports],
      );

      const redeemed = await tx.query(
        `UPDATE staff_id_registry
         SET status='REDEEMED', redeemed_account_id=$4, redeemed_at=$5
         WHERE registry_id=$1 AND tenant_id=$2 AND outlet_id=$3
           AND status IN ('ISSUED','DISTRIBUTED')
         RETURNING registry_id`,
        [invitation.registryId, invitation.tenantId, invitation.outletId, accountId, input.at],
      );
      if (redeemed.rows.length !== 1) throw new Error('Staff registry redemption lost its locked record.');
      await tx.query(
        `INSERT INTO staff_id_registry_events
          (registry_id, tenant_id, outlet_id, event_type, actor_account_id)
         VALUES ($1,$2,$3,'REDEEMED',$4)`,
        [invitation.registryId, invitation.tenantId, invitation.outletId, accountId],
      );
      const completed = await tx.query(
        `UPDATE manager_registration_invitations
         SET status='REDEEMED', redeemed_account_id=$2, redeemed_at=$3,
             otp_hash=NULL, otp_expires_at=NULL,
             webauthn_challenge=NULL, webauthn_challenge_expires_at=NULL,
             updated_at=$3
         WHERE invitation_id=$1 AND status='WEBAUTHN_VERIFIED'
         RETURNING invitation_id`,
        [invitation.invitationId, accountId, input.at],
      );
      if (completed.rows.length !== 1) throw new Error('Manager invitation redemption lost its locked record.');
      return Object.freeze({ accountId, managerId: invitation.managerId });
    });
  }
}
