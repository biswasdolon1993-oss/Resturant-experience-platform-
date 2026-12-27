/**
 * Canonical permission vocabulary and role-to-permission assignments.
 *
 * This module is a static authorization policy map only. It does not establish
 * identity, tenant membership, resource ownership, or runtime authorization
 * context. Callers must perform those checks separately.
 *
 * System actors use workflow-specific scopes and are intentionally not
 * represented as a general role here. AI components are not permission
 * principals and are intentionally absent from the role vocabulary.
 */

export const PERMISSIONS = Object.freeze([
  'menu:read',
  'order:create',
  'order:read:own',
  'order:modify:own',
  'assistance:create',
  'game:play',
  'order:read:floor',
  'line:serve',
  'floor:read:assigned',
  'task:read',
  'task:confirm',
  'task:complete',
  'assistance:acknowledge',
  'assistance:resolve',
  'table:session:read',
  'ticket:read:station',
  'ticket:status:update:station',
  'menu:write',
  'table:manage',
  'table:token:rotate',
  'table:session:end',
  'staff:manage:staff',
  'order:cancel',
  'ticket:cancel',
  'delivery:redeliver',
  'floor:read:all',
  'floor:layout:write',
  'floor:assignment:write',
  'ai:feature:disable',
  'dashboard:read',
  'staff:manage:managers',
  'role:grant:owner',
  'ai:feature:enable',
  'ai:limits:write',
  'restaurant:settings:write',
  'tenant:provision',
] as const);

export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = Object.freeze([
  'guest',
  'waiter',
  'kitchen',
  'manager',
  'owner',
  'platform_operator',
] as const);

export type Role = (typeof ROLES)[number];

const GUEST_PERMISSIONS = Object.freeze([
  'menu:read',
  'order:create',
  'order:read:own',
  'order:modify:own',
  'assistance:create',
  'game:play',
] as const satisfies readonly Permission[]);

const WAITER_PERMISSIONS = Object.freeze([
  'order:read:floor',
  'line:serve',
  'floor:read:assigned',
  'task:read',
  'task:confirm',
  'task:complete',
  'assistance:acknowledge',
  'assistance:resolve',
  'table:session:read',
] as const satisfies readonly Permission[]);

const KITCHEN_PERMISSIONS = Object.freeze([
  'ticket:read:station',
  'ticket:status:update:station',
] as const satisfies readonly Permission[]);

const MANAGER_PERMISSIONS = Object.freeze([
  'order:read:floor',
  'line:serve',
  'floor:read:assigned',
  'task:read',
  'task:confirm',
  'task:complete',
  'assistance:acknowledge',
  'assistance:resolve',
  'table:session:read',
  'ticket:read:station',
  'ticket:status:update:station',
  'menu:write',
  'table:manage',
  'table:token:rotate',
  'table:session:end',
  'staff:manage:staff',
  'order:cancel',
  'ticket:cancel',
  'delivery:redeliver',
  'floor:read:all',
  'floor:layout:write',
  'floor:assignment:write',
  'ai:feature:disable',
  'dashboard:read',
] as const satisfies readonly Permission[]);

const OWNER_PERMISSIONS = Object.freeze([
  ...MANAGER_PERMISSIONS,
  'staff:manage:managers',
  'role:grant:owner',
  'ai:feature:enable',
  'ai:limits:write',
  'restaurant:settings:write',
] as const satisfies readonly Permission[]);

const PLATFORM_OPERATOR_PERMISSIONS = Object.freeze([
  'tenant:provision',
] as const satisfies readonly Permission[]);

/**
 * The policy map is private so callers cannot mutate authorization policy.
 * Every value is a frozen array; Object.freeze alone would not freeze a Map's
 * entries or the contents of a Set.
 */
const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> =
  Object.freeze({
    guest: GUEST_PERMISSIONS,
    waiter: WAITER_PERMISSIONS,
    kitchen: KITCHEN_PERMISSIONS,
    manager: MANAGER_PERMISSIONS,
    owner: OWNER_PERMISSIONS,
    platform_operator: PLATFORM_OPERATOR_PERMISSIONS,
  });

const EMPTY_PERMISSIONS: readonly Permission[] = Object.freeze([]);

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function isPermission(value: unknown): value is Permission {
  return (
    typeof value === 'string' &&
    (PERMISSIONS as readonly string[]).includes(value)
  );
}

/** Returns an immutable permission list; unknown roles receive no permissions. */
export function permissionsFor(role: unknown): readonly Permission[] {
  if (!isRole(role)) return EMPTY_PERMISSIONS;
  return ROLE_PERMISSIONS[role];
}

/**
 * Checks exact role permission membership only.
 * This is necessary but not sufficient for an authorized operation: callers
 * must also enforce tenant, resource, ownership, assignment, and session scope.
 */
export function hasPermission(
  role: unknown,
  permission: unknown,
): boolean {
  if (!isRole(role) || !isPermission(permission)) return false;
  return ROLE_PERMISSIONS[role].includes(permission);
}
