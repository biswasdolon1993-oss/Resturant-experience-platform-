import test from 'node:test';
import assert from 'node:assert/strict';
import { GuestSessionsService, type GuestSessionsRepository, type ServiceUnit, type GuestServiceUnitSession } from './guest-sessions.ts';
import type { StaffContext } from '../shared-kernel/request-context.ts';
import { ApplicationError } from '../shared-kernel/errors.ts';

const at = new Date('2026-12-28T10:00:00.000Z');
const manager: StaffContext = Object.freeze({
  actorType: 'STAFF', accountId: 'account-1', tenantId: 'tenant-1', outletId: 'outlet-1',
  role: 'manager', permissions: Object.freeze(['table:manage', 'table:session:read', 'table:session:end']),
  sessionId: 'staff-session-1', shiftId: 'shift-1', verifiedAt: at.getTime(),
  deviceVerification: 'VERIFIED', networkVerification: 'VERIFIED', contextVersion: 1,
});
const waiter: StaffContext = Object.freeze({
  ...manager, role: 'waiter', permissions: Object.freeze(['table:session:read']),
});
const otherOutlet: StaffContext = Object.freeze({ ...manager, outletId: 'outlet-2' });

function table(overrides: Partial<ServiceUnit> = {}): ServiceUnit {
  return Object.freeze({
    serviceUnitId: 'table-1', tenantId: 'tenant-1', outletId: 'outlet-1',
    unitType: 'TABLE', displayName: 'Table 1', status: 'ACTIVE',
    createdAt: at, updatedAt: at, ...overrides,
  });
}
function session(overrides: Partial<GuestServiceUnitSession> = {}): GuestServiceUnitSession {
  return Object.freeze({
    serviceUnitSessionId: 'guest-session-1', serviceUnitId: 'table-1',
    tenantId: 'tenant-1', outletId: 'outlet-1', status: 'OPEN',
    openedAt: at, closedAt: null, ...overrides,
  });
}
function repository(overrides: Partial<GuestSessionsRepository> = {}): GuestSessionsRepository {
  return {
    async createServiceUnit(input) {
      return table({
        serviceUnitId: input.serviceUnitId, tenantId: input.tenantId, outletId: input.outletId,
        unitType: input.unitType, displayName: input.displayName, createdAt: input.createdAt, updatedAt: input.createdAt,
      });
    },
    async listServiceUnits() { return [table()]; },
    async findServiceUnit(tenantId, outletId, id) {
      return tenantId === 'tenant-1' && outletId === 'outlet-1' && id === 'table-1' ? table() : null;
    },
    async openSession(input) {
      return session({
        serviceUnitSessionId: input.serviceUnitSessionId, tenantId: input.tenantId,
        outletId: input.outletId, serviceUnitId: input.serviceUnitId, openedAt: input.openedAt,
      });
    },
    async findSession(tenantId, outletId, id) {
      return tenantId === 'tenant-1' && outletId === 'outlet-1' && id === 'guest-session-1' ? session() : null;
    },
    async findOpenSession(tenantId, outletId, id) {
      return tenantId === 'tenant-1' && outletId === 'outlet-1' && id === 'table-1' ? session() : null;
    },
    async closeSession(input) {
      return session({
        serviceUnitSessionId: input.serviceUnitSessionId, serviceUnitId: input.serviceUnitId,
        tenantId: input.tenantId, outletId: input.outletId, status: 'CLOSED', closedAt: input.closedAt,
      });
    },
    ...overrides,
  };
}
function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(promise, (error: unknown) => error instanceof ApplicationError && error.code === code);
}

test('creates a TABLE scoped to the verified tenant and outlet', async () => {
  const service = new GuestSessionsService(repository(), () => at);
  const created = await service.createTable(manager, { displayName: '  Patio 4  ' });
  assert.equal(created.unitType, 'TABLE');
  assert.equal(created.displayName, 'Patio 4');
  assert.equal(created.tenantId, manager.tenantId);
  assert.equal(created.outletId, manager.outletId);
  assert.ok(created.serviceUnitId.length > 0);
});

test('rejects table creation without table:manage permission', async () => {
  const service = new GuestSessionsService(repository(), () => at);
  await expectCode(service.createTable(waiter, { displayName: 'Table 2' }), 'FORBIDDEN');
});

test('rejects blank and oversized table names', async () => {
  const service = new GuestSessionsService(repository(), () => at);
  await expectCode(service.createTable(manager, { displayName: '  ' }), 'VALIDATION_FAILED');
  await expectCode(service.createTable(manager, { displayName: 'x'.repeat(121) }), 'VALIDATION_FAILED');
});

test('lists only the verified outlet scope', async () => {
  let received: string[] = [];
  const service = new GuestSessionsService(repository({
    async listServiceUnits(tenantId, outletId) { received = [tenantId, outletId]; return []; },
  }));
  await service.listTables(otherOutlet);
  assert.deepEqual(received, ['tenant-1', 'outlet-2']);
});

