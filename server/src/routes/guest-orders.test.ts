import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';
import { createGuestSessionToken } from '../../../src/guest-sessions/guest-session-tokens.ts';
import type { GuestSessionsRepository } from '../../../src/guest-sessions/guest-sessions.ts';
import type { GuestContext } from '../../../src/shared-kernel/request-context.ts';
import type { CustomerOrder } from '../../../src/ordering/ordering.ts';

const secret = 'guest-route-test-secret-material-with-32-bytes';
const binding = {
  tenantId: 'tenant-1',
  outletId: 'outlet-1',
  serviceUnitId: 'table-1',
  serviceUnitSessionId: 'session-1',
};
function auth(): string {
  return 'Bearer ' + createGuestSessionToken(binding, secret, Date.now());
}
function fakeOrder(): CustomerOrder {
  const now = new Date();
  return {
    orderId: '11111111-1111-4111-8111-111111111111',
    ...binding,
    serviceUnitType: 'TABLE',
    status: 'DRAFT',
    version: 1,
    subtotalMinorUnits: 0,
    customerInstructions: '',
    lines: [],
    createdAt: now,
    updatedAt: now,
    submittedAt: null,
  };
}
function dependencies(overrides: {
  readonly createDraft?: (context: GuestContext, input: { customerInstructions?: string }) => Promise<CustomerOrder>;
} = {}): ApiDependencies {
  const sessions = {
    async findSession() {
      return {
        ...binding, status: 'OPEN' as const,
        openedAt: new Date(), closedAt: null,
      };
    },
    async findServiceUnit() {
      return {
        serviceUnitId: binding.serviceUnitId,
        tenantId: binding.tenantId,
        outletId: binding.outletId,
        unitType: 'TABLE' as const,
        displayName: 'Table 1',
        status: 'ACTIVE' as const,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    },
  } as unknown as GuestSessionsRepository;
  return {
    database: {} as ApiDependencies['database'],
    guestSessions: sessions,
    guestSessionInitialization: {
      async initialize() {
        return {
          token: auth().slice(7),
          expiresAt: new Date(Date.now() + 300_000),
          serviceUnitId: binding.serviceUnitId,
          serviceUnitSessionId: binding.serviceUnitSessionId,
        };
      },
    } as unknown as ApiDependencies['guestSessionInitialization'],
    catalog: {
      async listMenu() {
        return { categories: [], items: [] };
      },
    } as unknown as ApiDependencies['catalog'],
    outboxRelay: { start() {}, async stop() {} } as unknown as ApiDependencies['outboxRelay'],
    ordering: {
      async createDraft(context: GuestContext, input: { customerInstructions?: string }) {
        return overrides.createDraft
          ? overrides.createDraft(context, input)
          : fakeOrder();
      },
    } as unknown as ApiDependencies['ordering'],
    async close() {},
  };
}
const environment = {
  nodeEnv: 'test' as const,
  logLevel: 'silent' as const,
  guestSessionSigningSecret: secret,
  staffWebOrigins: ['http://localhost:3000'],
};

test('guest menu route rejects requests without a session token', async () => {
  const app = await buildApiApp({ environment, dependencies: dependencies() });
  try {
    const response = await app.inject({ method: 'GET', url: '/api/v1/guest/menu' });
    assert.equal(response.statusCode, 403);
  } finally {
    await app.close();
  }
});

test('guest menu route requires a verified open session', async () => {
  const app = await buildApiApp({ environment, dependencies: dependencies() });
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/guest/menu',
      headers: { authorization: auth() },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { categories: [], items: [] });
  } finally {
    await app.close();
  }
});

test('order creation derives tenant and outlet scope from the verified token', async () => {
  let receivedContext: GuestContext | undefined;
  const deps = dependencies({
    async createDraft(context) {
      receivedContext = context;
      return fakeOrder();
    },
  });
  const app = await buildApiApp({ environment, dependencies: deps });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { authorization: auth() },
      payload: { customerInstructions: 'No cutlery' },
    });
    assert.equal(response.statusCode, 201);
    assert.equal(receivedContext?.tenantId, binding.tenantId);
    assert.equal(receivedContext?.outletId, binding.outletId);
    assert.equal(receivedContext?.serviceUnitSessionId, binding.serviceUnitSessionId);
  } finally {
    await app.close();
  }
});

test('order creation rejects client-supplied tenant or outlet scope', async () => {
  let called = false;
  const deps = dependencies({
    async createDraft() {
      called = true;
      return fakeOrder();
    },
  });
  const app = await buildApiApp({ environment, dependencies: deps });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { authorization: auth() },
      payload: { tenantId: 'attacker-tenant', outletId: 'attacker-outlet' },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(called, false);
  } finally {
    await app.close();
  }
});
