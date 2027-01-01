import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';

const origin = 'http://localhost:3000';
const csrfToken = 'C'.repeat(43);
const context = {
  actorType: 'STAFF' as const, accountId: '10000000-0000-4000-8000-000000000001',
  tenantId: '20000000-0000-4000-8000-000000000001',
  outletId: '30000000-0000-4000-8000-000000000001',
  role: 'manager' as const,
  permissions: ['floor:read:all', 'floor:layout:write', 'floor:assignment:write', 'dashboard:read'],
  sessionId: 'staff-session', shiftId: null, verifiedAt: Date.now(),
  deviceVerification: 'NOT_REQUIRED' as const, networkVerification: 'NOT_REQUIRED' as const,
  contextVersion: 7,
};
const environment = {
  nodeEnv: 'test' as const, logLevel: 'silent' as const,
  guestSessionSigningSecret: 'floor-manager-test-secret-material-at-least-32-bytes',
  staffWebOrigins: [origin],
};
function deps(overrides: Record<string, unknown> = {}): ApiDependencies {
  const resolver = {
    beginRequestScope: () => ({}),
    resolve: async () => context,
    closeRequestScope: () => undefined,
  };
  return {
    database: {} as ApiDependencies['database'],
    guestSessions: {} as ApiDependencies['guestSessions'],
    guestSessionInitialization: {} as ApiDependencies['guestSessionInitialization'],
    catalog: {} as ApiDependencies['catalog'],
    ordering: {} as ApiDependencies['ordering'],
    staffContextResolver: resolver as unknown as ApiDependencies['staffContextResolver'],
    floor: {
      async getLayout() {
        return { layoutVersion: 3, assignmentVersion: 2, sections: [], areas: [], tables: [], assignments: [] };
      },
      async saveLayout(_context: unknown, input: unknown) {
        return { layoutVersion: 4, assignmentVersion: 2, sections: [], areas: [], tables: [], assignments: [], input };
      },
      async replaceSectionWaiters() { return 3; },
    } as unknown as ApiDependencies['floor'],
    floorMap: {
      async read() {
        return {
          layoutVersion: 3, assignmentVersion: 2, capturedAt: new Date('2026-12-31T00:00:00Z'),
          sections: [], areas: [], assignments: [],
          tables: [{
            position: { serviceUnitId: '40000000-0000-4000-8000-000000000001', areaId: '50000000-0000-4000-8000-000000000001', x: 0, y: 0, width: 1000, height: 1000, rotationDegrees: 0, sortOrder: 0 },
            displayStatus: 'SESSION_NO_ORDER', activeGuestSession: true,
            orderLines: [], lineCounts: { SUBMITTED: 0, IN_PREPARATION: 0, READY: 0, SERVED: 0, CANCELLED: 0 }, assistance: [],
          }],
        };
      },
    } as unknown as ApiDependencies['floorMap'],
    managerDashboard: {
      async read() {
        return {
          capturedAt: new Date('2026-12-31T00:00:00Z'),
          floor: { activeGuestSessions: 1, configuredTables: 8 },
          orders: { submittedOrders: 2, submittedLines: 3, preparingLines: 1, readyLines: 1, servedLines: 1 },
          assistance: { open: 1, acknowledged: 0 }, waiterTasks: { open: 1, confirmed: 0 },
        };
      },
    } as unknown as ApiDependencies['managerDashboard'],
    async close() {},
    ...overrides,
  } as ApiDependencies;
}
function authHeaders() {
  return {
    origin, 'x-outlet-id': context.outletId, cookie: '__Host-staff_session=' + 'S'.repeat(43),
  };
}
function csrfHeaders() {
  return {
    ...authHeaders(), cookie: '__Host-staff_session=' + 'S'.repeat(43) + '; __Host-staff_csrf=' + csrfToken,
    'x-csrf-token': csrfToken,
  };
}

test('floor map is staff scoped and labels QR session separately from physical occupancy', async () => {
  const app = await buildApiApp({ environment, dependencies: deps() });
  try {
    const response = await app.inject({ method: 'GET', url: '/api/v1/floor/map', headers: authHeaders() });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().tables[0].activeGuestSession, true);
    assert.equal(response.json().tables[0].displayStatus, 'SESSION_NO_ORDER');
    assert.equal('physicallyOccupied' in response.json().tables[0], false);
  } finally { await app.close(); }
});

test('manager dashboard returns scoped operational counts', async () => {
  const app = await buildApiApp({ environment, dependencies: deps() });
  try {
    const response = await app.inject({ method: 'GET', url: '/api/v1/manager/dashboard', headers: authHeaders() });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().floor.configuredTables, 8);
    assert.equal(response.json().orders.submittedOrders, 2);
    assert.equal(response.json().assistance.open, 1);
  } finally { await app.close(); }
});

test('manager floor layout writes require CSRF and use optimistic versioning', async () => {
  let called = false;
  const app = await buildApiApp({ environment, dependencies: deps({
    floor: {
      async getLayout() { throw new Error('not used'); },
      async saveLayout(_context: unknown, input: { expectedLayoutVersion: number }) {
        called = true;
        assert.equal(input.expectedLayoutVersion, 3);
        return { layoutVersion: 4, assignmentVersion: 2, sections: [], areas: [], tables: [], assignments: [] };
      },
      async replaceSectionWaiters() { return 2; },
    },
  }) });
  const payload = { expectedLayoutVersion: 3, sections: [], areas: [], tables: [] };
  try {
    const denied = await app.inject({ method: 'PUT', url: '/api/v1/manager/floor/layout', headers: authHeaders(), payload });
    assert.equal(denied.statusCode, 403);
    assert.equal(called, false);
    const accepted = await app.inject({ method: 'PUT', url: '/api/v1/manager/floor/layout', headers: csrfHeaders(), payload });
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json().layoutVersion, 4);
    assert.equal(called, true);
  } finally { await app.close(); }
});

test('waiter cannot read the manager dashboard even with a permissive read adapter', async () => {
  let dashboardRead = false;
  const waiterContext = {
    ...context,
    role: 'waiter' as const,
    permissions: ['floor:read:assigned'],
  };
  const resolver = {
    beginRequestScope: () => ({}),
    resolve: async () => waiterContext,
    closeRequestScope: () => undefined,
  };
  const app = await buildApiApp({
    environment,
    dependencies: deps({
      staffContextResolver: resolver as unknown as ApiDependencies['staffContextResolver'],
      managerDashboard: {
        async read() {
          dashboardRead = true;
          return {
            capturedAt: new Date(),
            floor: { activeGuestSessions: 0, configuredTables: 0 },
            orders: { submittedOrders: 0, submittedLines: 0, preparingLines: 0, readyLines: 0, servedLines: 0 },
            assistance: { open: 0, acknowledged: 0 },
            waiterTasks: { open: 0, confirmed: 0 },
          };
        },
      },
    }),
  });
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/manager/dashboard',
      headers: authHeaders(),
    });
    assert.equal(response.statusCode, 403);
    assert.equal(dashboardRead, false);
  } finally {
    await app.close();
  }
});
