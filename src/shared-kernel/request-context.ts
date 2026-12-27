import type { Permission, Role } from './permissions.ts';

/** Hospitality service-unit kinds supported by the shared request boundary. */
export type ServiceUnitType = 'TABLE' | 'ROOM' | 'LOUNGE';

/** Staff roles may not be guest or platform-operator roles. */
export type StaffRole = Exclude<Role, 'guest' | 'platform_operator'>;

/**
 * Context for an authenticated staff request.
 *
 * `tenantId` and `outletId` are mandatory scope, not client-provided filters.
 * The identity resolver must derive them from the authenticated staff binding
 * for the current request. This type alone does not authenticate the context.
 */
export interface StaffContext {
  readonly actorType: 'STAFF';
  readonly accountId: string;
  readonly tenantId: string;
  readonly outletId: string;
  readonly role: StaffRole;
  readonly permissions: readonly Permission[];
  readonly sessionId: string;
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
