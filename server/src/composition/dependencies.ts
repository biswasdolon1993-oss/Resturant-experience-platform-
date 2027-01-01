import { randomBytes } from 'node:crypto';
import { argon2id } from 'hash-wasm';
import { createPostgresDatabase } from '../../../src/infrastructure/postgres/database.ts';
import type { Database } from '../../../src/infrastructure/postgres/database.ts';
import { PostgresGuestSessionsRepository } from '../../../src/infrastructure/postgres/guest-sessions-repository.ts';
import { PostgresGuestQrCredentialsRepository } from '../../../src/infrastructure/postgres/guest-qr-credentials-repository.ts';
import { PostgresCatalogRepository } from '../../../src/infrastructure/postgres/catalog-repository.ts';
import { PostgresOrderRepository } from '../../../src/infrastructure/postgres/order-repository.ts';
import { PostgresStaffCredentialRepository } from '../../../src/infrastructure/postgres/staff-credential-repository.ts';
import { PostgresStaffSessionRepository } from '../../../src/infrastructure/postgres/staff-session-repository.ts';
import { PostgresStaffAuthIdentityRepository } from '../../../src/infrastructure/postgres/staff-auth-identity-repository.ts';
import { PostgresStaffIdRegistryRepository } from '../../../src/infrastructure/postgres/staff-id-registry-repository.ts';
import { NativeStaffIdRegistryCrypto } from '../../../src/infrastructure/staff-id-registry-crypto.ts';
import { PostgresManagerRegistrationRepository } from '../../../src/infrastructure/postgres/manager-registration-repository.ts';
import { HashWasmManagerPinHasher } from '../../../src/infrastructure/security/manager-pin-hasher.ts';
import { SimpleWebAuthnManagerAdapter } from '../../../src/infrastructure/security/simplewebauthn-manager-adapter.ts';
import { createManagerRegistrationService } from '../../../src/application/manager-registration-service.ts';
import { createHttpEmailOtpMailer, createLocalConsoleOtpMailer } from '../../../src/infrastructure/notifications/email-otp-provider.ts';
import { createStaffIdRegistryService } from '../../../src/staff-identity/staff-id-registry.ts';
import { NativeJwksOAuthProviderVerifier } from '../auth/oauth-provider-verifier.ts';
import { NativeOAuthAuthorizationCodeExchanger } from '../auth/oauth-code-exchanger.ts';
import type { OAuthAuthorizationCodeExchanger } from '../auth/oauth-code-exchanger.ts';
import type { OAuthProviderVerifier } from '../auth/oauth-provider-verifier.ts';
import { createStaffOAuthAuthentication } from '../../../src/shared-kernel/staff-oauth-authentication.ts';
import { PostgresStaffContextRepository } from '../../../src/infrastructure/postgres/staff-context-repository.ts';
import { PostgresAssistanceRepository } from '../../../src/infrastructure/postgres/assistance-repository.ts';
import { PostgresWaiterTaskRepository } from '../../../src/infrastructure/postgres/waiter-task-repository.ts';
import { PostgresFloorRepository } from '../../../src/floor/postgres-floor-repository.ts';
import { PostgresKitchenTicketRepository } from '../../../src/infrastructure/postgres/kitchen-ticket-repository.ts';
import { PostgresKitchenStationAssignmentRepository } from '../../../src/infrastructure/postgres/kitchen-station-assignment-repository.ts';
import { GuestSessionInitializationService } from '../../../src/guest-sessions/guest-session-initialization.ts';
import type { GuestSessionsRepository } from '../../../src/guest-sessions/guest-sessions.ts';
import { CatalogService } from '../../../src/catalog/catalog.ts';
import { OrderingService } from '../../../src/ordering/ordering.ts';
import { AssistanceService } from '../../../src/assistance/assistance.ts';
import { WaiterTaskService } from '../../../src/waiter-tasks/waiter-tasks.ts';
import { FloorService } from '../../../src/floor/floor.ts';
import { FloorMapReadService } from '../../../src/floor/floor-map.ts';
import { CompositeFloorMapSourceReader } from '../../../src/floor/composite-floor-map-source-reader.ts';
import { PostgresFloorSessionReadPort, PostgresFloorOrderLineReadPort, PostgresFloorAssistanceReadPort } from '../../../src/infrastructure/postgres/floor-map-read-ports.ts';
import { ManagerDashboardService } from '../../../src/dashboards/manager-dashboard.ts';
import { CompositeManagerDashboardRepository } from '../../../src/dashboards/composite-manager-dashboard-repository.ts';
import { PostgresFloorDashboardReadPort, PostgresTablesDashboardReadPort, PostgresOrderDashboardReadPort, PostgresAssistanceDashboardReadPort, PostgresWaiterTaskDashboardReadPort } from '../../../src/infrastructure/postgres/dashboard-read-ports.ts';
import { createStaffCredentialAuthenticator } from '../../../src/shared-kernel/staff-credentials.ts';
import { createStaffSessionService } from '../../../src/shared-kernel/staff-sessions.ts';
import { createStaffAuthenticationService } from '../../../src/shared-kernel/staff-authentication.ts';
import { createStaffContextResolver } from '../../../src/shared-kernel/identity-context-resolver.ts';
import { HashWasmArgon2idPasswordVerifier } from '../../../src/infrastructure/argon2id-password-verifier.ts';
import type { ApiEnvironment } from '../config/environment.ts';
import { CentralAiManager } from '../../../src/ai/central-manager.ts';
import { PostgresAiInvocationAuditSink } from '../../../src/infrastructure/postgres/ai-invocation-audit-sink.ts';
import { PostgresRateLimitCounter } from '../../../src/infrastructure/postgres/rate-limit-counter.ts';
import { SharedRateLimiter } from '../../../src/security/rate-limits.ts';
import { PostgresOutboxRepository } from '../../../src/infrastructure/postgres/outbox-repository.ts';
import { PostgresConsumerEventRepository } from '../../../src/infrastructure/postgres/consumer-event-repository.ts';
import { KitchenOrderSubmittedConsumer } from '../../../src/infrastructure/postgres/kitchen-order-submitted-consumer.ts';
import { OrderingTicketStatusConsumer } from '../../../src/infrastructure/postgres/ordering-ticket-status-consumer.ts';
import { OutboxRelay } from '../workers/outbox-relay.ts';

