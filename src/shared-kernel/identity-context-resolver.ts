import { ApplicationError } from './errors.ts';
import { isRole, permissionsFor, type Permission } from './permissions.ts';
import type {
  PolicyVerificationStatus,
  StaffContext,
  StaffRole,
} from './request-context.ts';

/** A credential verifier must validate signature/opaque-token integrity, expiry, audience and revocation. */
export interface StaffCredentialVerifier {
  verify(credential: string): Promise<{
    readonly accountId: string;
    readonly sessionId: string;
  } | null>;
}

/** Returned data must come from current authoritative records, never request claims. */
export interface ActiveStaffBindingReader {
  findActiveBinding(input: {
    readonly accountId: string;
    /** Optional outlet selector; the reader must verify the account's active binding to it. */
    readonly outletSelector?: string;
  }): Promise<{
    readonly tenantId: string;
    readonly outletId: string;
    readonly role: unknown;
    readonly authorizationVersion: number;
  } | null>;
}

export interface ActiveShiftReader {
  findActiveShift(input: {
    readonly accountId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly at: number;
  }): Promise<{ readonly shiftId: string } | null>;
}

export interface StaffPolicyEvaluator {
  verifyDevice(input: {
    readonly accountId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly deviceEvidence: unknown;
  }): Promise<PolicyVerificationStatus>;
  verifyNetwork(input: {
    readonly accountId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly networkEvidence: unknown;
  }): Promise<PolicyVerificationStatus>;
}

export interface StaffContextResolverDependencies {
  readonly credentials: StaffCredentialVerifier;
  readonly bindings: ActiveStaffBindingReader;
  readonly shifts: ActiveShiftReader;
  readonly policies: StaffPolicyEvaluator;
  readonly now?: () => number;
}

/** Only transport-authenticated material belongs here; tenant, role and permissions are not accepted. */
export interface ResolveStaffContextInput {
  readonly credential: string;
  readonly outletSelector?: string;
  readonly deviceEvidence?: unknown;
  readonly networkEvidence?: unknown;
}

const FORBIDDEN = 'The request is not authorized.';
const INVALID = 'The request could not be authenticated.';
const INTERNAL = 'The request could not be authorized at this time.';

function deny(): never {
  throw new ApplicationError('FORBIDDEN', FORBIDDEN);
}

function requireIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validPolicyStatus(value: unknown): value is PolicyVerificationStatus {
  return value === 'VERIFIED' || value === 'NOT_REQUIRED';
}

/**
 * Resolves a fresh staff authorization snapshot for one request. All authoritative
 * identity, membership, outlet, role, shift and policy facts are re-read through
 * injected server-side adapters. Client tenant IDs, roles and permission arrays
 * are deliberately absent from the input contract.
 *
 * An absent active shift is represented by shiftId: null; it does not prevent
 * authentication or context creation. The later authorization boundary must
 * enforce active-shift requirements for operations whose server-side policy
 * requires one. A malformed shift-adapter result is an infrastructure failure,
 * not equivalent to an absent shift.
 *
 * The adapters are security-critical: credential verification must check expiry,
 * audience and revocation; binding lookup must enforce active account/membership
 * and outlet ownership; shift lookup must return the current active shift or null;
 * policy evaluators may return NOT_REQUIRED only when tenant policy explicitly permits it.
 */
export function createStaffContextResolver(dependencies: StaffContextResolverDependencies) {
  const now = dependencies.now ?? Date.now;
  const trustedContexts = new WeakSet<object>();

  return Object.freeze({
    async resolve(input: ResolveStaffContextInput): Promise<StaffContext> {
      if (
        input === null || typeof input !== 'object' ||
        !requireIdentifier(input.credential) ||
        (input.outletSelector !== undefined && !requireIdentifier(input.outletSelector))
      ) {
        throw new ApplicationError('VALIDATION_FAILED', INVALID);
      }

      try {
        const principal = await dependencies.credentials.verify(input.credential);
        if (
          !principal || !requireIdentifier(principal.accountId) ||
          !requireIdentifier(principal.sessionId)
        ) deny();

        const binding = await dependencies.bindings.findActiveBinding({
          accountId: principal.accountId,
          ...(input.outletSelector === undefined ? {} : { outletSelector: input.outletSelector }),
        });
        if (
          !binding || !requireIdentifier(binding.tenantId) ||
          !requireIdentifier(binding.outletId) ||
          !isRole(binding.role) || binding.role === 'guest' ||
          binding.role === 'platform_operator' ||
          !Number.isSafeInteger(binding.authorizationVersion) ||
          binding.authorizationVersion < 1
        ) deny();

        const role = binding.role as StaffRole;
        const verifiedAt = now();
        if (!Number.isSafeInteger(verifiedAt) || verifiedAt < 0) {
          throw new ApplicationError('INTERNAL', INTERNAL);
        }

        const shift = await dependencies.shifts.findActiveShift({
          accountId: principal.accountId,
          tenantId: binding.tenantId,
          outletId: binding.outletId,
          at: verifiedAt,
        });
        if (
          shift !== null &&
          (typeof shift !== 'object' || !requireIdentifier(shift.shiftId))
        ) {
          throw new ApplicationError('INTERNAL', INTERNAL);
        }

        const [deviceVerification, networkVerification] = await Promise.all([
          dependencies.policies.verifyDevice({
            accountId: principal.accountId,
            tenantId: binding.tenantId,
            outletId: binding.outletId,
            deviceEvidence: input.deviceEvidence,
          }),
          dependencies.policies.verifyNetwork({
            accountId: principal.accountId,
            tenantId: binding.tenantId,
            outletId: binding.outletId,
            networkEvidence: input.networkEvidence,
          }),
        ]);
        if (!validPolicyStatus(deviceVerification) || !validPolicyStatus(networkVerification)) deny();

        const context: StaffContext = Object.freeze({
          actorType: 'STAFF',
          accountId: principal.accountId,
          tenantId: binding.tenantId,
          outletId: binding.outletId,
          role,
          permissions: permissionsFor(role) as readonly Permission[],
          sessionId: principal.sessionId,
          shiftId: shift?.shiftId ?? null,
          verifiedAt,
          deviceVerification,
          networkVerification,
          contextVersion: binding.authorizationVersion,
        });
        trustedContexts.add(context);
        return context;
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        // Infrastructure errors fail closed without exposing adapter details.
        throw new ApplicationError('INTERNAL', INTERNAL);
      }
    },

    /** True only for the exact frozen context object emitted by this resolver instance. */
    isTrusted(context: unknown): context is StaffContext {
      return typeof context === 'object' && context !== null && trustedContexts.has(context);
    },
  });
}
