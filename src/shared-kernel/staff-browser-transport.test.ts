import assert from 'node:assert/strict';
import test from 'node:test';
import { createStaffBrowserTransport, type StaffBrowserRequest } from './staff-browser-transport.ts';

const TOKEN = 'A'.repeat(43);
const loginResult = Object.freeze({
  sessionId: 'session-1',
  token: TOKEN,
  idleExpiresAt: 1_800_000_060_000,
  absoluteExpiresAt: 1_800_003_600_000,
});

function request(method: string, headers: StaffBrowserRequest['headers'] = {}, body?: unknown): StaffBrowserRequest {
  return { method, headers, body };
}

function setup(overrides: {
  csrf?: (request: StaffBrowserRequest) => Promise<boolean>;
  login?: () => Promise<typeof loginResult | null>;
  verify?: (token: string) => Promise<{ accountId: string; sessionId: string } | null>;
  logout?: (token: unknown) => Promise<boolean>;
} = {}) {
  const calls: Array<{ name: string; value?: unknown }> = [];
  const transport = createStaffBrowserTransport({
    authentication: {
      login: overrides.login ?? (async () => { calls.push({ name: 'login' }); return loginResult; }),
      verify: overrides.verify ?? (async (token) => {
        calls.push({ name: 'verify', value: token });
        return { accountId: 'staff-1', sessionId: 'session-1' };
      }),
      logout: overrides.logout ?? (async (token) => {
        calls.push({ name: 'logout', value: token });
        return true;
      }),
    },
    csrf: { validate: overrides.csrf ?? (async () => true) },
    now: () => 1_800_000_000_000,
  });
  return { transport, calls };
}

test('login requires POST and validates CSRF before authentication', async () => {
  const { transport, calls } = setup();
  assert.equal((await transport.login(request('GET'))).status, 405);
  assert.equal((await transport.login(request('POST', {}, { identifier: 'a', password: 'b' }))).status, 200);
  assert.deepEqual(calls.map((entry) => entry.name), ['login']);
});

test('login rejects failed CSRF and malformed bodies without calling authentication', async () => {
  const denied = setup({ csrf: async () => false });
  assert.equal((await denied.transport.login(request('POST', {}, { identifier: 'a', password: 'b' }))).status, 403);
  assert.equal(denied.calls.length, 0);

  const malformed = setup();
  assert.equal((await malformed.transport.login(request('POST', {}, { identifier: 'a' }))).status, 400);
  assert.equal(malformed.calls.length, 0);
});

test('login sets a Secure HttpOnly SameSite cookie with host-only path and absolute expiry', async () => {
  const { transport } = setup();
  const result = await transport.login(request('POST', {}, { identifier: 'staff@example.com', password: 'secret' }));
  assert.equal(result.status, 200);
  const cookie = result.headers['Set-Cookie'];
  assert.ok(cookie);
  assert.match(cookie, /^__Host-staff_session=/);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.match(cookie, /; Max-Age=3600/);
  assert.match(cookie, /; Expires=/);
  assert.equal(JSON.stringify(result.body).includes(TOKEN), false);
});

test('invalid credentials do not set a cookie', async () => {
  const { transport } = setup({ login: async () => null });
  const result = await transport.login(request('POST', {}, { identifier: 'staff@example.com', password: 'wrong' }));
  assert.equal(result.status, 401);
  assert.equal(result.headers['Set-Cookie'], undefined);
});

test('authentication reads the opaque cookie and returns only the verified principal', async () => {
  const { transport, calls } = setup();
  const result = await transport.authenticate(request('GET', { Cookie: `theme=dark; __Host-staff_session=${TOKEN}` }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { authenticated: true, accountId: 'staff-1', sessionId: 'session-1' });
  assert.deepEqual(calls, [{ name: 'verify', value: TOKEN }]);
});

test('authentication rejects absent, malformed and duplicate session cookies', async () => {
  const { transport, calls } = setup();
  assert.equal((await transport.authenticate(request('GET'))).status, 401);
  assert.equal((await transport.authenticate(request('GET', { cookie: '__Host-staff_session=bad' }))).status, 401);
  assert.equal((await transport.authenticate(request('GET', { cookie: `__Host-staff_session=${TOKEN}; __Host-staff_session=${TOKEN}` }))).status, 401);
  assert.equal(calls.length, 0);
});

test('authentication rejects non-GET methods and hides session service errors', async () => {
  const wrongMethod = setup();
  assert.equal((await wrongMethod.transport.authenticate(request('POST'))).status, 405);

  const failing = setup({ verify: async () => { throw new Error('database secret'); } });
  const result = await failing.transport.authenticate(request('GET', { cookie: `__Host-staff_session=${TOKEN}` }));
  assert.equal(result.status, 503);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('logout validates CSRF before revoking and clears the cookie', async () => {
  const { transport, calls } = setup();
  const result = await transport.logout(request('POST', { cookie: `__Host-staff_session=${TOKEN}` }));
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [{ name: 'logout', value: TOKEN }]);
  assert.match(result.headers['Set-Cookie'] ?? '', /Max-Age=0/);
});

test('logout does not revoke when CSRF validation fails', async () => {
  const { transport, calls } = setup({ csrf: async () => false });
  const result = await transport.logout(request('POST', { cookie: `__Host-staff_session=${TOKEN}` }));
  assert.equal(result.status, 403);
  assert.equal(calls.length, 0);
  assert.equal(result.headers['Set-Cookie'], undefined);
});

test('logout clears an absent or invalid browser cookie without a store lookup', async () => {
  const { transport, calls } = setup();
  const absent = await transport.logout(request('POST'));
  const malformed = await transport.logout(request('POST', { cookie: '__Host-staff_session=bad' }));
  assert.equal(absent.status, 200);
  assert.equal(malformed.status, 200);
  assert.equal(calls.length, 0);
  assert.match(absent.headers['Set-Cookie'] ?? '', /Max-Age=0/);
});

test('logout clears the browser cookie but reports failure if server revocation fails', async () => {
  const { transport } = setup({ logout: async () => { throw new Error('database secret'); } });
  const result = await transport.logout(request('POST', { cookie: `__Host-staff_session=${TOKEN}` }));
  assert.equal(result.status, 503);
  assert.match(result.headers['Set-Cookie'] ?? '', /Max-Age=0/);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('all responses are non-cacheable and never expose the raw session token', async () => {
  const { transport } = setup();
  const result = await transport.login(request('POST', {}, { identifier: 'staff@example.com', password: 'secret' }));
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(result.headers['Pragma'], 'no-cache');
  assert.equal(JSON.stringify(result.body).includes(TOKEN), false);
});
