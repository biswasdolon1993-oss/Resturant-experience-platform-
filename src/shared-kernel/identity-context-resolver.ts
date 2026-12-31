import { ApplicationError } from './errors.ts';
import { isRole, permissionsFor, type Permission } from './permissions.ts';
import type {
  PolicyVerificationStatus,
  StaffContext,
  StaffRole,
} from './request-context.ts';

/** A transport credential verifier must validate integrity, expiry, audience and revocation. */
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
    readonly outletSelector: string;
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
  }): Promise<PolicyVerificationStatus | 'UNVERIFIED' | 'UNAVAILABLE'>;
  verifyNetwork(input: {
    readonly accountId: string;
    readonly tenantId: string;
    readonly outletId: string;
    readonly networkEvidence: unknown;
  }): Promise<PolicyVerificationStatus | 'UNVERIFIED' | 'UNAVAILABLE'>;
}

export interface StaffContextResolverDependencies {
  readonly credentials: StaffCredentialVerifier;
  readonly bindings: ActiveStaffBindingReader;
  readonly shifts: ActiveShiftReader;
  readonly policies: StaffPolicyEvaluator;
  readonly now?: () => number;
}

/** Opaque object created and lifecycle-managed by the resolver for one transport request. */
export interface StaffRequestScope {
  readonly requestScope: true;
}

export interface ResolveStaffContextInput {
  readonly credential: string;
  readonly outletSelector: string;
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
 * Resolves a fresh staff authorization snapshot for an explicitly selected outlet
 * and binds it to a live request scope. Account-wide login/session establishment is
 * separate; this resolver never guesses a default outlet. The transport must create
 * one scope per request, pass the verified outlet selector to resolve, and close the
 * scope in a finally block. A context is trusted only with its exact live scope.
 */
export function createStaffContextResolver(dependencies: StaffContextResolverDependencies) {
  const now = dependencies.now ?? Date.now;
  const activeScopes = new WeakSet<object>();
  const contextScopes = new WeakMap<object, object>();

  return Object.freeze({
    beginRequestScope(): StaffRequestScope {
      const scope = Object.freeze({ requestScope: true as const });
      activeScopes.add(scope);
      return scope;
    },

    closeRequestScope(scope: StaffRequestScope): void {
      if (typeof scope === 'object' && scope !== null) activeScopes.delete(scope);
    },

    async resolve(input: ResolveStaffContextInput, scope: StaffRequestScope): Promise<StaffContext> {
      if (
        input === null || typeof input !== 'object' ||
        !requireIdentifier(input.credential) ||
        !requireIdentifier(input.outletSelector) ||
        typeof scope !== 'object' || scope === null || !activeScopes.has(scope)
      ) {
        throw new ApplicationError('VALIDATION_FAILED', INVALID);
      }

      try {
        const principal = await dependencies.credentials.verify(input.credential);
        if (!principal || !requireIdentifier(principal.accountId) || !requireIdentifier(principal.sessionId)) deny();

        const binding = await dependencies.bindings.findActiveBinding({
          accountId: principal.accountId,
          outletSelector: input.outletSelector,
        });
        if (
          !binding || !requireIdentifier(binding.tenantId) ||
          !requireIdentifier(binding.outletId) || binding.outletId !== input.outletSelector || !isRole(binding.role) ||
          binding.role === 'guest' || binding.role === 'platform_operator' ||
          !Number.isSafeInteger(binding.authorizationVersion) || binding.authorizationVersion < 1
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
        if (shift !== null && (typeof shift !== 'object' || !requireIdentifier(shift.shiftId))) {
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
        contextScopes.set(context, scope);
        return context;
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('INTERNAL', INTERNAL);
      }
    },

    /** Exact object + exact still-open scope; copied, foreign or expired contexts fail. */
    isTrusted(context: unknown, scope: StaffRequestScope): context is StaffContext {
      return typeof context === 'object' && context !== null &&
        typeof scope === 'object' && scope !== null &&
        activeScopes.has(scope) && contextScopes.get(context) === scope;
    },
  });
}
