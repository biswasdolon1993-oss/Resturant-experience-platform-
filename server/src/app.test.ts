import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiDependencies } from './composition/dependencies.ts';
import { buildApiApp } from './app.ts';
import { ApplicationError } from '../../src/shared-kernel/errors.ts';
import { SharedRateLimiter } from '../../src/security/rate-limits.ts';

function dependencies(databaseQuery: () => Promise<unknown> = async () => ({})): { value: ApiDependencies; closed: () => boolean } {
  let isClosed = false;
  const value = {
    database: { query: databaseQuery } as unknown as ApiDependencies['database'],
    guestSessions: {} as ApiDependencies['guestSessions'],
    guestSessionInitialization: {} as ApiDependencies['guestSessionInitialization'],
    catalog: {} as ApiDependencies['catalog'],
    ordering: {} as ApiDependencies['ordering'],
    outboxRelay: {} as ApiDependencies['outboxRelay'],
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

test('readiness reports ready when the database responds', async () => {
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: deps.value });
  try {
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: 'ready' });
  } finally {
    await app.close();
  }
});

test('readiness fails closed when the database is unavailable', async () => {
  const deps = dependencies(async () => { throw new Error('database unavailable'); });
  const app = await buildApiApp({ environment, dependencies: deps.value });
  try {
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { status: 'not_ready' });
    assert.equal(response.body.includes('database unavailable'), false);
  } finally {
    await app.close();
  }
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

test('shared rate limiter blocks over-limit API requests and returns Retry-After', async () => {
  let count = 0;
  const rateLimiter = new SharedRateLimiter({
    async consume() {
      count += 1;
      return { allowed: count <= 1, retryAfterSeconds: 37 };
    },
  }, 'test-only-secret-material-at-least-32-bytes');
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: { ...deps.value, rateLimiter } });
  try {
    const first = await app.inject({ method: 'POST', url: '/api/v1/guest/assistance', payload: {} });
    const second = await app.inject({ method: 'POST', url: '/api/v1/guest/assistance', payload: {} });
    assert.equal(first.statusCode, 503);
    assert.equal(second.statusCode, 429);
    assert.equal(second.headers['retry-after'], '37');
    assert.deepEqual(second.json(), { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' });
  } finally {
    await app.close();
  }
});

test('API responses include baseline security headers', async () => {
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: deps.value });
  try {
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.equal(response.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(response.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(response.headers['cross-origin-resource-policy'], 'same-site');
    assert.match(String(response.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(response.headers['strict-transport-security'], undefined);
  } finally {
    await app.close();
  }
});

test('untrusted forwarded IP headers do not change the rate-limit identity', async () => {
  const observedIdentities: string[] = [];
  const rateLimiter = new SharedRateLimiter({
    async consume(identity) {
      observedIdentities.push(identity);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  }, 'test-only-secret-material-at-least-32-bytes');
  const deps = dependencies();
  const app = await buildApiApp({ environment, dependencies: { ...deps.value, rateLimiter } });
  try {
    await app.inject({
      method: 'POST',
      url: '/api/v1/guest/assistance',
      payload: {},
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/guest/assistance',
      headers: { 'x-forwarded-for': '203.0.113.77' },
      payload: {},
    });
    assert.equal(observedIdentities.length, 2);
    assert.equal(observedIdentities[0], observedIdentities[1]);
    assert.notEqual(observedIdentities[0], '203.0.113.77');
    assert.notEqual(observedIdentities[0], '127.0.0.1');
  } finally {
    await app.close();
  }
});
