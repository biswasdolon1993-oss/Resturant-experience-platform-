import { z } from 'zod';
import { isIP } from 'node:net';

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required.'),
  GUEST_SESSION_SIGNING_SECRET: z.string().refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'GUEST_SESSION_SIGNING_SECRET must contain at least 32 bytes.'),
  STAFF_WEB_ORIGINS: z.string().default('http://localhost:3000'),
  DEVICE_VERIFICATION_MODE: z.enum(['disabled', 'required']).optional(),
  NETWORK_VERIFICATION_MODE: z.enum(['disabled', 'required']).optional(),
  RATE_LIMIT_IDENTITY_SECRET: z.string().refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'RATE_LIMIT_IDENTITY_SECRET must contain at least 32 bytes.').optional(),
  STAFF_ID_HMAC_SECRET: z.string().refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'STAFF_ID_HMAC_SECRET must contain at least 32 bytes.'),
  MANAGER_REGISTRATION_OTP_PEPPER: z.string().refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'MANAGER_REGISTRATION_OTP_PEPPER must contain at least 32 bytes.').optional(),
  WEBAUTHN_RP_ID: z.string().trim().min(1).max(253).default('localhost'),
  WEBAUTHN_EXPECTED_ORIGIN: z.string().url().default('http://localhost:3000'),
  MANAGER_OTP_EMAIL_ENDPOINT: z.string().url().optional(),
  MANAGER_OTP_EMAIL_API_KEY: z.string().min(1).optional(),
  MANAGER_OTP_EMAIL_FROM: z.string().min(3).max(254).optional(),
  OAUTH_STATE_SECRET: z.string().refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'OAUTH_STATE_SECRET must contain at least 32 bytes.').optional(),
  GOOGLE_OAUTH_CLIENT_ID: z.string().trim().min(1).optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().url().optional(),
  APPLE_SERVICES_ID: z.string().trim().min(1).optional(),
  APPLE_TEAM_ID: z.string().trim().min(1).optional(),
  APPLE_KEY_ID: z.string().trim().min(1).optional(),
  APPLE_PRIVATE_KEY: z.string().min(1).optional(),
  APPLE_REDIRECT_URI: z.string().url().optional(),
}).superRefine((value, context) => {
  const origins = value.STAFF_WEB_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) {
    context.addIssue({ code: 'custom', path: ['STAFF_WEB_ORIGINS'], message: 'At least one trusted staff web origin is required.' });
    return;
  }
  const googleValues = [value.GOOGLE_OAUTH_CLIENT_ID, value.GOOGLE_OAUTH_CLIENT_SECRET, value.GOOGLE_OAUTH_REDIRECT_URI];
  const appleValues = [value.APPLE_SERVICES_ID, value.APPLE_TEAM_ID, value.APPLE_KEY_ID, value.APPLE_PRIVATE_KEY, value.APPLE_REDIRECT_URI];
  const googleConfigured = googleValues.some(Boolean);
  const appleConfigured = appleValues.some(Boolean);
  if (googleConfigured && googleValues.some(item => !item)) {
    context.addIssue({ code: 'custom', path: ['GOOGLE_OAUTH_CLIENT_ID'], message: 'Google OAuth requires client ID, client secret and exact redirect URI together.' });
  }
  if (appleConfigured && appleValues.some(item => !item)) {
    context.addIssue({ code: 'custom', path: ['APPLE_SERVICES_ID'], message: 'Apple OAuth requires Services ID, Team ID, Key ID, private key and exact redirect URI together.' });
  }
  if ((googleConfigured || appleConfigured) && !value.OAUTH_STATE_SECRET) {
    context.addIssue({ code: 'custom', path: ['OAUTH_STATE_SECRET'], message: 'OAUTH_STATE_SECRET is required when a provider is configured.' });
  }
  for (const [field, uri] of [['GOOGLE_OAUTH_REDIRECT_URI', value.GOOGLE_OAUTH_REDIRECT_URI], ['APPLE_REDIRECT_URI', value.APPLE_REDIRECT_URI]] as const) {
    if (!uri) continue;
    let parsed: URL;
    try { parsed = new URL(uri); } catch {
      context.addIssue({ code: 'custom', path: [field], message: 'OAuth callback must be a valid URL.' });
      continue;
    }
    const expectedPath = field === 'GOOGLE_OAUTH_REDIRECT_URI' ? '/api/v1/staff/oauth/google/callback' : '/api/v1/staff/oauth/apple/callback';
    if (parsed.pathname !== expectedPath || parsed.search || parsed.username || parsed.password || parsed.hash ||
        (value.NODE_ENV === 'production' && parsed.protocol !== 'https:') ||
        (field === 'APPLE_REDIRECT_URI' && (parsed.protocol !== 'https:' || isIP(parsed.hostname) !== 0 || parsed.hostname === 'localhost')) ||
        (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && parsed.hostname === 'localhost'))) {
      context.addIssue({ code: 'custom', path: [field], message: 'OAuth callbacks must be fixed HTTPS URLs (Apple always requires HTTPS; localhost is permitted for Google development).' });
    }
  }
  if (value.NODE_ENV === 'production' && !value.MANAGER_REGISTRATION_OTP_PEPPER) {
    context.addIssue({ code: 'custom', path: ['MANAGER_REGISTRATION_OTP_PEPPER'], message: 'A dedicated Manager registration OTP pepper is required in production.' });
  }
  if (value.NODE_ENV === 'production' && !value.RATE_LIMIT_IDENTITY_SECRET) {
    context.addIssue({ code: 'custom', path: ['RATE_LIMIT_IDENTITY_SECRET'], message: 'A dedicated rate-limit identity secret is required in production.' });
  }
  const mailValues = [value.MANAGER_OTP_EMAIL_ENDPOINT, value.MANAGER_OTP_EMAIL_API_KEY, value.MANAGER_OTP_EMAIL_FROM];
  if (mailValues.some(Boolean) && mailValues.some(item => !item)) {
    context.addIssue({ code: 'custom', path: ['MANAGER_OTP_EMAIL_ENDPOINT'], message: 'Manager OTP email requires endpoint, API key and sender address together.' });
  }
  if (value.NODE_ENV === 'production' && mailValues.some(item => !item)) {
    context.addIssue({ code: 'custom', path: ['MANAGER_OTP_EMAIL_ENDPOINT'], message: 'Production requires a configured Manager OTP email provider.' });
  }
  let webauthnOrigin: URL | undefined;
  try { webauthnOrigin = new URL(value.WEBAUTHN_EXPECTED_ORIGIN); } catch { /* reported below */ }
  if (!webauthnOrigin || webauthnOrigin.origin !== value.WEBAUTHN_EXPECTED_ORIGIN ||
      (webauthnOrigin.protocol !== 'https:' && !(value.NODE_ENV !== 'production' && webauthnOrigin.protocol === 'http:' && webauthnOrigin.hostname === 'localhost')) ||
      (webauthnOrigin.hostname !== value.WEBAUTHN_RP_ID && !webauthnOrigin.hostname.endsWith('.' + value.WEBAUTHN_RP_ID))) {
    context.addIssue({ code: 'custom', path: ['WEBAUTHN_EXPECTED_ORIGIN'], message: 'WebAuthn origin must match the configured RP ID and use HTTPS (localhost is allowed in development).' });
  }
  if (!origins.includes(value.WEBAUTHN_EXPECTED_ORIGIN)) {
    context.addIssue({ code: 'custom', path: ['WEBAUTHN_EXPECTED_ORIGIN'], message: 'WebAuthn expected origin must also be listed in STAFF_WEB_ORIGINS.' });
  }
  for (const origin of origins) {
    let parsed: URL;
    try { parsed = new URL(origin); } catch {
      context.addIssue({ code: 'custom', path: ['STAFF_WEB_ORIGINS'], message: 'Every staff web origin must be a valid origin URL.' });
      continue;
    }
    if (parsed.origin !== origin || parsed.username || parsed.password ||
      (value.NODE_ENV === 'production' && parsed.protocol !== 'https:')) {
      context.addIssue({ code: 'custom', path: ['STAFF_WEB_ORIGINS'], message: 'Staff origins must be exact origin URLs; production origins must use HTTPS.' });
    }
  }
});

