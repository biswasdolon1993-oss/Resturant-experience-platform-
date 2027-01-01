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
    await dependencies.outboxRelay.stop();
    await app.close();
    process.exitCode = 0;
  } catch (error) {
    app.log.error({ errorType: error instanceof Error ? error.name : 'UnknownError' }, 'API shutdown failed');
    process.exitCode = 1;
  }
}

process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

try {
  await app.listen({ host: environment.host, port: environment.port });
  dependencies.outboxRelay.start();
} catch (error) {
  app.log.error({ errorType: error instanceof Error ? error.name : 'UnknownError' }, 'API startup failed');
  try {
    await app.close();
  } catch (closeError) {
    app.log.error({ errorType: closeError instanceof Error ? closeError.name : 'UnknownError' }, 'API cleanup after startup failure failed');
  }
  process.exitCode = 1;
}
