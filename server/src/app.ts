import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { ApiEnvironment } from './config/environment.ts';
import type { ApiDependencies } from './composition/dependencies.ts';
import { registerApiErrorHandler } from './plugins/error-handler.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerGuestRoutes } from './routes/guest.ts';
import { registerOrderRoutes } from './routes/orders.ts';
import { registerStaffAuthenticationRoutes } from './routes/staff-auth.ts';
import { registerAssistanceRoutes } from './routes/assistance.ts';
import { registerWaiterRoutes } from './routes/waiter.ts';
import { registerKitchenRoutes } from './routes/kitchen.ts';
import { registerFloorManagerRoutes } from './routes/floor-manager.ts';
import { registerAiRoutes } from './routes/ai.ts';

export interface BuildApiAppOptions {
  readonly environment: Pick<ApiEnvironment, 'nodeEnv' | 'logLevel' | 'guestSessionSigningSecret' | 'staffWebOrigins'>;
  readonly dependencies: ApiDependencies;
}

/** Builds the HTTP application without opening process listeners. */
export async function buildApiApp(options: BuildApiAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: options.environment.logLevel },
    disableRequestLogging: options.environment.nodeEnv === 'test',
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
  });

  app.addHook('onRequest', async (request, reply) => {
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
  await registerHealthRoutes(app);
  await registerGuestRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret);
  await registerOrderRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret);
  await registerStaffAuthenticationRoutes(app, options.dependencies, options.environment);
  await registerAssistanceRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret, options.environment);
  await registerWaiterRoutes(app, options.dependencies, options.environment);
  await registerKitchenRoutes(app, options.dependencies, options.environment);
  await registerFloorManagerRoutes(app, options.dependencies, options.environment);
  await registerAiRoutes(app, options.dependencies, options.environment.guestSessionSigningSecret, options.environment);

  app.addHook('onClose', async () => {
    await options.dependencies.close();
  });

  return app;
}
