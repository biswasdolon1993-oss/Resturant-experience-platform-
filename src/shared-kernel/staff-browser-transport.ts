import { ApplicationError } from './errors.ts';
import type { StaffAuthenticationDependencies } from './staff-authentication.ts';

export interface StaffBrowserRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: unknown;
}

/** The host application must validate Origin/Referer and its CSRF token. */
export interface StaffBrowserCsrfGuard {
  validate(request: StaffBrowserRequest): Promise<boolean>;
}

export interface StaffBrowserTransportDependencies {
  readonly authentication: Pick<ReturnType<typeof createAuthenticationFacade>, 'login' | 'verify' | 'logout'>;
  readonly csrf: StaffBrowserCsrfGuard;
  readonly now?: () => number;
}

export interface StaffBrowserResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

const COOKIE_NAME = '__Host-staff_session';
const COOKIE_PREFIX = `${COOKIE_NAME}=`;
const SAFE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
  'Content-Type': 'application/json; charset=utf-8',
  'Vary': 'Cookie',
});

function response(status: number, body: Record<string, unknown>, setCookie?: string): StaffBrowserResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({
      ...SAFE_HEADERS,
      ...(setCookie === undefined ? {} : { 'Set-Cookie': setCookie }),
    }),
    body: Object.freeze(body),
  });
}

function header(request: StaffBrowserRequest, name: string): string | null {
  const found = Object.entries(request.headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  if (!found || typeof found[1] !== 'string') return null;
  return found[1];
}

function readSessionCookie(request: StaffBrowserRequest): string | null {
  const cookie = header(request, 'cookie');
  if (cookie === null) return null;
  let value: string | null = null;
  for (const part of cookie.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== COOKIE_NAME) continue;
    if (value !== null) return null;
    const candidate = part.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(candidate)) return null;
    value = candidate;
  }
  return value;
}

function cookie(token: string, expiresAt: number, now: number): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - now) / 1000));
  return `${COOKIE_PREFIX}${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}; Expires=${new Date(expiresAt).toUTCString()}`;
}

function clearCookie(): string {
  return `${COOKIE_PREFIX}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createAuthenticationFacade(dependencies: StaffAuthenticationDependencies) {
  // This local type-only facade keeps the HTTP layer coupled to the service contract,
  // not to a concrete framework or a particular server implementation.
  return dependencies as never;
}

/**
 * Framework-independent browser boundary. The host server must mount these
 * handlers only on HTTPS and provide a real CSRF/origin validator.
 */
export function createStaffBrowserTransport(dependencies: StaffBrowserTransportDependencies) {
  const now = dependencies.now ?? Date.now;

  async function csrfAllowed(request: StaffBrowserRequest): Promise<boolean> {
    try {
      return await dependencies.csrf.validate(request) === true;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    async login(request: StaffBrowserRequest): Promise<StaffBrowserResponse> {
      if (request.method.toUpperCase() !== 'POST') {
        return response(405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' });
      }
      if (!await csrfAllowed(request)) {
        return response(403, { code: 'FORBIDDEN', message: 'Request could not be verified.' });
      }
      if (!isRecord(request.body) ||
          typeof request.body.identifier !== 'string' ||
          typeof request.body.password !== 'string') {
        return response(400, { code: 'VALIDATION_FAILED', message: 'A valid login request is required.' });
      }

      try {
        const result = await dependencies.authentication.login({
          identifier: request.body.identifier,
          password: request.body.password,
        });
        if (result === null) {
          return response(401, { code: 'UNAUTHENTICATED', message: 'Invalid login credentials.' });
        }
        const timestamp = now();
        if (!Number.isSafeInteger(timestamp) || timestamp < 0 ||
            !Number.isSafeInteger(result.absoluteExpiresAt) ||
            result.absoluteExpiresAt <= timestamp) {
          throw new ApplicationError('INTERNAL', 'Authentication is temporarily unavailable.');
        }
        return response(200, { authenticated: true }, cookie(result.token, result.absoluteExpiresAt, timestamp));
      } catch (error) {
        if (error instanceof ApplicationError && error.code === 'INTERNAL') {
          return response(503, { code: 'INTERNAL', message: 'Authentication is temporarily unavailable.' });
        }
        return response(503, { code: 'INTERNAL', message: 'Authentication is temporarily unavailable.' });
      }
    },

    async authenticate(request: StaffBrowserRequest): Promise<StaffBrowserResponse> {
      if (request.method.toUpperCase() !== 'GET') {
        return response(405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' });
      }
      const token = readSessionCookie(request);
      if (token === null) {
        return response(401, { code: 'UNAUTHENTICATED', message: 'Authentication is required.' });
      }
      try {
        const principal = await dependencies.authentication.verify(token);
        if (principal === null) {
          return response(401, { code: 'UNAUTHENTICATED', message: 'Authentication is required.' });
        }
        return response(200, { authenticated: true, accountId: principal.accountId, sessionId: principal.sessionId });
      } catch {
        return response(503, { code: 'INTERNAL', message: 'Authentication is temporarily unavailable.' });
      }
    },

    async logout(request: StaffBrowserRequest): Promise<StaffBrowserResponse> {
      if (request.method.toUpperCase() !== 'POST') {
        return response(405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' });
      }
      if (!await csrfAllowed(request)) {
        return response(403, { code: 'FORBIDDEN', message: 'Request could not be verified.' });
      }
      const token = readSessionCookie(request);
      if (token === null) {
        return response(200, { authenticated: false }, clearCookie());
      }
      try {
        await dependencies.authentication.logout(token);
        return response(200, { authenticated: false }, clearCookie());
      } catch {
        // Do not claim that server-side revocation succeeded. The browser cookie
        // is still cleared locally; the server must alert/log this failure safely.
        return response(503, { code: 'INTERNAL', message: 'The session could not be ended safely.' }, clearCookie());
      }
    },
  });
}
