import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from './errors.ts';
import { createStaffContextResolver } from './identity-context-resolver.ts';
import type { StaffContextResolverDependencies } from './identity-context-resolver.ts';

type DependencyOverrides = {
  credentials?: Partial<StaffContextResolverDependencies['credentials']>;
  bindings?: Partial<StaffContextResolverDependencies['bindings']>;
  shifts?: Partial<StaffContextResolverDependencies['shifts']>;
  policies?: Partial<StaffContextResolverDependencies['policies']>;
  now?: () => number;
};

function dependencies(overrides: DependencyOverrides = {}) {
  const calls: string[] = [];
  const base: StaffContextResolverDependencies = {
    credentials: { verify: async (credential) => { calls.push('credential'); return credential === 'valid' ? { accountId: 'acct-1', sessionId: 'session-1' } : null; } },
    bindings: { findActiveBinding: async ({ accountId, outletSelector }) => { calls.push('binding'); return accountId === 'acct-1' && (!outletSelector || outletSelector === 'outlet-1') ? { tenantId: 'tenant-1', outletId: 'outlet-1', role: 'manager', authorizationVersion: 3 } : null; } },
    shifts: { findActiveShift: async ({ accountId, tenantId, outletId }) => { calls.push('shift'); return accountId === 'acct-1' && tenantId === 'tenant-1' && outletId === 'outlet-1' ? { shiftId: 'shift-1' } : null; } },
    policies: {
      verifyDevice: async () => { calls.push('device'); return 'VERIFIED'; },
      verifyNetwork: async () => { calls.push('network'); return 'NOT_REQUIRED'; },
    },
    now: () => 1_800_000_000_000,
  };
  return {
    deps: {
      ...base,
      ...overrides,
      credentials: { ...base.credentials, ...overrides.credentials },
      bindings: { ...base.bindings, ...overrides.bindings },
      shifts: { ...base.shifts, ...overrides.shifts },
      policies: { ...base.policies, ...overrides.policies },
    },
    calls,
  };
}

const validInput = { credential: 'valid', outletSelector: 'outlet-1', deviceEvidence: { id: 'device' }, networkEvidence: { ip: '127.0.0.1' } };

test('resolves a frozen staff context from authoritative adapters and canonical permissions', async () => {
  const { deps } = dependencies();
  const resolver = createStaffContextResolver(deps);
  const context = await resolver.resolve(validInput);
  assert.equal(context.actorType, 'STAFF');
  assert.equal(context.accountId, 'acct-1');
  assert.equal(context.tenantId, 'tenant-1');
  assert.equal(context.outletId, 'outlet-1');
  assert.equal(context.role, 'manager');
  assert.ok(context.permissions.includes('dashboard:read'));
  assert.equal(context.shiftId, 'shift-1');
  assert.equal(context.deviceVerification, 'VERIFIED');
  assert.equal(context.networkVerification, 'NOT_REQUIRED');
  assert.equal(context.contextVersion, 3);
  assert.equal(Object.isFrozen(context), true);
  assert.equal(resolver.isTrusted(context), true);
});

test('resolves staff context when no shift is active; shift policy is enforced per operation later', async () => {
  const { deps } = dependencies({ shifts: { findActiveShift: async () => null } });
  const resolver = createStaffContextResolver(deps);
  const context = await resolver.resolve(validInput);
  assert.equal(context.actorType, 'STAFF');
  assert.equal(context.shiftId, null);
  assert.equal(resolver.isTrusted(context), true);
});

test('rejects malformed active-shift adapter data instead of treating it as no shift', async () => {
  const { deps } = dependencies({ shifts: { findActiveShift: async () => ({ shiftId: ' ' }) } });
  await assert.rejects(
    () => createStaffContextResolver(deps).resolve(validInput),
    (e: unknown) => e instanceof ApplicationError && e.code === 'INTERNAL',
  );
});

test('rejects invalid input before invoking security adapters', async () => {
  const { deps, calls } = dependencies();
  const resolver = createStaffContextResolver(deps);
  await assert.rejects(() => resolver.resolve({ credential: ' ' }), (e: unknown) => e instanceof ApplicationError && e.code === 'VALIDATION_FAILED');
  assert.deepEqual(calls, []);
});

