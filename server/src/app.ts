import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { ApiEnvironment } from './config/environment.ts';
import type { ApiDependencies } from './composition/dependencies.ts';
import { registerApiErrorHandler } from './plugins/error-handler.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerGuestRoutes } from './routes/guest.ts';
import { registerOrderRoutes } from './routes/orders.ts';
import { registerStaffAuthenticationRoutes } from './routes/staff-auth.ts';
import { registerStaffOAuthRoutes } from './routes/staff-oauth.ts';
import { registerAssistanceRoutes } from './routes/assistance.ts';
import { registerWaiterRoutes } from './routes/waiter.ts';
import { registerKitchenRoutes } from './routes/kitchen.ts';
import { registerFloorManagerRoutes } from './routes/floor-manager.ts';
import { registerAiRoutes } from './routes/ai.ts';
import { registerManagerRegistrationRoutes } from './routes/manager-registration.ts';
import type { RateLimitPolicy } from '../../src/security/rate-limits.ts';

export interface BuildApiAppOptions {
  readonly environment: Pick<ApiEnvironment, 'nodeEnv' | 'logLevel' | 'guestSessionSigningSecret' | 'staffWebOrigins' | 'oauthStateSecret' | 'googleOAuth' | 'appleOAuth'>;
  readonly dependencies: ApiDependencies;
}

/** Builds the HTTP application without opening process listeners. */
export async function buildApiApp(options: BuildApiAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: false,
    logger: {
      level: options.environment.logLevel,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-csrf-token"]',
          'res.headers["set-cookie"]',
          'req.body.password',
          'req.body.qrSecret',
          'req.body.token',
          'req.body.sessionToken',
          'req.body.invitationToken',
          'req.body.otp',
          'req.body.pin',
          'req.body.credential',
          'req.body.authorizedEmail',
        ],
        censor: '[REDACTED]',
      },
      serializers: {
        req(request) {
          const requestUrl = typeof request.url === 'string'
            ? request.url.split('?', 1)[0]
            : undefined;
          return {
            method: request.method,
            url: requestUrl,
            hostname: request.hostname,
          };
        },
      },
    },
    disableRequestLogging: options.environment.nodeEnv === 'test',
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
  });

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('Cross-Origin-Resource-Policy', 'same-site');
    reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (options.environment.nodeEnv === 'production') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  });

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (request, body, done) => {
    try {
      const params = new URLSearchParams(body as string);
      const parsed: Record<string, string> = Object.create(null);
      for (const [key, value] of params) {
        if (Object.prototype.hasOwnProperty.call(parsed, key)) throw new Error('Duplicate form field.');
        parsed[key] = value;
      }
      done(null, parsed);
    } catch (error) {
      done(error instanceof Error ? error : new Error('Invalid form body.'));
    }
  });

  const ratePolicies: readonly { matches: (method: string, path: string) => boolean; policy: RateLimitPolicy }[] = [
    { matches: (method, path) => method === 'POST' && path === '/api/v1/manager-registration/otp/send',
    { matches: (method, path) => method === 'GET' && path === '/api/v1/manager-registration/bootstrap',
      policy: { key: 'manager-registration-bootstrap', limit: 20, windowMs: 15 * 60 * 1000 } },
      policy: { key: 'manager-registration-otp-send', limit: 5, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && path === '/api/v1/manager-registration/otp/verify',
      policy: { key: 'manager-registration-otp-verify', limit: 10, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && /^\\/api\\/v1\\/manager-registration\\/(?:webauthn\\/(?:options|verify)|complete)$/.test(path),
    { matches: (method, path) => method === 'POST' && /^\/api\/v1\/manager-registration\/(?:webauthn\/(?:options|verify)|complete)$/.test(path),
    { matches: (method, path) => method === 'POST' && path === '/api/v1/manager-registration/invitations',
      policy: { key: 'manager-registration-invite', limit: 10, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && path === '/api/v1/staff/login',
      policy: { key: 'staff-login', limit: 10, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => method === 'GET' && /^\/api\/v1\/staff\/oauth\/(google|apple)\/start$/.test(path),
      policy: { key: 'staff-oauth-start', limit: 15, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => (method === 'GET' || method === 'POST') && /^\/api\/v1\/staff\/oauth\/(google|apple)\/callback$/.test(path),
      policy: { key: 'staff-oauth-callback', limit: 30, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && path === '/api/v1/guest/sessions/initialize',
      policy: { key: 'guest-qr-initialize', limit: 20, windowMs: 15 * 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && path === '/api/v1/guest/assistance',
      policy: { key: 'guest-assistance-create', limit: 20, windowMs: 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && /^\/api\/v1\/orders(?:\/|$)/.test(path),
      policy: { key: 'guest-order-mutation', limit: 60, windowMs: 60 * 1000 } },
    { matches: (method, path) => method === 'POST' && /^\/api\/v1\/ai\//.test(path),
      policy: { key: 'ai-invocation', limit: 20, windowMs: 60 * 1000 } },
  ];

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?', 1)[0] ?? request.url;
    const match = ratePolicies.find(entry => entry.matches(request.method, path));
    if (match && options.dependencies.rateLimiter) {
      const decision = await options.dependencies.rateLimiter.consume(request.ip || 'unknown', match.policy);
      if (!decision.allowed) {
        reply.header('Retry-After', String(decision.retryAfterSeconds));
        return reply.code(429).send({ code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' });
      }
    }
    const origin = request.headers.origin;
    if (typeof origin === 'string' && options.environment.staffWebOrigins.includes(origin)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Credentials', 'true');
      reply.header('Vary', 'Origin');
    }
  });
  app.options('/api/v1/*', async (request, reply) => {
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !options.environment.staffWebOrigins.includes(origin)) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Request origin is not allowed.' });
    }
    return reply
      .header('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS')
      .header('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, X-Outlet-Id, Idempotency-Key, Authorization')
      .header('Access-Control-Max-Age', '600')
      .code(204).send();
  });

  registerApiErrorHandler(app);
  await registerHealthRoutes(app, options.dependencies.database);
  await registerGuestRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret);
  await registerOrderRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret);
  await registerStaffAuthenticationRoutes(app, options.dependencies, options.environment);
  await registerStaffOAuthRoutes(app, options.dependencies, options.environment);
  await registerAssistanceRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret, options.environment);
  await registerWaiterRoutes(app, options.dependencies, options.environment);
  await registerKitchenRoutes(app, options.dependencies, options.environment);
  await registerFloorManagerRoutes(app, options.dependencies, options.environment);
  await registerAiRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret, options.environment);
  await registerManagerRegistrationRoutes(app, options.dependencies, options.environment);

  app.addHook('onClose', async () => {
    await options.dependencies.close();
  });

  return app;
}
