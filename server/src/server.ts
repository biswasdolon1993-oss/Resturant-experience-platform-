import { buildApiApp } from './app.ts';
import { loadApiEnvironment } from './config/environment.ts';
import { createApiDependencies } from './composition/dependencies.ts';

const environment = loadApiEnvironment();
const dependencies = await createApiDependencies(environment);
const app = await buildApiApp({ environment, dependencies });

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'API shutdown requested');
  try {
    await app.close();
    process.exitCode = 0;
  } catch (error) {
    app.log.error({ err: error }, 'API shutdown failed');
    process.exitCode = 1;
  }
}

process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

try {
  await app.listen({ host: environment.host, port: environment.port });
} catch (error) {
  app.log.error({ err: error }, 'API startup failed');
  try {
    await app.close();
  } catch (closeError) {
    app.log.error({ err: closeError }, 'API cleanup after startup failure failed');
  }
  process.exitCode = 1;
}
