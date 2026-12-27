import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from './errors.ts';
import { createStaffContextResolver } from './identity-context-resolver.ts';
import { createStaffAuthorizer } from './staff-authorization.ts';

function setup(shift: { shiftId: string } | null = { shiftId: 'shift-1' }) {
  const resolver = createStaffContextResolver({
    credentials: { verify: async () => ({ accountId: 'a1', sessionId: 's1' }) },
    bindings: { findActiveBinding: async () => ({ tenantId: 't1', outletId: 'o1', role: 'manager', authorizationVersion: 1 }) },
    shifts: { findActiveShift: async () => shift },
    policies: { verifyDevice: async () => 'VERIFIED', verifyNetwork: async () => 'VERIFIED' },
  });
  const authorizer = createStaffAuthorizer({
    isTrustedContext: resolver.isTrusted,
    operations: {
      'menu.update': { permission: 'menu:write', requiresActiveShift: true },
      'dashboard.read': { permission: 'dashboard:read', requiresActiveShift: false },
    },
    resourceScopes: { isAllowed: async ({ context, resource }) =>
      context.tenantId === 't1' && context.outletId === 'o1' &&
      resource !== null && typeof resource === 'object' &&
      (resource as { tenantId?: unknown }).tenantId === context.tenantId &&
      (resource as { outletId?: unknown }).outletId === context.outletId },
  });
  return { resolver, authorizer };
}
const resource = { tenantId: 't1', outletId: 'o1', id: 'menu-1' };

test('allows an operation when trust, permission, shift and resource scope all pass', async () => {
  const { resolver, authorizer } = setup();
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  await assert.doesNotReject(() => authorizer.authorize({ context, requestScope: scope, operation: 'menu.update', resource }));
});

test('denies a forged or copied context before resource access', async () => {
  const { resolver } = setup();
  let checks = 0;
  const authorizer = createStaffAuthorizer({
    isTrustedContext: resolver.isTrusted,
    operations: { 'dashboard.read': { permission: 'dashboard:read', requiresActiveShift: false } },
    resourceScopes: { isAllowed: async () => { checks++; return true; } },
  });
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  await assert.rejects(() => authorizer.authorize({ context: { ...context }, requestScope: scope, operation: 'dashboard.read', resource }), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
  assert.equal(checks, 0);
});

test('denies missing permissions and unknown operations', async () => {
  const { resolver, authorizer } = setup();
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  await assert.rejects(() => authorizer.authorize({ context, requestScope: scope, operation: 'unknown', resource }), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
  const missingPermissionAuthorizer = createStaffAuthorizer({
    isTrustedContext: resolver.isTrusted,
    operations: {
      'owner.grant': { permission: 'role:grant:owner', requiresActiveShift: false },
    },
    resourceScopes: { isAllowed: async () => true },
  });
  await assert.rejects(() => missingPermissionAuthorizer.authorize({
    context, requestScope: scope, operation: 'owner.grant', resource,
  }), (e: unknown) => e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('enforces shift policy per operation rather than per staff login', async () => {
  const { resolver, authorizer } = setup(null);
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  await assert.doesNotReject(() => authorizer.authorize({ context, requestScope: scope, operation: 'dashboard.read', resource }));
  await assert.rejects(() => authorizer.authorize({ context, requestScope: scope, operation: 'menu.update', resource }), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('denies cross-tenant or cross-outlet resources using authoritative scope checker', async () => {
  const { resolver, authorizer } = setup();
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  await assert.rejects(() => authorizer.authorize({ context, requestScope: scope, operation: 'menu.update', resource: { tenantId: 'other', outletId: 'o1' } }), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('denies when resource-scope adapter fails closed without leaking details', async () => {
  const { resolver } = setup();
  const authorizer = createStaffAuthorizer({
    isTrustedContext: resolver.isTrusted,
    operations: { 'dashboard.read': { permission: 'dashboard:read', requiresActiveShift: false } },
    resourceScopes: { isAllowed: async () => { throw new Error('database secret'); } },
  });
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  await assert.rejects(() => authorizer.authorize({ context, requestScope: scope, operation: 'dashboard.read', resource }), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'INTERNAL' && !e.message.includes('secret'));
});

test('rejects authorization after the request scope is closed', async () => {
  const { resolver, authorizer } = setup();
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope);
  resolver.closeRequestScope(scope);
  await assert.rejects(() => authorizer.authorize({ context, requestScope: scope, operation: 'dashboard.read', resource }), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});
