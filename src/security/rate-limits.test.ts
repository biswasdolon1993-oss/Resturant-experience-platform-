import assert from 'node:assert/strict';
import test from 'node:test';
import { SharedRateLimiter } from './rate-limits.ts';

test('rate limiter hashes client identities before passing keys to storage', async () => {
  let received = '';
  const limiter = new SharedRateLimiter({
    async consume(bucketKey) { received = bucketKey; return { allowed: true, retryAfterSeconds: 60 }; },
  }, 'test-only-secret-material-at-least-32-bytes');
  await limiter.consume('203.0.113.9', { key: 'staff-login', limit: 10, windowMs: 60_000 });
  assert.match(received, /^[0-9a-f]{64}$/);
  assert.notEqual(received, '203.0.113.9');
});

test('rate-limit policy keys isolate counters for the same client', async () => {
  const received: string[] = [];
  const limiter = new SharedRateLimiter({
    async consume(bucketKey) { received.push(bucketKey); return { allowed: true, retryAfterSeconds: 60 }; },
  }, 'test-only-secret-material-at-least-32-bytes');
  await limiter.consume('client', { key: 'staff-login', limit: 10, windowMs: 60_000 });
  await limiter.consume('client', { key: 'ai-invocation', limit: 20, windowMs: 60_000 });
  assert.notEqual(received[0], received[1]);
});

test('rate limiter rejects invalid policy configuration', async () => {
  const limiter = new SharedRateLimiter({ async consume() { return { allowed: true, retryAfterSeconds: 1 }; } }, 'test-only-secret-material-at-least-32-bytes');
  await assert.rejects(
    limiter.consume('client', { key: 'login', limit: 0, windowMs: 1000 }),
    /valid identity and rate-limit policy/,
  );
});
