import { createPostgresDatabase } from '../../../src/infrastructure/postgres/database.ts';
import type { Database } from '../../../src/infrastructure/postgres/database.ts';
import { PostgresGuestSessionsRepository } from '../../../src/infrastructure/postgres/guest-sessions-repository.ts';
import { PostgresGuestQrCredentialsRepository } from '../../../src/infrastructure/postgres/guest-qr-credentials-repository.ts';
import { PostgresCatalogRepository } from '../../../src/infrastructure/postgres/catalog-repository.ts';
import { PostgresOrderRepository } from '../../../src/infrastructure/postgres/order-repository.ts';
import { GuestSessionInitializationService } from '../../../src/guest-sessions/guest-session-initialization.ts';
import { CatalogService } from '../../../src/catalog/catalog.ts';
import { OrderingService } from '../../../src/ordering/ordering.ts';
import type { GuestSessionsRepository } from '../../../src/guest-sessions/guest-sessions.ts';
import type { ApiEnvironment } from '../config/environment.ts';

export interface ApiDependencies {
  readonly database: Database;
  readonly guestSessions: GuestSessionsRepository;
  readonly guestSessionInitialization: GuestSessionInitializationService;
  readonly catalog: CatalogService;
  readonly ordering: OrderingService;
  close(): Promise<void>;
}

/** Creates process-owned infrastructure and application dependencies for the API. */
export function createApiDependencies(environment: ApiEnvironment): ApiDependencies {
  const database = createPostgresDatabase({
    connectionString: environment.databaseUrl,
    application_name: 'vyora-api',
  });
  const guestSessions = new PostgresGuestSessionsRepository(database);
  const qrCredentials = new PostgresGuestQrCredentialsRepository(database);
  const catalog = new CatalogService(new PostgresCatalogRepository(database));
  const ordering = new OrderingService(new PostgresOrderRepository(database), catalog);
  const guestSessionInitialization = new GuestSessionInitializationService(
    qrCredentials,
    guestSessions,
    environment.guestSessionSigningSecret,
  );

  let closePromise: Promise<void> | undefined;
  return Object.freeze({
    database,
    guestSessions,
    guestSessionInitialization,
    catalog,
    ordering,
    async close(): Promise<void> {
      if (!closePromise) closePromise = database.close();
      await closePromise;
    },
  });
}
