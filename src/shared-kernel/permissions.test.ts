import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PERMISSIONS,
  ROLES,
  type Permission,
  hasPermission,
  isPermission,
  isRole,
  permissionsFor,
} from './permissions.ts';

// Independent expected fixture transcribed from the approved MODULES.md §5.2.
const SPEC = {
  guest: [
    'menu:read',
    'order:create',
    'order:read:own',
    'order:modify:own',
    'assistance:create',
    'game:play',
  ],
  waiter: [
    'order:read:floor',
    'line:serve',
    'floor:read:assigned',
    'task:read',
    'task:confirm',
    'task:complete',
    'assistance:acknowledge',
    'assistance:resolve',
    'table:session:read',
  ],
  kitchen: [
    'ticket:read:station',
    'ticket:status:update:station',
  ],
  manager: [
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
  ],
  owner: [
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
  ],
  platform_operator: ['tenant:provision'],
} as const;

const EXPECTED_PERMISSIONS = [
  ...SPEC.guest,
  ...SPEC.waiter,
  ...SPEC.kitchen,
  ...SPEC.manager.filter((permission) => !SPEC.waiter.includes(permission as never) && !SPEC.kitchen.includes(permission as never)),
  ...SPEC.owner.filter((permission) => !SPEC.manager.includes(permission as never)),
  ...SPEC.platform_operator,
];

const EXPECTED_ROLES = [
  'guest',
  'waiter',
  'kitchen',
  'manager',
  'owner',
  'platform_operator',
] as const;

const sorted = (values: readonly string[]) => [...values].sort();

test('permission vocabulary matches the approved fixture exactly', () => {
  assert.deepEqual(sorted(PERMISSIONS), sorted(EXPECTED_PERMISSIONS));
});

test('permission vocabulary contains no duplicates', () => {
  assert.equal(new Set(PERMISSIONS).size, PERMISSIONS.length);
});

test('recognized roles match the approved six-role fixture', () => {
  assert.deepEqual(ROLES, EXPECTED_ROLES);
});

test('every role receives exactly its approved permission set', () => {
  for (const role of EXPECTED_ROLES) {
    assert.deepEqual(sorted(permissionsFor(role)), sorted(SPEC[role]));
  }
});

test('owner includes every manager permission', () => {
  for (const permission of SPEC.manager) {
    assert.equal(hasPermission('owner', permission), true, permission);
  }
});

test('manager does not receive owner-only permissions', () => {
  for (const permission of [
    'staff:manage:managers',
    'role:grant:owner',
    'ai:feature:enable',
    'ai:limits:write',
    'restaurant:settings:write',
  ]) {
    assert.equal(hasPermission('manager', permission), false, permission);
  }
});

test('manager may disable AI features but cannot enable them', () => {
  assert.equal(hasPermission('manager', 'ai:feature:disable'), true);
  assert.equal(hasPermission('manager', 'ai:feature:enable'), false);
});

test('ticket cancellation is restricted to manager and owner', () => {
  assert.equal(hasPermission('manager', 'ticket:cancel'), true);
  assert.equal(hasPermission('owner', 'ticket:cancel'), true);
  assert.equal(hasPermission('kitchen', 'ticket:cancel'), false);
  assert.equal(hasPermission('waiter', 'ticket:cancel'), false);
});

test('kitchen can update station ticket status but cannot cancel tickets', () => {
  assert.equal(hasPermission('kitchen', 'ticket:status:update:station'), true);
  assert.equal(hasPermission('kitchen', 'ticket:cancel'), false);
});

test('line serving permission is assigned to waiter, manager, and owner', () => {
  assert.equal(hasPermission('waiter', 'line:serve'), true);
  assert.equal(hasPermission('manager', 'line:serve'), true);
  assert.equal(hasPermission('owner', 'line:serve'), true);
  assert.equal(hasPermission('kitchen', 'line:serve'), false);
  assert.equal(hasPermission('guest', 'line:serve'), false);
});

