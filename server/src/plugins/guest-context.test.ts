import assert from 'node:assert/strict';
import test from 'node:test';
import type { FastifyRequest } from 'fastify';
import { createGuestSessionToken } from '../../../src/guest-sessions/guest-session-tokens.ts';
import type { GuestSessionsRepository, GuestServiceUnitSession, ServiceUnit } from '../../../src/guest-sessions/guest-sessions.ts';
import { resolveGuestContext } from './guest-context.ts';

const secret = 'guest-context-test-secret-with-at-least-32-bytes';
const claims = {
  tenantId: 'tenant-1',
  outletId: 'outlet-1',
  serviceUnitId: 'table-1',
  serviceUnitSessionId: 'session-1',
};
const session: GuestServiceUnitSession = {
  ...claims,
  status: 'OPEN',
  openedAt: new Date('2026-12-30T00:00:00.000Z'),
  closedAt: null,
};
const unit: ServiceUnit = {
  serviceUnitId: claims.serviceUnitId,
  tenantId: claims.tenantId,
  outletId: claims.outletId,
  unitType: 'TABLE',
  displayName: 'Table 1',
  status: 'ACTIVE',
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
};

function request(token?: string): FastifyRequest {
  return {
    headers: token ? { authorization: 'Bearer ' + token } : {},
  } as unknown as FastifyRequest;
}
function repository(
  foundSession: GuestServiceUnitSession | null = session,
  foundUnit: ServiceUnit | null = unit,
): Pick<GuestSessionsRepository, 'findSession' | 'findServiceUnit'> {
  return {
    async findSession(tenantId, outletId, sessionId) {
      assert.equal(tenantId, claims.tenantId);
      assert.equal(outletId, claims.outletId);
      assert.equal(sessionId, claims.serviceUnitSessionId);
      return foundSession;
    },
    async findServiceUnit(tenantId, outletId, serviceUnitId) {
      assert.equal(tenantId, claims.tenantId);
      assert.equal(outletId, claims.outletId);
      assert.equal(serviceUnitId, claims.serviceUnitId);
      return foundUnit;
    },
  };
}
function token(): string {
  return createGuestSessionToken(claims, secret, Date.parse('2026-12-30T00:00:00.000Z'));
}

test('guest context requires a bearer token', async () => {
  await assert.rejects(
    resolveGuestContext(request(), repository(), secret),
    /A valid guest session is required/,
  );
});

test('guest context verifies token and re-reads an active open table session', async () => {
  const context = await resolveGuestContext(request(token()), repository(), secret);
  assert.equal(context.actorType, 'GUEST');
  assert.equal(context.tenantId, claims.tenantId);
  assert.equal(context.outletId, claims.outletId);
  assert.equal(context.serviceUnitId, claims.serviceUnitId);
  assert.equal(context.serviceUnitSessionId, claims.serviceUnitSessionId);
  assert.ok(context.permissions.includes('menu:read'));
  assert.ok(context.permissions.includes('order:modify:own'));
});

test('guest context rejects a closed session', async () => {
  await assert.rejects(
    resolveGuestContext(request(token()), repository({ ...session, status: 'CLOSED', closedAt: new Date() }), secret),
    /guest session is no longer active/,
  );
});

test('guest context rejects an inactive table', async () => {
  await assert.rejects(
    resolveGuestContext(request(token()), repository(session, { ...unit, status: 'INACTIVE' }), secret),
    /guest session is no longer active/,
  );
});

test('guest context rejects a session bound to a different table', async () => {
  await assert.rejects(
    resolveGuestContext(request(token()), repository({ ...session, serviceUnitId: 'table-other' }), secret),
    /guest session is no longer active/,
  );
});
