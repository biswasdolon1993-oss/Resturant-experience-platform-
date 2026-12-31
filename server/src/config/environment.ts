import { z } from 'zod';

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
}).superRefine((value, context) => {
  const origins = value.STAFF_WEB_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) {
    context.addIssue({ code: 'custom', path: ['STAFF_WEB_ORIGINS'], message: 'At least one trusted staff web origin is required.' });
    return;
  }
  if (value.NODE_ENV === 'production' && !value.RATE_LIMIT_IDENTITY_SECRET) {
    context.addIssue({ code: 'custom', path: ['RATE_LIMIT_IDENTITY_SECRET'], message: 'A dedicated rate-limit identity secret is required in production.' });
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
  });
}
