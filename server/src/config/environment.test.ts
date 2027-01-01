import assert from 'node:assert/strict';
import test from 'node:test';
import { loadApiEnvironment } from './environment.ts';

const base = {
  DATABASE_URL: 'postgresql://user:password@localhost/restaurant_test',
  GUEST_SESSION_SIGNING_SECRET: 'test-secret-material-with-at-least-32-bytes',
  STAFF_ID_HMAC_SECRET: 'test-staff-id-hmac-secret-material-at-least-32-bytes',
};

const productionManagerRegistration = {
  MANAGER_REGISTRATION_OTP_PEPPER: 'dedicated-manager-otp-pepper-test-material-32-bytes',
  MANAGER_OTP_EMAIL_ENDPOINT: 'https://mail.example.test/send',
  MANAGER_OTP_EMAIL_API_KEY: 'test-mail-provider-key',
  MANAGER_OTP_EMAIL_FROM: 'no-reply@example.test',
  WEBAUTHN_RP_ID: 'app.example.test',
  WEBAUTHN_EXPECTED_ORIGIN: 'https://app.example.test',
};

test('development defaults device and network verification to explicitly disabled', () => {
  const environment = loadApiEnvironment({ ...base, NODE_ENV: 'development' });
  assert.equal(environment.deviceVerificationMode, 'disabled');
  assert.equal(environment.networkVerificationMode, 'disabled');
});

test('production defaults device and network verification to required', () => {
  const environment = loadApiEnvironment({
    ...base,
    ...productionManagerRegistration,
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
    ...productionManagerRegistration,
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
    ...productionManagerRegistration,
    NODE_ENV: 'production',
    STAFF_WEB_ORIGINS: 'https://app.example.test',
  }));
});

test('OAuth provider configuration is optional until credentials are supplied', () => {
  const environment = loadApiEnvironment({ ...base });
  assert.equal(environment.oauthStateSecret, undefined);
  assert.equal(environment.googleOAuth, undefined);
  assert.equal(environment.appleOAuth, undefined);
});

test('Google OAuth requires its complete fixed callback configuration and dedicated state secret', () => {
  assert.throws(() => loadApiEnvironment({
    ...base,
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id',
  }));
  const environment = loadApiEnvironment({
    ...base,
    OAUTH_STATE_SECRET: 'oauth-state-secret-material-at-least-32-bytes',
    GOOGLE_OAUTH_CLIENT_ID: 'google-client-id',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-client-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:4000/api/v1/staff/oauth/google/callback',
  });
  assert.equal(environment.googleOAuth?.clientId, 'google-client-id');
});

test('Apple OAuth requires HTTPS callback and complete server credentials', () => {
  assert.throws(() => loadApiEnvironment({
    ...base,
    OAUTH_STATE_SECRET: 'oauth-state-secret-material-at-least-32-bytes',
    APPLE_SERVICES_ID: 'apple-services-id',
    APPLE_TEAM_ID: 'team-id',
    APPLE_KEY_ID: 'key-id',
    APPLE_PRIVATE_KEY: 'private-key',
    APPLE_REDIRECT_URI: 'http://localhost:4000/api/v1/staff/oauth/apple/callback',
  }));
  const environment = loadApiEnvironment({
    ...base,
    OAUTH_STATE_SECRET: 'oauth-state-secret-material-at-least-32-bytes',
    APPLE_SERVICES_ID: 'apple-services-id',
    APPLE_TEAM_ID: 'team-id',
    APPLE_KEY_ID: 'key-id',
    APPLE_PRIVATE_KEY: 'private-key',
    APPLE_REDIRECT_URI: 'https://api.example.test/api/v1/staff/oauth/apple/callback',
  });
  assert.equal(environment.appleOAuth?.clientId, 'apple-services-id');
});


test('Staff ID registry requires a dedicated HMAC key of at least 32 bytes', () => {
  assert.throws(() => loadApiEnvironment({
    DATABASE_URL: base.DATABASE_URL,
    GUEST_SESSION_SIGNING_SECRET: base.GUEST_SESSION_SIGNING_SECRET,
  }));
  assert.throws(() => loadApiEnvironment({
    ...base,
    STAFF_ID_HMAC_SECRET: 'too-short',
  }));
  const environment = loadApiEnvironment(base);
  assert.equal(environment.staffIdHmacSecret, base.STAFF_ID_HMAC_SECRET);
});
