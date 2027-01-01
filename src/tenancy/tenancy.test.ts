import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TenancyService,
  type Outlet,
  type Tenant,
  type TenancyRepository,
} from './tenancy.ts';
import type {
  PlatformOperatorContext,
  StaffContext,
} from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

const now = new Date('2026-12-27T00:00:00.000Z');
const tenant: Tenant = {
  tenantId: 'tenant-a', displayName: 'Northstar Hospitality', status: 'ACTIVE',
  createdAt: now, updatedAt: now,
};
const outlet: Outlet = {
  tenantId: 'tenant-a', outletId: 'outlet-a', displayName: 'Central',
  status: 'ACTIVE', createdAt: now, updatedAt: now,
};
const owner: StaffContext = {
  actorType: 'STAFF', accountId: 'account-a', tenantId: 'tenant-a',
  outletId: 'outlet-a', role: 'owner', permissions: ['restaurant:settings:write'],
  sessionId: 'session-a', shiftId: null, verifiedAt: 1,
  deviceVerification: 'NOT_REQUIRED', networkVerification: 'NOT_REQUIRED', contextVersion: 1,
};
const manager: StaffContext = { ...owner, role: 'manager', permissions: [] };
const platform: PlatformOperatorContext = {
  actorType: 'PLATFORM_OPERATOR', accountId: 'operator-a', sessionId: 'session-op',
  role: 'platform_operator', permissions: ['tenant:provision'],
};

class FakeRepository implements TenancyRepository {
  tenants = new Map([[tenant.tenantId, tenant]]);
  outlets = new Map([[outlet.outletId, outlet]]);
  lastTenantScope: string | undefined;

  async createTenant(input: { displayName: string }): Promise<Tenant> {
    const created = { ...tenant, tenantId: 'tenant-new', displayName: input.displayName };
    this.tenants.set(created.tenantId, created);
    return created;
  }
  async findTenant(tenantId: string): Promise<Tenant | null> {
    this.lastTenantScope = tenantId;
    return this.tenants.get(tenantId) ?? null;
  }
  async updateTenant(tenantId: string, input: { displayName?: string }): Promise<Tenant | null> {
    const current = this.tenants.get(tenantId);
    if (!current) return null;
    const updated = { ...current, ...input, updatedAt: now };
    this.tenants.set(tenantId, updated);
    return updated;
  }
  async createOutlet(input: { tenantId: string; displayName: string }): Promise<Outlet> {
    const created = { ...outlet, tenantId: input.tenantId, outletId: 'outlet-new', displayName: input.displayName };
    this.outlets.set(created.outletId, created);
    return created;
  }
  async findOutlet(tenantId: string, outletId: string): Promise<Outlet | null> {
    this.lastTenantScope = tenantId;
    const found = this.outlets.get(outletId);
    return found?.tenantId === tenantId ? found : null;
  }
  async listOutlets(tenantId: string): Promise<readonly Outlet[]> {
    this.lastTenantScope = tenantId;
    return [...this.outlets.values()].filter((item) => item.tenantId === tenantId);
  }
  async updateOutlet(tenantId: string, outletId: string, input: { displayName?: string; status?: Outlet['status'] }): Promise<Outlet | null> {
    const current = await this.findOutlet(tenantId, outletId);
    if (!current) return null;
    const updated = { ...current, ...input, updatedAt: now };
    this.outlets.set(outletId, updated);
    return updated;
  }
}

function appError(promise: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ApplicationError);
    assert.equal(error.code, code);
    return true;
  });
}

test('tenant provisioning requires the platform provisioning permission', async () => {
  const service = new TenancyService(new FakeRepository());
  const created = await service.createTenant(platform, { displayName: '  New Business  ' });
  assert.equal(created.displayName, 'New Business');
  await appError(service.createTenant({ ...platform, permissions: [] }, { displayName: 'Denied' }), 'FORBIDDEN');
});

test('business and outlet names are trimmed and validated', async () => {
  const service = new TenancyService(new FakeRepository());
  await appError(service.createTenant(platform, { displayName: '   ' }), 'VALIDATION_FAILED');
  await appError(service.createOutlet(owner, { displayName: 'x'.repeat(201) }), 'VALIDATION_FAILED');
});

test('tenant reads derive scope from the verified context', async () => {
  const repository = new FakeRepository();
  const service = new TenancyService(repository);
  assert.equal((await service.getTenant(owner)).tenantId, 'tenant-a');
  assert.equal(repository.lastTenantScope, owner.tenantId);
});

test('only an owner with settings permission can update tenant settings', async () => {
  const service = new TenancyService(new FakeRepository());
  await appError(service.updateTenant(manager, { displayName: 'Changed' }), 'FORBIDDEN');
  const updated = await service.updateTenant(owner, { displayName: '  Updated Business ' });
  assert.equal(updated.displayName, 'Updated Business');
});

test('outlet creation derives tenant ID from context, not caller input', async () => {
  const service = new TenancyService(new FakeRepository());
  const created = await service.createOutlet(owner, { displayName: '  Riverside ' });
  assert.equal(created.tenantId, owner.tenantId);
  assert.equal(created.displayName, 'Riverside');
});

test('outlet listing is constrained to the current tenant', async () => {
  const repository = new FakeRepository();
  repository.outlets.set('other-outlet', { ...outlet, tenantId: 'tenant-other', outletId: 'other-outlet' });
  const service = new TenancyService(repository);
  const result = await service.listOutlets(owner);
  assert.deepEqual(result.map((item) => item.outletId), ['outlet-a']);
  assert.equal(repository.lastTenantScope, owner.tenantId);
});

test('cross-tenant outlet lookup returns NOT_FOUND', async () => {
  const repository = new FakeRepository();
  repository.outlets.set('foreign', { ...outlet, tenantId: 'tenant-other', outletId: 'foreign' });
  const service = new TenancyService(repository);
  await appError(service.getOutlet(owner, 'foreign'), 'NOT_FOUND');
});

test('outlet status can be suspended and reactivated', async () => {
  const service = new TenancyService(new FakeRepository());
  const suspended = await service.updateOutlet(owner, 'outlet-a', { status: 'SUSPENDED' });
  assert.equal(suspended.status, 'SUSPENDED');
  const active = await service.updateOutlet(owner, 'outlet-a', { status: 'ACTIVE' });
  assert.equal(active.status, 'ACTIVE');
});

test('closed outlet is terminal', async () => {
  const repository = new FakeRepository();
  repository.outlets.set('outlet-a', { ...outlet, status: 'CLOSED' });
  const service = new TenancyService(repository);
  await appError(service.updateOutlet(owner, 'outlet-a', { status: 'ACTIVE' }), 'CONFLICT_STATE');
});

test('missing outlet identifiers are rejected', async () => {
  const service = new TenancyService(new FakeRepository());
  await appError(service.getOutlet(owner, ' '), 'VALIDATION_FAILED');
});
