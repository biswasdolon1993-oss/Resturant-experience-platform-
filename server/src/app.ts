import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { ApiEnvironment } from './config/environment.ts';
import type { ApiDependencies } from './composition/dependencies.ts';
import { registerApiErrorHandler } from './plugins/error-handler.ts';
import { registerHealthRoutes } from './routes/health.ts';

export interface BuildApiAppOptions {
  readonly environment: Pick<ApiEnvironment, 'nodeEnv' | 'logLevel'>;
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

  registerApiErrorHandler(app);
  await registerHealthRoutes(app);

  app.addHook('onClose', async () => {
    await options.dependencies.close();
  });

  return app;
}
