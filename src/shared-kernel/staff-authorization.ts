import { ApplicationError } from './errors.ts';
import { hasPermission, type Permission } from './permissions.ts';
import type { StaffContext } from './request-context.ts';
import type { StaffRequestScope } from './identity-context-resolver.ts';

export interface StaffOperationPolicy {
  readonly permission: Permission;
  readonly requiresActiveShift: boolean;
}

/** Policies are server-owned configuration; never build them from request data. */
export type StaffOperationPolicies = Readonly<Record<string, StaffOperationPolicy>>;

export interface StaffResourceScopeChecker {
  /** Must verify tenant, outlet, ownership, assignment and session constraints from authoritative storage. */
  isAllowed(input: {
    readonly context: StaffContext;
    readonly operation: string;
    readonly resource: unknown;
  }): Promise<boolean>;
}

export interface StaffAuthorizationDependencies {
  readonly isTrustedContext: (context: unknown, scope: StaffRequestScope) => context is StaffContext;
  readonly resourceScopes: StaffResourceScopeChecker;
  readonly operations: StaffOperationPolicies;
}

export interface AuthorizeStaffOperationInput {
  readonly context: unknown;
  readonly requestScope: StaffRequestScope;
  readonly operation: string;
  readonly resource: unknown;
}

const DENIED = 'The request is not authorized.';
const INTERNAL = 'The request could not be authorized at this time.';

function deny(): never {
  throw new ApplicationError('FORBIDDEN', DENIED);
}

/**
 * Staff authorization is deny-by-default. Permission checks are necessary but
 * never replace authoritative resource-scope checks. The transport must pass
 * the exact request scope used to resolve the context.
 */
export function createStaffAuthorizer(dependencies: StaffAuthorizationDependencies) {
  return Object.freeze({
    async authorize(input: AuthorizeStaffOperationInput): Promise<void> {
      if (
        input === null || typeof input !== 'object' ||
        typeof input.operation !== 'string' || input.operation.trim().length === 0 ||
        !dependencies.isTrustedContext(input.context, input.requestScope)
      ) deny();

      const policy = dependencies.operations[input.operation];
      if (
        !policy || typeof policy !== 'object' ||
        typeof policy.requiresActiveShift !== 'boolean' ||
        !hasPermission(input.context.role, policy.permission) ||
        !input.context.permissions.includes(policy.permission)
      ) deny();

      if (policy.requiresActiveShift && input.context.shiftId === null) deny();

      try {
        const allowed = await dependencies.resourceScopes.isAllowed({
          context: input.context,
          operation: input.operation,
          resource: input.resource,
        });
        if (allowed !== true) deny();
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('INTERNAL', INTERNAL);
      }
    },
  });
}