test('rejects table listing without session-read permission', async () => {
  const service = new GuestSessionsService(repository());
  const noRead = Object.freeze({ ...manager, permissions: Object.freeze(['table:manage']) }) as StaffContext;
  await expectCode(service.listTables(noRead), 'FORBIDDEN');
});

test('returns NOT_FOUND for a table outside the caller outlet', async () => {
  const service = new GuestSessionsService(repository());
  await expectCode(service.getTable(otherOutlet, 'table-1'), 'NOT_FOUND');
});

test('opens a session with server-generated identity and verified scope', async () => {
  let received: { tenantId: string; outletId: string; serviceUnitId: string; serviceUnitSessionId: string } | undefined;
  const service = new GuestSessionsService(repository({
    async openSession(input) { received = input; return session({ serviceUnitSessionId: input.serviceUnitSessionId }); },
  }), () => at);
  const opened = await service.openSession(manager, { serviceUnitId: 'table-1' });
  assert.equal(opened.status, 'OPEN');
  assert.equal(received?.tenantId, manager.tenantId);
  assert.equal(received?.outletId, manager.outletId);
  assert.equal(received?.serviceUnitId, 'table-1');
  assert.equal(typeof received?.serviceUnitSessionId, 'string');
});

test('rejects a second or otherwise unavailable session when repository reports conflict', async () => {
  const service = new GuestSessionsService(repository({ async openSession() { return null; } }), () => at);
  await expectCode(service.openSession(manager, { serviceUnitId: 'table-1' }), 'CONFLICT_STATE');
});

test('rejects session opening without table management permission', async () => {
  const service = new GuestSessionsService(repository(), () => at);
  await expectCode(service.openSession(waiter, { serviceUnitId: 'table-1' }), 'FORBIDDEN');
});

test('reads a session within the verified outlet scope', async () => {
  let received: string[] = [];
  const service = new GuestSessionsService(repository({
    async findSession(tenantId, outletId) { received = [tenantId, outletId]; return session(); },
  }));
  assert.equal((await service.getSession(manager, 'guest-session-1')).status, 'OPEN');
  assert.deepEqual(received, ['tenant-1', 'outlet-1']);
});

test('returns null when no open session exists', async () => {
  const service = new GuestSessionsService(repository({ async findOpenSession() { return null; } }));
  assert.equal(await service.getOpenSession(manager, 'table-1'), null);
});

test('rejects invalid session identifiers', async () => {
  const service = new GuestSessionsService(repository());
  await expectCode(service.getSession(manager, '  '), 'VALIDATION_FAILED');
  await expectCode(service.getOpenSession(manager, ''), 'VALIDATION_FAILED');
});

test('closes an open session and returns its closed state', async () => {
  const closedAt = new Date(at.getTime() + 60_000);
  const service = new GuestSessionsService(repository(), () => closedAt);
  const result = await service.closeSession(manager, 'table-1', 'guest-session-1');
  assert.equal(result.status, 'CLOSED');
  assert.equal(result.closedAt?.getTime(), closedAt.getTime());
});

test('rejects closing without table:session:end permission', async () => {
  const service = new GuestSessionsService(repository(), () => new Date(at.getTime() + 60_000));
  await expectCode(service.closeSession(waiter, 'table-1', 'guest-session-1'), 'FORBIDDEN');
});

test('does not close a session belonging to another table', async () => {
  const service = new GuestSessionsService(repository(), () => new Date(at.getTime() + 60_000));
  await expectCode(service.closeSession(manager, 'table-2', 'guest-session-1'), 'NOT_FOUND');
});

test('rejects closing an already closed session', async () => {
  const service = new GuestSessionsService(repository({
    async findSession() { return session({ status: 'CLOSED', closedAt: new Date(at.getTime() + 10_000) }); },
  }), () => new Date(at.getTime() + 60_000));
  await expectCode(service.closeSession(manager, 'table-1', 'guest-session-1'), 'CONFLICT_STATE');
});

test('rejects a close time earlier than session opening', async () => {
  const service = new GuestSessionsService(repository(), () => new Date(at.getTime() - 1));
  await expectCode(service.closeSession(manager, 'table-1', 'guest-session-1'), 'CONFLICT_STATE');
});

test('reports a concurrent close conflict rather than claiming success', async () => {
  const service = new GuestSessionsService(repository({ async closeSession() { return null; } }), () => new Date(at.getTime() + 60_000));
  await expectCode(service.closeSession(manager, 'table-1', 'guest-session-1'), 'CONFLICT_STATE');
});

test('does not treat a database session row as guest authentication', async () => {
  const service = new GuestSessionsService(repository(), () => at);
  const opened = await service.openSession(manager, { serviceUnitId: 'table-1' });
  assert.equal(opened.status, 'OPEN');
  assert.equal('guestContext' in opened, false);
  assert.equal('authenticated' in opened, false);
});