export interface ApiEnvironment {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly databaseUrl: string;
  readonly guestSessionSigningSecret: string;
  readonly staffWebOrigins: readonly string[];
  readonly deviceVerificationMode: 'disabled' | 'required';
  readonly networkVerificationMode: 'disabled' | 'required';
  readonly rateLimitIdentitySecret: string;
  readonly staffIdHmacSecret: string;
  readonly managerRegistrationOtpPepper: string;
  readonly webauthnRpId: string;
  readonly webauthnExpectedOrigin: string;
  readonly managerOtpEmail?: { readonly endpointUrl: string; readonly apiKey: string; readonly fromAddress: string };
  readonly oauthStateSecret?: string;
  readonly googleOAuth?: { readonly clientId: string; readonly clientSecret: string; readonly redirectUri: string };
  readonly appleOAuth?: { readonly clientId: string; readonly teamId: string; readonly keyId: string; readonly privateKey: string; readonly redirectUri: string };
}

/** Reads and validates API process configuration without exposing secret values. */
export function loadApiEnvironment(source: NodeJS.ProcessEnv = process.env): ApiEnvironment {
  const parsed = environmentSchema.safeParse(source);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.') || 'environment').join(', ');
    throw new Error('Invalid API environment configuration: ' + fields);
  }

  return Object.freeze({
    nodeEnv: parsed.data.NODE_ENV,
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    logLevel: parsed.data.LOG_LEVEL,
    databaseUrl: parsed.data.DATABASE_URL,
    guestSessionSigningSecret: parsed.data.GUEST_SESSION_SIGNING_SECRET,
    staffWebOrigins: Object.freeze(parsed.data.STAFF_WEB_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)),
    deviceVerificationMode: parsed.data.DEVICE_VERIFICATION_MODE ?? (parsed.data.NODE_ENV === 'production' ? 'required' : 'disabled'),
    networkVerificationMode: parsed.data.NETWORK_VERIFICATION_MODE ?? (parsed.data.NODE_ENV === 'production' ? 'required' : 'disabled'),
    rateLimitIdentitySecret: parsed.data.RATE_LIMIT_IDENTITY_SECRET ?? parsed.data.GUEST_SESSION_SIGNING_SECRET,
    staffIdHmacSecret: parsed.data.STAFF_ID_HMAC_SECRET,
    managerRegistrationOtpPepper: parsed.data.MANAGER_REGISTRATION_OTP_PEPPER ?? parsed.data.STAFF_ID_HMAC_SECRET,
    webauthnRpId: parsed.data.WEBAUTHN_RP_ID,
    webauthnExpectedOrigin: parsed.data.WEBAUTHN_EXPECTED_ORIGIN,
    ...(parsed.data.MANAGER_OTP_EMAIL_ENDPOINT && parsed.data.MANAGER_OTP_EMAIL_API_KEY && parsed.data.MANAGER_OTP_EMAIL_FROM ? { managerOtpEmail: Object.freeze({ endpointUrl: parsed.data.MANAGER_OTP_EMAIL_ENDPOINT, apiKey: parsed.data.MANAGER_OTP_EMAIL_API_KEY, fromAddress: parsed.data.MANAGER_OTP_EMAIL_FROM }) } : {}),
    ...(parsed.data.OAUTH_STATE_SECRET ? { oauthStateSecret: parsed.data.OAUTH_STATE_SECRET } : {}),
    ...(parsed.data.GOOGLE_OAUTH_CLIENT_ID && parsed.data.GOOGLE_OAUTH_CLIENT_SECRET && parsed.data.GOOGLE_OAUTH_REDIRECT_URI ? { googleOAuth: Object.freeze({ clientId: parsed.data.GOOGLE_OAUTH_CLIENT_ID, clientSecret: parsed.data.GOOGLE_OAUTH_CLIENT_SECRET, redirectUri: parsed.data.GOOGLE_OAUTH_REDIRECT_URI }) } : {}),
    ...(parsed.data.APPLE_SERVICES_ID && parsed.data.APPLE_TEAM_ID && parsed.data.APPLE_KEY_ID && parsed.data.APPLE_PRIVATE_KEY && parsed.data.APPLE_REDIRECT_URI ? { appleOAuth: Object.freeze({ clientId: parsed.data.APPLE_SERVICES_ID, teamId: parsed.data.APPLE_TEAM_ID, keyId: parsed.data.APPLE_KEY_ID, privateKey: parsed.data.APPLE_PRIVATE_KEY, redirectUri: parsed.data.APPLE_REDIRECT_URI }) } : {}),
  });
}