test('assigned-floor and all-floor permissions remain distinct', () => {
  assert.equal(hasPermission('waiter', 'floor:read:assigned'), true);
  assert.equal(hasPermission('waiter', 'floor:read:all'), false);
  assert.equal(hasPermission('manager', 'floor:read:all'), true);
});

test('platform operator receives tenant provisioning only', () => {
  assert.deepEqual(permissionsFor('platform_operator'), ['tenant:provision']);
  assert.equal(hasPermission('platform_operator', 'restaurant:settings:write'), false);
  assert.equal(hasPermission('platform_operator', 'staff:manage:staff'), false);
});

test('guest has no staff or kitchen permissions', () => {
  assert.equal(hasPermission('guest', 'task:read'), false);
  assert.equal(hasPermission('guest', 'ticket:read:station'), false);
  assert.equal(hasPermission('guest', 'floor:read:assigned'), false);
});

test('AI components have no permission principal or role', () => {
  assert.equal(isRole('ai_agent'), false);
  assert.equal(ROLES.includes('ai_agent' as never), false);
  assert.deepEqual(permissionsFor('ai_agent'), []);
});

test('AI-related permission checks made as an AI role are denied', () => {
  assert.equal(hasPermission('ai_agent', 'order:create'), false);
  assert.equal(hasPermission('ai_agent', 'task:complete'), false);
  assert.equal(hasPermission('ai_agent', 'ticket:status:update:station'), false);
});

test('system actor is not a general role and is denied by default', () => {
  assert.equal(isRole('system'), false);
  assert.deepEqual(permissionsFor('system'), []);
  assert.equal(hasPermission('system', 'order:create'), false);
});

test('unknown roles and permissions are denied by default', () => {
  assert.equal(hasPermission('administrator', 'menu:read'), false);
  assert.equal(hasPermission('guest', 'menu:delete'), false);
  assert.deepEqual(permissionsFor('administrator'), []);
});

test('wildcards, prefixes, and near-miss permission strings are rejected', () => {
  for (const permission of ['*', 'order:*', 'order:', 'order:create:any', 'Order:create']) {
    assert.equal(isPermission(permission), false, permission);
    assert.equal(hasPermission('manager', permission), false, permission);
  }
});

test('role and permission matching is case-sensitive', () => {
  assert.equal(isRole('Guest'), false);
  assert.equal(isPermission('MENU:READ'), false);
  assert.equal(hasPermission('Guest', 'menu:read'), false);
});

test('non-string and missing values are denied without throwing', () => {
  assert.equal(isRole(null), false);
  assert.equal(isRole(1), false);
  assert.equal(isPermission(undefined), false);
  assert.equal(isPermission({}), false);
  assert.equal(hasPermission(null, 'menu:read'), false);
  assert.equal(hasPermission('guest', null), false);
  assert.equal(hasPermission(undefined, undefined), false);
});

test('prototype property names are not treated as roles or permissions', () => {
  for (const value of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(isRole(value), false, value);
    assert.equal(isPermission(value), false, value);
    assert.deepEqual(permissionsFor(value), []);
  }
});

test('exported role and permission lists are immutable', () => {
  assert.equal(Object.isFrozen(ROLES), true);
  assert.equal(Object.isFrozen(PERMISSIONS), true);
  assert.throws(() => (ROLES as unknown as string[]).push('root'));
  assert.throws(() => (PERMISSIONS as unknown as string[]).push('root:all'));
});

test('permission arrays returned for known and unknown roles are immutable', () => {
  assert.equal(Object.isFrozen(permissionsFor('manager')), true);
  assert.equal(Object.isFrozen(permissionsFor('unknown')), true);
  assert.throws(() => (permissionsFor('manager') as Permission[]).push('root:all' as Permission));
});

test('permission checks do not imply resource-level authorization', () => {
  // The permission predicate intentionally answers only role membership.
  // Tenant, ownership, assignment, and resource checks belong to callers.
  assert.equal(hasPermission('waiter', 'line:serve'), true);
});
