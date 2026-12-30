import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from './composition/dependencies.ts';
import { buildApiApp } from './app.ts';
import { ApplicationError } from '../../src/shared-kernel/errors.ts';

function dependencies(): { value: ApiDependencies; closed: () => boolean } {
  let isClosed = false;
  const value = {
    database: {} as ApiDependencies['database'],
    guestSessions: {} as ApiDependencies['guestSessions'],
    guestSessionInitialization: {} as ApiDependencies['guestSessionInitialization'],
    catalog: {} as ApiDependencies['catalog'],
    ordering: {} as ApiDependencies['ordering'],
    async close() { isClosed = true; },
  };
  return { value, closed: () => isClosed };
}

const environment = { nodeEnv: 'test' as const, logLevel: 'silent' as const, guestSessionSigningSecret: 'test-only-secret-material-at-least-32-bytes', staffWebOrigins: ['http://localhost:3000'] };

test('health endpoint reports liveness without exposing infrastructure details', async () => {
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: deps.value });
  try {
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: 'ok' });
  } finally {
    await app.close();
  }
  assert.equal(deps.closed(), true);
});

test('application errors are projected to safe HTTP responses', async () => {
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: deps.value });
  app.get('/test-forbidden', async () => {
    throw new ApplicationError('FORBIDDEN', 'Permission is required.', {
      details: { secret: 'must-not-leak' },
    });
  });
  try {
    const response = await app.inject({ method: 'GET', url: '/test-forbidden' });
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), {
      code: 'FORBIDDEN',
      message: 'Permission is required.',
    });
    assert.equal(response.body.includes('must-not-leak'), false);
  } finally {
    await app.close();
  }
});

test('unknown routes return the standard not-found response', async () => {
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: deps.value });
  try {
    const response = await app.inject({ method: 'GET', url: '/missing' });
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), { code: 'NOT_FOUND', message: 'Route not found.' });
  } finally {
    await app.close();
  }
});