export interface ApiDependencies {
  readonly database: Database;
  readonly guestSessions: GuestSessionsRepository;
  readonly guestSessionInitialization: GuestSessionInitializationService;
  readonly catalog: CatalogService;
  readonly ordering: OrderingService;
  readonly staffAuthentication?: ReturnType<typeof createStaffAuthenticationService>;
  readonly staffOAuthAuthentication?: ReturnType<typeof createStaffOAuthAuthentication>;
  readonly staffOAuthIdentities?: PostgresStaffAuthIdentityRepository;
  readonly staffIdRegistry?: ReturnType<typeof createStaffIdRegistryService>;
  readonly managerRegistration?: ReturnType<typeof createManagerRegistrationService>;
  readonly oauthProviderVerifier?: OAuthProviderVerifier;
  readonly oauthCodeExchanger?: OAuthAuthorizationCodeExchanger;
  readonly staffContextResolver?: ReturnType<typeof createStaffContextResolver>;
  readonly assistance?: AssistanceService;
  readonly waiterTasks?: WaiterTaskService;
  readonly floor?: FloorService;
  readonly floorMap?: FloorMapReadService;
  readonly managerDashboard?: ManagerDashboardService;
  readonly centralAiManager?: CentralAiManager;
  readonly rateLimiter?: SharedRateLimiter;
  readonly kitchenTickets?: PostgresKitchenTicketRepository;
  readonly kitchenAssignments?: PostgresKitchenStationAssignmentRepository;
  readonly outboxRelay: OutboxRelay;
  close(): Promise<void>;
}

