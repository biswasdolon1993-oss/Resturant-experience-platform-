import { createPostgresDatabase } from '../../../src/infrastructure/postgres/database.ts';
import type { Database } from '../../../src/infrastructure/postgres/database.ts';
import type { ApiEnvironment } from '../config/environment.ts';

export interface ApiDependencies {
  readonly database: Database;
  close(): Promise<void>;
}

/** Creates process-owned infrastructure dependencies for the API application. */
export function createApiDependencies(environment: ApiEnvironment): ApiDependencies {
  const database = createPostgresDatabase({
    connectionString: environment.databaseUrl,
    application_name: 'vyora-api',
  });

  let closePromise: Promise<void> | undefined;
  return Object.freeze({
    database,
    async close(): Promise<void> {
      if (!closePromise) closePromise = database.close();
      await closePromise;
    },
  });
}
