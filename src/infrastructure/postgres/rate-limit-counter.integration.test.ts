import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPostgresDatabase } from './database.ts';
import { PostgresRateLimitCounter } from './rate-limit-counter.ts';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL rate-limit counter is atomic and shared across independent instances', {
  skip: !connectionString ? 'Set TEST_DATABASE_URL to an explicitly designated disposable test database.' : false,
}, async () => {
  const url = new URL(connectionString!);
  const databaseName = url.pathname.replace(/^\/+/, '');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!(host === 'localhost' || host === '::1' || /^127\./.test(host))) {
    throw new Error('Refusing rate-limit integration test against a non-loopback database.');
  }
  if (!/(^|[_-])test($|[_-])/i.test(databaseName)) {
    throw new Error('Refusing rate-limit integration test against a database not explicitly named as a test database.');
  }
  const databaseA = createPostgresDatabase({ connectionString, max: 4, application_name: 'vyora-rate-limit-test-a' });
  const databaseB = createPostgresDatabase({ connectionString, max: 4, application_name: 'vyora-rate-limit-test-b' });
  const counterA = new PostgresRateLimitCounter(databaseA);
  const counterB = new PostgresRateLimitCounter(databaseB);
  const bucketKey = randomUUID().replace(/-/g, '').padEnd(64, 'a').slice(0, 64);
  const policy = { key: 'integration-' + randomUUID(), limit: 4, windowMs: 60_000 };
  try {
    const decisions = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      (index % 2 ? counterA : counterB).consume(bucketKey, policy)));
    assert.equal(decisions.filter(decision => decision.allowed).length, 4);
    assert.equal(decisions.filter(decision => !decision.allowed).length, 8);
    const otherPolicy = await counterA.consume(bucketKey, { ...policy, key: policy.key + '-isolated' });
    assert.equal(otherPolicy.allowed, true);
  } finally {
    await databaseA.query('DELETE FROM api_rate_limit_buckets WHERE bucket_key=$1 AND policy_key=$2', [bucketKey, policy.key]);
    await databaseA.query('DELETE FROM api_rate_limit_buckets WHERE bucket_key=$1 AND policy_key=$2', [bucketKey, policy.key + '-isolated']);
    await Promise.all([databaseA.close(), databaseB.close()]);
  }
});
