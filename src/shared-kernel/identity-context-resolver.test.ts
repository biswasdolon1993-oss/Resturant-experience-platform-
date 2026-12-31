import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from './errors.ts';
import { createStaffContextResolver } from './identity-context-resolver.ts';

function setup(shift: { shiftId: string } | null = { shiftId: 'shift-1' }, outletId = 'o1', deviceStatus: 'VERIFIED' | 'NOT_REQUIRED' | 'UNVERIFIED' | 'UNAVAILABLE' = 'VERIFIED', networkStatus: 'VERIFIED' | 'NOT_REQUIRED' | 'UNVERIFIED' | 'UNAVAILABLE' = 'NOT_REQUIRED') {
  const resolver = createStaffContextResolver({
    credentials: { verify: async (credential) => credential === 'valid' ? { accountId: 'a1', sessionId: 's1' } : null },
    bindings: { findActiveBinding: async () => ({ tenantId: 't1', outletId, role: 'manager', authorizationVersion: 2 }) },
    shifts: { findActiveShift: async () => shift },
    policies: { verifyDevice: async () => deviceStatus, verifyNetwork: async () => networkStatus },
    now: () => 1_800_000_000_000,
  });
  return resolver;
}
const input = { credential: 'valid' };

test('binds a resolved frozen context to its exact live request scope', async () => {
  const resolver = setup();
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ ...input, outletSelector: 'o1' }, scope);
  assert.equal(resolver.isTrusted(context, scope), true);
  assert.equal(Object.isFrozen(context), true);
});

test('rejects copied contexts and contexts paired with another request scope', async () => {
  const resolver = setup();
  const first = resolver.beginRequestScope();
  const second = resolver.beginRequestScope();
  const context = await resolver.resolve({ ...input, outletSelector: 'o1' }, first);
  assert.equal(resolver.isTrusted({ ...context }, first), false);
  assert.equal(resolver.isTrusted(context, second), false);
});

test('closing a request scope immediately invalidates its context', async () => {
  const resolver = setup();
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ ...input, outletSelector: 'o1' }, scope);
  resolver.closeRequestScope(scope);
  assert.equal(resolver.isTrusted(context, scope), false);
});

test('does not resolve against an unrecognized or closed request scope', async () => {
  const resolver = setup();
  const scope = resolver.beginRequestScope();
  resolver.closeRequestScope(scope);
  await assert.rejects(() => resolver.resolve({ ...input, outletSelector: 'o1' }, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'VALIDATION_FAILED');
});

test('does not trust contexts from another resolver instance', async () => {
  const firstResolver = setup();
  const secondResolver = setup();
  const scope = firstResolver.beginRequestScope();
  const context = await firstResolver.resolve({ ...input, outletSelector: 'o1' }, scope);
  assert.equal(secondResolver.isTrusted(context, scope), false);
});

test('retains optional-shift semantics within a request scope', async () => {
  const resolver = setup(null);
  const scope = resolver.beginRequestScope();
  const context = await resolver.resolve({ ...input, outletSelector: 'o1' }, scope);
  assert.equal(context.shiftId, null);
  assert.equal(resolver.isTrusted(context, scope), true);
});

test('fails closed when credential verification denies the request', async () => {
  const resolver = setup();
  const scope = resolver.beginRequestScope();
  await assert.rejects(() => resolver.resolve({ credential: 'bad', outletSelector: 'o1' }, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('requires an explicit outlet selector before resolving staff context', async () => {
  const resolver = setup();
  const scope = resolver.beginRequestScope();
  await assert.rejects(() => resolver.resolve({ credential: 'valid' } as never, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'VALIDATION_FAILED');
  await assert.rejects(() => resolver.resolve({ credential: 'valid', outletSelector: '   ' }, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'VALIDATION_FAILED');
});

test('rejects a binding that does not match the explicitly selected outlet', async () => {
  const resolver = setup({ shiftId: 'shift-1' }, 'different-outlet');
  const scope = resolver.beginRequestScope();
  await assert.rejects(() => resolver.resolve({ credential: 'valid', outletSelector: 'o1' }, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('fails closed when required device verification is unavailable', async () => {
  const resolver = setup({ shiftId: 'shift-1' }, 'o1', 'UNAVAILABLE');
  const scope = resolver.beginRequestScope();
  await assert.rejects(() => resolver.resolve({ ...input, outletSelector: 'o1' }, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('fails closed when required network verification is unavailable', async () => {
  const resolver = setup({ shiftId: 'shift-1' }, 'o1', 'VERIFIED', 'UNAVAILABLE');
  const scope = resolver.beginRequestScope();
  await assert.rejects(() => resolver.resolve({ ...input, outletSelector: 'o1' }, scope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('fails closed when device or network evidence is explicitly unverified', async () => {
  const deviceResolver = setup({ shiftId: 'shift-1' }, 'o1', 'UNVERIFIED');
  const deviceScope = deviceResolver.beginRequestScope();
  await assert.rejects(() => deviceResolver.resolve({ ...input, outletSelector: 'o1' }, deviceScope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
  const networkResolver = setup({ shiftId: 'shift-1' }, 'o1', 'VERIFIED', 'UNVERIFIED');
  const networkScope = networkResolver.beginRequestScope();
  await assert.rejects(() => networkResolver.resolve({ ...input, outletSelector: 'o1' }, networkScope), (e: unknown) =>
    e instanceof ApplicationError && e.code === 'FORBIDDEN');
});
