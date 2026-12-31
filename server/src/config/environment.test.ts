import assert from 'node:assert/strict';
import test from 'node:test';
import { loadApiEnvironment } from './environment.ts';

const base = {
  DATABASE_URL: 'postgresql://user:password@localhost/restaurant_test',
  GUEST_SESSION_SIGNING_SECRET: 'test-secret-material-with-at-least-32-bytes',
};

test('development defaults device and network verification to explicitly disabled', () => {
  const environment = loadApiEnvironment({ ...base, NODE_ENV: 'development' });
  assert.equal(environment.deviceVerificationMode, 'disabled');
  assert.equal(environment.networkVerificationMode, 'disabled');
});

test('production defaults device and network verification to required', () => {
  const environment = loadApiEnvironment({
    ...base,
    NODE_ENV: 'production',
    STAFF_WEB_ORIGINS: 'https://app.example.test',
    RATE_LIMIT_IDENTITY_SECRET: 'separate-rate-limit-secret-material-at-least-32-bytes',
  });
  assert.equal(environment.deviceVerificationMode, 'required');
  assert.equal(environment.networkVerificationMode, 'required');
});

test('production can only disable verification through explicit configuration', () => {
  const environment = loadApiEnvironment({
    ...base,
    NODE_ENV: 'production',
    STAFF_WEB_ORIGINS: 'https://app.example.test',
    DEVICE_VERIFICATION_MODE: 'disabled',
    NETWORK_VERIFICATION_MODE: 'disabled',
    RATE_LIMIT_IDENTITY_SECRET: 'separate-rate-limit-secret-material-at-least-32-bytes',
  });
  assert.equal(environment.deviceVerificationMode, 'disabled');
  assert.equal(environment.networkVerificationMode, 'disabled');
});

test('invalid device or network verification modes fail configuration validation', () => {
  assert.throws(() => loadApiEnvironment({
    ...base,
    DEVICE_VERIFICATION_MODE: 'optional',
  }));
  assert.throws(() => loadApiEnvironment({
    ...base,
    NETWORK_VERIFICATION_MODE: 'optional',
  }));
});

test('production rejects a missing dedicated rate-limit identity secret', () => {
  assert.throws(() => loadApiEnvironment({
    ...base,
    NODE_ENV: 'production',
    STAFF_WEB_ORIGINS: 'https://app.example.test',
  }));
});
