import type { Permission, Role } from './permissions.ts';

/** Hospitality service-unit kinds supported by the shared request boundary. */
export type ServiceUnitType = 'TABLE' | 'ROOM' | 'LOUNGE';

/** Staff roles may not be guest or platform-operator roles. */
export type StaffRole = Exclude<Role, 'guest' | 'platform_operator'>;

/**
 * Evidence status for a security policy that may be configured per tenant.
 * NOT_REQUIRED is valid only when the applicable policy does not require the
 * corresponding device or network verification for this request.
 */
export type PolicyVerificationStatus = 'VERIFIED' | 'NOT_REQUIRED';

/**
 * Context for an authenticated staff request.
 *
 * Every field is server-derived. `tenantId` and `outletId` are mandatory scope,
 * not client-provided filters. The resolver must re-read the current account,
 * tenant membership, outlet binding, role and shift for every protected request.
 *
 * `shiftId`, `verifiedAt`, `deviceVerification` and `networkVerification` record
 * the resolver's current-request verification result. NOT_REQUIRED is permitted
 * only when the corresponding tenant policy does not require that check.
 *
 * `contextVersion` identifies the resolved authorization snapshot; it is not a
 * credential and must not be accepted from a client. This data type alone does
 * not authenticate a context or prevent callers from constructing plain objects.
 * Runtime trust must be enforced by the identity/transport boundary.
 */
export interface StaffContext {
  readonly actorType: 'STAFF';
  readonly accountId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly role: StaffRole;
  readonly permissions: readonly Permission[];
  readonly sessionId: string;
  readonly shiftId: string;
  /** Unix timestamp in milliseconds when this context was resolved. */
  readonly verifiedAt: number;
  readonly deviceVerification: PolicyVerificationStatus;
  readonly networkVerification: PolicyVerificationStatus;
  readonly contextVersion: number;
}

/**
 * Context for a guest acting within one hospitality service-unit session.
 * In the initial restaurant implementation, the service unit is a TABLE.
 */
export interface GuestContext {
  readonly actorType: 'GUEST';
  readonly tenantId: string;
  readonly outletId: string;
  readonly serviceUnitId: string;
  readonly serviceUnitType: ServiceUnitType;
  readonly serviceUnitSessionId: string;
  readonly role: 'guest';
  readonly permissions: readonly Permission[];
}

/**
 * Context for a narrowly scoped event consumer or scheduled workflow.
 * It is tenant/outlet scoped and receives only workflow-declared permissions.
 * It is not a staff member and must not inherit the originating user's rights.
 */
export interface SystemContext {
  readonly actorType: 'SYSTEM';
  readonly tenantId: string;
  readonly outletId: string;
  readonly workflowId: string;
  readonly correlationId: string;
  readonly permissions: readonly Permission[];
}

/** Platform operators are global principals, not tenant business-data actors. */
export interface PlatformOperatorContext {
  readonly actorType: 'PLATFORM_OPERATOR';
  readonly accountId: string;
  readonly sessionId: string;
  readonly role: 'platform_operator';
  readonly permissions: readonly Permission[];
}

/** AI agents intentionally have no request-context variant or actor identity. */
export type RequestContext =
  | StaffContext
  | GuestContext
  | SystemContext
  | PlatformOperatorContext;