/** Creates process-owned infrastructure and application dependencies for the API. */
export async function createApiDependencies(environment: ApiEnvironment): Promise<ApiDependencies> {
  const database = createPostgresDatabase({
    connectionString: environment.databaseUrl,
    application_name: 'vyora-api',
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  try {
    const guestSessions = new PostgresGuestSessionsRepository(database);
    const qrCredentials = new PostgresGuestQrCredentialsRepository(database);
    const catalog = new CatalogService(new PostgresCatalogRepository(database));
    const floorRepository = new PostgresFloorRepository(database);
    const floor = new FloorService(floorRepository);
    const floorMapSources = new CompositeFloorMapSourceReader({
      database,
      sessions: new PostgresFloorSessionReadPort(),
      lines: new PostgresFloorOrderLineReadPort(),
      assistance: new PostgresFloorAssistanceReadPort(),
    });
    const floorMap = new FloorMapReadService(floor, floorMapSources);
    const managerDashboardRepository = new CompositeManagerDashboardRepository({
      database,
      floor: new PostgresFloorDashboardReadPort(),
      tables: new PostgresTablesDashboardReadPort(),
      orders: new PostgresOrderDashboardReadPort(),
      assistance: new PostgresAssistanceDashboardReadPort(),
      tasks: new PostgresWaiterTaskDashboardReadPort(),
    });
    const managerDashboard = new ManagerDashboardService(managerDashboardRepository);
    const centralAiManager = new CentralAiManager(new PostgresAiInvocationAuditSink(database));
    const rateLimiter = new SharedRateLimiter(new PostgresRateLimitCounter(database), environment.rateLimitIdentitySecret ?? environment.guestSessionSigningSecret);
    const outboxRelay = new OutboxRelay({
      outbox: new PostgresOutboxRepository(database),
      kitchen: new KitchenOrderSubmittedConsumer(
        new PostgresConsumerEventRepository(database),
        new PostgresKitchenTicketRepository(),
      ),
      ordering: new OrderingTicketStatusConsumer(new PostgresConsumerEventRepository(database)),
    });
    const ordering = new OrderingService(
      new PostgresOrderRepository(database), catalog, () => new Date(),
      (context, serviceUnitId, transaction) => floor.canAccessServiceUnitInTransaction(context, serviceUnitId, transaction),
    );
    const assistance = new AssistanceService(
      new PostgresAssistanceRepository(database),
      (context, serviceUnitId) => floor.canAccessServiceUnit(context, serviceUnitId),
    );
    const waiterTasks = new WaiterTaskService(
      new PostgresWaiterTaskRepository(database),
      (context, serviceUnitId) => floor.canAccessServiceUnit(context, serviceUnitId),
    );
    const credentialRepository = new PostgresStaffCredentialRepository(database);
    const sessionRepository = new PostgresStaffSessionRepository(database);
    const passwordVerifier = new HashWasmArgon2idPasswordVerifier();
    const dummyPasswordHash = String(await argon2id({
      password: randomBytes(32).toString('hex'),
      salt: randomBytes(16),
      parallelism: 1,
      iterations: 2,
      memorySize: 19_456,
      hashLength: 32,
      outputType: 'encoded',
    }));
    const credentialAuthenticator = createStaffCredentialAuthenticator({
      repository: credentialRepository,
      passwords: passwordVerifier,
      dummyPasswordHash,
    });
    const sessions = createStaffSessionService({
      repository: sessionRepository,
      policy: { idleTimeoutMs: 30 * 60 * 1000, absoluteTimeoutMs: 12 * 60 * 60 * 1000 },
    });
    const staffAuthentication = createStaffAuthenticationService({
      credentials: credentialAuthenticator,
      sessions,
    });
    const staffOAuthIdentities = new PostgresStaffAuthIdentityRepository(database);
    const registryCrypto = new NativeStaffIdRegistryCrypto(environment.staffIdHmacSecret);
    const staffIdRegistry = createStaffIdRegistryService({
      repository: new PostgresStaffIdRegistryRepository(database),
      crypto: registryCrypto,
      fingerprintKeyVersion: 1,
    });
    const managerOtpMailer = environment.managerOtpEmail
      ? createHttpEmailOtpMailer(environment.managerOtpEmail)
      : createLocalConsoleOtpMailer({ silent: true });
    const managerRegistration = createManagerRegistrationService({
      repository: new PostgresManagerRegistrationRepository(database),
      mailer: managerOtpMailer,
      pinHasher: new HashWasmManagerPinHasher(),
      webauthn: new SimpleWebAuthnManagerAdapter({
        rpName: 'Vyora',
        rpId: environment.webauthnRpId,
        expectedOrigin: environment.webauthnExpectedOrigin,
      }),
      otpPepper: environment.managerRegistrationOtpPepper,
      registryCrypto,
      fingerprintKeyVersion: 1,
    });
    const staffOAuthAuthentication = createStaffOAuthAuthentication({
      identities: staffOAuthIdentities,
      sessions,
    });
    const oauthProviderVerifier = new NativeJwksOAuthProviderVerifier();
    const oauthCodeExchanger = new NativeOAuthAuthorizationCodeExchanger();
    const staffContextRepository = new PostgresStaffContextRepository(database);
    const deviceVerificationMode = environment.deviceVerificationMode ?? (environment.nodeEnv === 'production' ? 'required' : 'disabled');
    const networkVerificationMode = environment.networkVerificationMode ?? (environment.nodeEnv === 'production' ? 'required' : 'disabled');
    const staffContextResolver = createStaffContextResolver({
      credentials: staffAuthentication,
      bindings: staffContextRepository,
      shifts: staffContextRepository,
      policies: {
        async verifyDevice() {
          return deviceVerificationMode === 'disabled' ? 'NOT_REQUIRED' : 'UNAVAILABLE';
        },
        async verifyNetwork() {
          return networkVerificationMode === 'disabled' ? 'NOT_REQUIRED' : 'UNAVAILABLE';
        },
      },
    });
    const guestSessionInitialization = new GuestSessionInitializationService(
      qrCredentials,
      guestSessions,
      environment.guestSessionSigningSecret,
    );
    let closePromise: Promise<void> | undefined;
    return Object.freeze({
      database, guestSessions, guestSessionInitialization, catalog, ordering,
      staffAuthentication, staffOAuthAuthentication, staffOAuthIdentities, staffIdRegistry, managerRegistration, oauthProviderVerifier, oauthCodeExchanger, staffContextResolver, assistance, waiterTasks, floor, floorMap, managerDashboard, centralAiManager, rateLimiter,
      kitchenTickets: new PostgresKitchenTicketRepository(),
      kitchenAssignments: new PostgresKitchenStationAssignmentRepository(database),
      outboxRelay,
      async close(): Promise<void> {
        if (!closePromise) closePromise = database.close();
        await closePromise;
      },
    });
  } catch (error) {
    await database.close();
    throw error;
  }
}