test('rejects invalid, expired or revoked credentials represented by verifier denial', async () => {
  const { deps } = dependencies();
  const resolver = createStaffContextResolver(deps);
  await assert.rejects(() => resolver.resolve({ credential: 'invalid' }), (e: unknown) => e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('rejects missing active account membership or outlet binding', async () => {
  const { deps } = dependencies({ bindings: { findActiveBinding: async () => null } });
  const resolver = createStaffContextResolver(deps);
  await assert.rejects(() => resolver.resolve(validInput), (e: unknown) => e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('rejects guest and platform operator roles on staff resolver', async () => {
  for (const role of ['guest', 'platform_operator', 'not-a-role']) {
    const { deps } = dependencies({ bindings: { findActiveBinding: async () => ({ tenantId: 't', outletId: 'o', role, authorizationVersion: 1 }) } });
    await assert.rejects(() => createStaffContextResolver(deps).resolve(validInput), (e: unknown) => e instanceof ApplicationError && e.code === 'FORBIDDEN');
  }
});

test('rejects failed or malformed device and network policy results', async () => {
  const device = dependencies({ policies: { verifyDevice: async () => { throw new Error('sensitive adapter detail'); }, verifyNetwork: async () => 'VERIFIED' } });
  await assert.rejects(() => createStaffContextResolver(device.deps).resolve(validInput), (e: unknown) => e instanceof ApplicationError && e.code === 'INTERNAL' && !e.message.includes('sensitive'));
  const malformed = dependencies({ policies: { verifyDevice: async () => 'CLIENT_CLAIMED' as never, verifyNetwork: async () => 'VERIFIED' } });
  await assert.rejects(() => createStaffContextResolver(malformed.deps).resolve(validInput), (e: unknown) => e instanceof ApplicationError && e.code === 'FORBIDDEN');
});

test('does not accept client tenant, role or permissions as resolver inputs', async () => {
  const { deps } = dependencies();
  const resolver = createStaffContextResolver(deps);
  const forged = { ...validInput, tenantId: 'attacker-tenant', role: 'owner', permissions: ['tenant:provision'] } as typeof validInput;
  const context = await resolver.resolve(forged);
  assert.equal(context.tenantId, 'tenant-1');
  assert.equal(context.role, 'manager');
  assert.equal(context.permissions.includes('tenant:provision'), false);
});

test('rejects copied, mutated and cross-resolver contexts as untrusted', async () => {
  const { deps } = dependencies();
  const resolverA = createStaffContextResolver(deps);
  const resolverB = createStaffContextResolver(deps);
  const context = await resolverA.resolve(validInput);
  assert.equal(resolverA.isTrusted(context), true);
  assert.equal(resolverB.isTrusted(context), false);
  assert.equal(resolverA.isTrusted({ ...context }), false);
  assert.equal(Reflect.set(context, 'role', 'owner'), false);
});

test('re-reads authoritative identity and policy state for every resolution', async () => {
  const { deps, calls } = dependencies();
  const resolver = createStaffContextResolver(deps);
  await resolver.resolve(validInput);
  await resolver.resolve(validInput);
  assert.equal(calls.filter((call) => call === 'credential').length, 2);
  assert.equal(calls.filter((call) => call === 'binding').length, 2);
  assert.equal(calls.filter((call) => call === 'shift').length, 2);
  assert.equal(calls.filter((call) => call === 'device').length, 2);
  assert.equal(calls.filter((call) => call === 'network').length, 2);
});

test('does not expose infrastructure exception details', async () => {
  const { deps } = dependencies({ credentials: { verify: async () => { throw new Error('token=secret'); } } });
  await assert.rejects(() => createStaffContextResolver(deps).resolve(validInput), (e: unknown) => e instanceof ApplicationError && e.code === 'INTERNAL' && e.message === 'The request could not be authorized at this time.' && !e.message.includes('secret'));
});
