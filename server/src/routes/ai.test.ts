import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from '../composition/dependencies.ts';
import { buildApiApp } from '../app.ts';

const origin = 'http://localhost:3000';
const environment = {
  nodeEnv: 'test' as const, logLevel: 'silent' as const,
  guestSessionSigningSecret: 'ai-route-test-secret-material-at-least-32-bytes',
  staffWebOrigins: [origin],
};
function dependencies(overrides: Record<string, unknown> = {}): ApiDependencies {
  return {
    database: {} as ApiDependencies['database'],
    guestSessions: {} as ApiDependencies['guestSessions'],
    guestSessionInitialization: {} as ApiDependencies['guestSessionInitialization'],
    catalog: {} as ApiDependencies['catalog'],
    ordering: {} as ApiDependencies['ordering'],
    async close() {},
    ...overrides,
  } as ApiDependencies;
}

test('AI order suggestion requires an authenticated guest session', async () => {
  const app = await buildApiApp({ environment, dependencies: dependencies({
    centralAiManager: {} as ApiDependencies['centralAiManager'],
  }) });
  try {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/ai/order/suggest',
      payload: { itemId: '40000000-0000-4000-8000-000000000001', customerInstruction: 'less spicy' },
    });
    assert.equal(response.statusCode, 403);
  } finally { await app.close(); }
});

test('waiter AI proposal route requires CSRF before resolving staff context', async () => {
  let contextResolved = false;
  const app = await buildApiApp({
    environment,
    dependencies: dependencies({
      staffContextResolver: {
        beginRequestScope: () => ({}),
        async resolve() { contextResolved = true; throw new Error('must not resolve'); },
        closeRequestScope() {},
      },
      centralAiManager: {} as ApiDependencies['centralAiManager'],
      floor: {} as ApiDependencies['floor'],
      floorMap: {} as ApiDependencies['floorMap'],
      waiterTasks: {} as ApiDependencies['waiterTasks'],
    }),
  });
  try {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/ai/waiter/suggest',
      headers: { origin, cookie: '__Host-staff_session=' + 'S'.repeat(43) },
      payload: {},
    });
    assert.equal(response.statusCode, 403);
    assert.equal(contextResolved, false);
  } finally { await app.close(); }
});

test('table assistance AI proposal route requires CSRF before resolving staff context', async () => {
  let contextResolved = false;
  const app = await buildApiApp({
    environment,
    dependencies: dependencies({
      staffContextResolver: {
        beginRequestScope: () => ({}),
        async resolve() { contextResolved = true; throw new Error('must not resolve'); },
        closeRequestScope() {},
      },
      centralAiManager: {} as ApiDependencies['centralAiManager'],
      assistance: {} as ApiDependencies['assistance'],
    }),
  });
  try {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/ai/assistance/40000000-0000-4000-8000-000000000001/suggest',
      headers: { origin, cookie: '__Host-staff_session=' + 'S'.repeat(43) },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(contextResolved, false);
  } finally { await app.close(); }
});

test('AI routes fail closed when the AI service is not composed', async () => {
  const app = await buildApiApp({ environment, dependencies: dependencies() });
  try {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/ai/order/suggest',
      headers: { authorization: 'Bearer invalid' },
      payload: { itemId: '40000000-0000-4000-8000-000000000001', customerInstruction: 'mild' },
    });
    assert.equal(response.statusCode, 503);
  } finally { await app.close(); }
});
