# API Security Control Review

Review scope: API server and the tenant-scoped operational services on
`batch-2-permissions`. This is an implementation review, not an external
penetration test or a production security certification.

## HTTP boundary

- Fastify proxy trust is explicitly disabled. Forwarded client IP headers are
  not trusted unless a future deployment explicitly introduces a reviewed
  proxy allowlist.
- API responses receive content-type, frame, referrer, permissions, resource
  isolation, and restrictive content-security headers.
- HSTS is emitted only in production mode.
- Request logging redacts authorization, cookie, CSRF, password, QR secret,
  token, and session-token fields.
- Error handlers and startup/shutdown handlers log only an error type, not raw
  exception objects or arbitrary exception messages.
- Request bodies are limited to 1 MiB and request timeout is bounded.

## Authentication and CSRF

- Guest routes verify a signed bearer token and re-read the referenced open
  guest session and active service unit from PostgreSQL on each request.
- Staff routes resolve the opaque session cookie against current session,
  account, tenant, outlet membership, role, authorization version, and shift
  records for each request.
- Staff requests require an explicit outlet selector. The selector is checked
  against an active authoritative membership; it is not trusted as tenant
  identity.
- Staff state-changing routes use exact configured Origin validation and a
  double-submit CSRF token. Read-only staff routes do not require CSRF.
- Staff session cookies are Secure, HttpOnly, and SameSite=Lax. The CSRF cookie
  is Secure and SameSite=Strict.

## Authorization and resource scope

| Route family | Principal and scope | Required controls |
| --- | --- | --- |
| Guest session initialization | QR credential | Credential hash verification and shared rate limit |
| Guest menu and orders | Guest session | Signed bearer token, active session, tenant/outlet/service-unit/session scope |
| Guest assistance | Guest session | Same guest scope plus assistance permission |
| Staff context | Staff session | Active account, membership, outlet selector and current authorization snapshot |
| Waiter tasks and serving | Waiter/manager/owner | Task permissions and assigned service-unit scope; serving scope is checked in the database transaction |
| Assistance queue/actions | Waiter/manager/owner | Assistance permissions and assigned service-unit scope |
| Kitchen tickets/actions | Kitchen/manager/owner | Station-read permission and assigned station scope; manager station assignment requires management permission |
| Floor layout/map | Waiter/manager/owner | Assigned floor scope for waiters; manager-wide scope requires manager permission |
| Manager floor writes | Manager/owner | Floor write permission, CSRF and optimistic version checks |
| Manager dashboard | Manager/owner | Dashboard permission checked at route and service boundaries |
| AI proposals | Guest or authorized staff | Authenticated scoped context; AI output remains a proposal, not operational write authority |

## Tenant and outlet isolation evidence

The API repositories pass tenant and outlet identifiers from verified server
contexts rather than accepting them from request bodies. Relevant PostgreSQL
integration coverage includes staff binding resolution, guest QR-to-order
journeys, order ownership and session scope, assistance session scope, waiter
assignment scope, kitchen station scope, and tenant repository isolation.

## Device and network verification policy

- Development and test default to explicitly disabled verification.
- Production defaults both device and network verification to required.
- The current composition has no trusted device or network evidence provider.
  Consequently, required checks return unavailable and staff context resolution
  fails closed. Production staff access must not be enabled until trusted
  verification adapters exist, or an owner makes and documents an explicit
  policy decision to disable a check.
- Client-supplied headers are not treated as proof of device or network trust.

## Remaining security work and limitations

- Implement and validate trusted device and network verification adapters
  before enabling those controls in a live production environment.
- Review deployment proxy topology before changing `trustProxy`; do not set it
  to blanket `true`.
- Complete dependency vulnerability review, migration validation, production
  readiness checks, and CI enforcement in the production-readiness workstream.
- Run the full test suite and API typecheck after the current security batches.
- No external penetration test, compliance audit, or production certification
  is claimed by this document.
