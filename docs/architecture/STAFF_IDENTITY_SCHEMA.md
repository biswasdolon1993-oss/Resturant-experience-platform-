# Staff Identity & Session Schema — E1 Design

Status: **Proposed design; not an approved migration.**
Scope: Staff account identity, credential lookup, browser sessions, outlet memberships, shifts, and staff security events.
Related contracts: `FOUNDATION.md`, `MODULES.md`, and the current `src/shared-kernel/staff-*.ts` contracts.

This document defines a relational design for review. It does not create tables, choose a PostgreSQL driver, choose a query builder, set session durations, or authorize production deployment. Any item marked **Open** must be resolved before the corresponding migration or adapter is implemented.

---

## 1. Decisions and invariants

### 1.1 Approved identity rules

- A staff account must have at least one login identifier: email or phone.
- When present, an email address is globally unique across the SaaS after canonical normalization.
- When present, a phone number is globally unique across the SaaS in E.164 form.
- Email uniqueness is case-insensitive because the canonical stored value is lowercase.
- Phone uniqueness applies to the canonical E.164 value, not to user-entered formatting.
- A staff account has one stable account ID. Changing an email or phone does not create a new account.
- Identifier changes require verification before the new identifier becomes the account's active login identifier.
- One staff account may have memberships at multiple outlets. Each membership has its own role and status.

Global uniqueness is an identifier rule. The MVP tenant boundary is also explicit: **one staff account belongs to exactly one tenant**. An account may have memberships at multiple outlets only within that tenant. Cross-tenant membership and cross-tenant staff login are not supported in the MVP.

### 1.2 Existing authorization invariants

- The backend derives tenant, outlet, role, and permissions from authoritative records. Client-supplied role, tenant, outlet, or permission values are never authoritative.
- Staff permissions are derived from the canonical role-to-permission mapping in `shared-kernel/permissions.ts`; do not persist a second editable permissions list in the membership row.
- A staff account's current status and credential version are checked when resolving a session.
- The active outlet membership and its current role/authorization version are re-read for every protected request.
- An active shift is not required to authenticate. Operations declare their own active-shift requirement.
- Tenant/outlet resource checks remain mandatory after role permission checks.
- AI agents receive no staff accounts, sessions, roles, or permissions of their own.

### 1.3 Approved tenant boundary and identity bootstrap

The MVP decision is **one staff account belongs to one tenant**. The account may have active memberships at multiple outlets belonging to that tenant, with a separately assigned role at each outlet. Cross-tenant staff membership and cross-tenant login are not supported. The global email/phone unique indexes remain SaaS-wide.

The approved login flow authenticates the staff account **before** an outlet is selected. It then creates an account-wide session scoped to the account's single tenant. This requires a narrowly defined identity-bootstrap path, not a general exception to tenant/outlet isolation:

1. The login identifier is normalized and looked up through the global unique staff-identifier index. The account row supplies the authoritative `account_id` and `tenant_id`; neither is accepted from the client.
2. Credential verification is performed for that exact account. On success, the server creates a session tied to the account and its tenant. The session is not yet bound to an outlet.
3. An authenticated outlet-discovery operation may list only the active outlet memberships belonging to that account and tenant. It must return no menus, orders, customer records, staff rosters, analytics, or other outlet business data.
4. The client may submit an outlet selector, but the server verifies it against the account's active membership rows within the session tenant. The server derives the authoritative `tenantId`, `outletId`, role, authorization version, and permissions from those rows.
5. Only after successful outlet selection does the server create the normal outlet-scoped StaffContext/request scope. Every protected business operation then follows the existing verified tenant-plus-outlet query and resource-scope rules.
6. Switching outlets re-runs membership verification and creates a new outlet-scoped request context. It does not change the session tenant or allow selection outside the account's tenant.

The bootstrap path is limited to authentication, session verification, and the account's own membership discovery/selection. It must use dedicated identity-module repository operations, parameterized queries, and server-derived account/tenant values. It must not expose a generic tenant-wide repository API or allow a missing `outletId` to pass through ordinary business repositories. Failed or ambiguous membership selection denies access; the server must never guess an outlet.

---

## 2. Proposed entity model

Five tables belong to the identity module:

1. `staff_accounts` — tenant-owned staff identity and credential state.
2. `staff_sessions` — server-managed opaque browser sessions.
3. `staff_outlet_memberships` — outlet-specific staff role and membership state.
4. `staff_shifts` — active and historical staff shifts.
5. `staff_security_events` — append-only staff authentication and identity-security events.

The existing `audit` module remains the owner of the platform-wide tamper-evident audit ledger. `staff_security_events` is an identity-domain security-event stream, not a replacement for that ledger. Security-sensitive state changes may need a corresponding audit event as well; E2 must define the transaction/outbox boundary so a committed security change cannot silently lose its audit record.

### 2.1 `staff_accounts`

| Column | Proposed type | Rules |
|---|---|---|
| `tenant_id` | UUID | Required; tenant owner scope. |
| `account_id` | UUID | Required; stable account identifier. |
| `email_normalized` | VARCHAR(254) | Nullable; canonical lowercase email. |
| `phone_e164` | VARCHAR(16) | Nullable; canonical E.164 number. |
| `password_hash` | TEXT | Required; encoded password-hash output only, never plaintext. |
| `email_verified_at` | TIMESTAMPTZ | Nullable; set only after successful verification. |
| `phone_verified_at` | TIMESTAMPTZ | Nullable; set only after successful verification. |
| `status` | TEXT / constrained enum | `ACTIVE`, `SUSPENDED`, `DISABLED`. |
| `credential_version` | BIGINT | Required, positive; increment when credentials are changed or invalidated. |
| `created_at` | TIMESTAMPTZ | Required. |
| `updated_at` | TIMESTAMPTZ | Required. |

Proposed constraints and indexes:

- Primary key: `(tenant_id, account_id)` and a unique constraint on `account_id`. The globally unique account ID supports the current credential/session contracts, which carry `accountId` without a client-supplied tenant. The account-to-tenant lookup is a restricted identity-bootstrap operation only.
- Check: at least one of `email_normalized` or `phone_e164` is non-null.
- Partial unique index on `email_normalized` where it is not null. This index is global, not tenant-prefixed, to enforce the approved SaaS-wide uniqueness rule.
- Partial unique index on `phone_e164` where it is not null. This index is also global.
- Check that `credential_version > 0`.
- Check that status is one of the three defined values.
- Do not make an unverified identifier available as a recovery destination. Whether unverified identifiers may be used for initial login is **Open** and must be decided before production login/recovery flows.

Email normalization must match `normalizeStaffEmail()`; phone normalization must match `normalizeStaffPhone()`. The database enforces canonical-value uniqueness, while the application validates and canonicalizes input before writes. A migration must detect and resolve existing duplicates before creating unique indexes; it must not silently choose which account keeps a duplicate identifier.

### 2.2 `staff_sessions`

| Column | Proposed type | Rules |
|---|---|---|
| `tenant_id` | UUID | Required; same tenant as account. |
| `session_id` | UUID | Required; opaque internal session identifier. |
| `account_id` | UUID | Required; references the account in the same tenant. |
| `token_hash` | CHAR(64) | Required; unique SHA-256 hex digest of the 256-bit random token. |
| `credential_version` | BIGINT | Required; version captured at session creation. |
| `created_at` | TIMESTAMPTZ | Required. |
| `last_seen_at` | TIMESTAMPTZ | Required. |
| `idle_expires_at` | TIMESTAMPTZ | Required; never later than absolute expiry. |
| `absolute_expires_at` | TIMESTAMPTZ | Required. |
| `revoked_at` | TIMESTAMPTZ | Nullable. |
| `revocation_reason` | TEXT | Nullable, bounded enumerated reason; never store secrets. |

Proposed constraints and indexes:

- Primary key: `(tenant_id, session_id)`; unique `session_id` if global lookup is required by the service contract.
- Unique index on `token_hash`; raw session tokens are never persisted.
- Foreign key `(tenant_id, account_id)` to `staff_accounts`.
- Check `credential_version > 0`.
- Check `created_at <= last_seen_at`, `last_seen_at <= absolute_expires_at`, and `idle_expires_at <= absolute_expires_at`.
- Index for account-wide revocation: `(tenant_id, account_id)` with a partial predicate for unrevoked sessions.
- Indexes must support lookup by token hash and expiry cleanup without exposing raw tokens.

Every session resolution must join the current account and tenant rows and require: account status `ACTIVE`; tenant status `ACTIVE`; session not revoked; session credential version equals the current account credential version; current time before both expiry timestamps. Session creation must derive `tenant_id` from the authoritative account row and reject an inactive account or tenant. Idle renewal (`touch`) and rotation must re-check the current account and tenant statuses inside their atomic database operation/transaction, in addition to the session predicates, so tenant suspension takes effect on the next protected request. No tenant identifier is accepted from the browser or caller as authority. Outlet status is checked separately when resolving the selected active outlet membership; a suspended or closed outlet cannot produce a new outlet-scoped context.

Rotation must be one database transaction: lock and revalidate the old session, current account, and current tenant; require the account and tenant to remain active, the expected old expiry values to remain unchanged, and the session to remain valid; revoke the old token and insert the replacement; roll back both changes if either step fails. Concurrent rotations must not produce two valid replacements.

**Approved:** sessions are account-wide within the account's single tenant and are not bound to a selected outlet. This matches the current service contract, which creates a session from `accountId` and `credentialVersion` only. The session's tenant is derived from the authoritative account row during creation and resolution. The client cannot select or change the session tenant. Outlet membership and role are selected and revalidated separately for each outlet-scoped request.

### 2.3 `staff_outlet_memberships`

| Column | Proposed type | Rules |
|---|---|---|
| `tenant_id` | UUID | Required. |
| `outlet_id` | UUID | Required; outlet must belong to this tenant. |
| `account_id` | UUID | Required; account in this tenant. |
| `role` | TEXT / constrained enum | `waiter`, `kitchen`, `manager`, `owner` only. |
| `status` | TEXT / constrained enum | Proposed: `ACTIVE`, `SUSPENDED`, `REMOVED`. |
| `authorization_version` | BIGINT | Required, positive; increment on role/status/authorization-binding changes. |
| `created_at` | TIMESTAMPTZ | Required. |
| `updated_at` | TIMESTAMPTZ | Required. |

Proposed constraints and indexes:

- Primary key: `(tenant_id, outlet_id, account_id)`.
- Composite foreign key to the tenant/outlet registry, ensuring the outlet belongs to the same tenant.
- Composite foreign key to `staff_accounts(tenant_id, account_id)`.
- Role check excludes `guest` and `platform_operator`; neither is a staff outlet role.
- Index for active membership resolution by `(tenant_id, outlet_id, account_id)`, including status/role/version as appropriate.
- Index for manager roster queries by `(tenant_id, outlet_id, status, role)`.
- Do not store a client-editable permission array. Resolve permissions from the canonical role mapping.

A staff member can have different roles at different outlets. A role change increments `authorization_version`; protected requests re-read the current binding, so a stale session or previously resolved context cannot preserve old permissions.

**Decided for MVP:** a single account may not hold memberships in multiple tenants. It may hold memberships in multiple outlets within its one tenant. This preserves the existing tenant-owned staff-account boundary.

### 2.4 `staff_shifts`

| Column | Proposed type | Rules |
|---|---|---|
| `tenant_id` | UUID | Required. |
| `outlet_id` | UUID | Required. |
| `shift_id` | UUID | Required. |
| `account_id` | UUID | Required; staff account. |
| `status` | TEXT / constrained enum | Proposed: `ACTIVE`, `ENDED`. |
| `started_at` | TIMESTAMPTZ | Required. |
| `ended_at` | TIMESTAMPTZ | Nullable until ended. |
| `started_by_account_id` | UUID | Required; authorized staff actor. |
| `ended_by_account_id` | UUID | Nullable until ended. |
| `created_at` | TIMESTAMPTZ | Required. |

Proposed constraints and indexes:

- Primary key: `(tenant_id, outlet_id, shift_id)`.
- Composite foreign key `(tenant_id, outlet_id, account_id)` to `staff_outlet_memberships(tenant_id, outlet_id, account_id)`; this exact key must be backed by the membership primary key.
- Composite foreign key `(tenant_id, outlet_id, started_by_account_id)` to the same membership key, and a corresponding nullable composite foreign key for `(tenant_id, outlet_id, ended_by_account_id)`. This requires shift actors to be members of that outlet; command authorization must additionally verify that the actor is permitted to start/end the shift.
- Check that `ended_at` is null exactly while status is `ACTIVE`, and non-null when `ENDED`.
- Check that `ended_at >= started_at` when ended.
- Partial unique index allowing at most one active shift for an account at an outlet.
- Index for active-shift lookup by `(tenant_id, outlet_id, account_id)`.
- Index for outlet shift history by `(tenant_id, outlet_id, started_at)`.

A shift start/end is an authorized human action and must be attributed to the actor who performed it. Shift state is not inferred from login time. No arbitrary shift duration or automatic-end rule is introduced here.

### 2.5 `staff_security_events`

| Column | Proposed type | Rules |
|---|---|---|
| `event_id` | UUID | Required; immutable event identity. |
| `tenant_id` | UUID | Required. |
| `outlet_id` | UUID | Nullable only for tenant-level events that occur before an outlet is selected; otherwise must identify an outlet in the same tenant. |
| `account_id` | UUID | Nullable for unknown-identifier or pre-account events. |
| `session_id` | UUID | Nullable where no session exists. |
| `event_type` | TEXT / constrained enum | Required; stable event vocabulary. |
| `outcome` | TEXT / constrained enum | Required; success, denied, or failure category. |
| `occurred_at` | TIMESTAMPTZ | Required, server-generated. |
| `correlation_id` | UUID | Nullable; request/flow correlation. |
| `details` | JSONB | Optional, strictly allowlisted and redacted metadata only. |

Example event categories include login success/failure, logout, session revocation/rotation, password change, identifier verification/change, account suspension/disablement, membership/role change, and shift start/end.

Security-event rules:

- This tenant-owned table records only events for which the tenant is authoritatively known. `tenant_id` is mandatory; a non-null `outlet_id` must reference an outlet in that same tenant, and any non-null account/session references must resolve within that tenant.
- Failed login attempts for unknown identifiers cannot be assigned to a tenant safely. They must not be inserted into this table with a guessed tenant. Route them to a separately designed platform-scoped security-event stream, with no raw login identifier or other unnecessary personal data. That platform stream is outside this schema proposal and must be designed before production abuse monitoring.
- Never record passwords, raw session tokens, cookie values, password hashes, verification secrets, full authentication request bodies, or unrestricted guest/staff text.
- Do not treat client-supplied timestamps, actor IDs, IP claims, or device claims as authoritative.
- Apply strict size and key allowlists to `details`; prefer stable fields over free-form payloads.
- Application access should be append-only: the runtime role may insert and read only what its module needs, but may not update or delete event rows. Retention/deletion must be handled by a separately authorized maintenance process.
- Outlet-specific events carry both `tenant_id` and `outlet_id`; tenant-level authentication events may have `outlet_id = NULL`. The migration must enforce that any non-null outlet belongs to the same tenant.
- Security events supplement, and do not replace, the separate tamper-evident audit ledger.

**Open:** event retention duration, partitioning strategy, exact event vocabulary, and whether login-attempt IP/device metadata is retained. Do not collect extra personal data by default.

---

## 3. Cross-table integrity and transaction rules

1. Account creation, identifier assignment, and uniqueness enforcement must be atomic. A race between two registrations must result in exactly one successful assignment of a given canonical email or phone.
2. At least one login identifier must remain present after every account update. Removing an identifier is allowed only if the other remains and the removal/change workflow has been verified.
3. Identifier replacement must not temporarily expose an unverified new identifier as an active login or recovery destination. The exact verification-token storage and recovery workflow are outside this E1 scope.
4. Account suspension/disablement must take effect on the next protected request. Session resolution joins the current account state; do not rely on a cached account status.
5. Credential changes increment `credential_version`; all existing sessions then fail the version comparison. Revocation of all sessions may also be performed in the same transaction/workflow.
6. Role or membership changes increment `authorization_version`; the resolver re-reads the current binding for every protected request.
7. Membership removal or suspension must prevent new contexts for that outlet. It must not silently remove another outlet's independent membership.
8. Shift start/end and the corresponding security/audit event must be committed consistently. E2 must define an outbox or same-transaction write strategy where cross-module audit delivery is involved.
9. The exact composite relationships are: sessions `(tenant_id, account_id)` → staff accounts; memberships `(tenant_id, outlet_id)` → outlets and `(tenant_id, account_id)` → staff accounts; shifts `(tenant_id, outlet_id, account_id)` → memberships, with shift actor references constrained to the same outlet membership. The referenced columns must be backed by matching primary/unique constraints.
10. Session tenant scope is derived by joining the account; it is not an outlet binding. Membership resolution must require an explicit outlet selector when an account has more than one active outlet and must never choose a default implicitly.
11. Tenant status is authoritative for session creation, resolution, renewal and rotation. Outlet status is authoritative for outlet selection and each new outlet-scoped context.
12. All SQL must be parameterized. Every tenant/outlet-scoped query must include verified scope in the same query, with composite foreign keys where they can enforce tenant/outlet consistency.
13. The application database role must not own the tables or have schema-alteration privileges. Migrations run under a separate deployment/migration role.

---

## 4. Indexing, privacy, and operational safeguards

- Use indexes to support exact canonical identifier lookup, token-hash lookup, active membership resolution, active-shift lookup, account-wide session revocation, and expiry cleanup.
- Avoid indexing raw or sensitive free-text metadata.
- Store only password-hash encodings; the concrete password hashing algorithm/parameters and upgrade strategy must be approved separately. The current password-verifier interface does not itself implement Argon2id.
- Store only SHA-256 hashes of high-entropy opaque session tokens. The token is generated with a cryptographically secure random source and is returned once to the browser transport.
- Session expiry values are policy inputs. Idle and absolute durations remain configurable decisions; this document does not invent values.
- Use database timestamps as timezone-aware instants. The service's millisecond timestamps must be converted consistently at the persistence adapter boundary.
- RLS remains a proposed second layer in FOUNDATION §4.2, not an implemented guarantee. E2 must not claim RLS protection until policies and negative integration tests exist.
- Backups, restore tests, encryption-at-rest configuration, key management, and production monitoring remain deployment/security work outside this schema-only batch.

---

## 5. Migration and implementation order

No migration is included in E1. After this design is reviewed and approved:

1. Confirm tenant/outlet record classification against FOUNDATION §4.1 and design the dedicated identity-bootstrap repository operations described in §1.3.
2. Inspect the actual tenant/outlet registry schema and define exact composite foreign keys. Do not guess table or key names.
3. Decide UUID generation ownership, PostgreSQL enum-versus-CHECK convention, migration tooling, and database roles.
4. Plan duplicate-identifier detection and a safe remediation process before creating global unique indexes.
5. Create the migration in a separately approved E1-implementation batch.
6. Implement PostgreSQL adapters in a separate E2 batch, including atomic conditional `touch` and transactional `rotate`.
7. Run integration tests against a real PostgreSQL instance, including concurrent duplicate registration, renewal/rotation races, expiry, revocation, credential-version invalidation, membership changes, and cross-tenant/outlet negative cases.

---

## 6. Explicitly out of scope

- SQL migration or schema execution.
- PostgreSQL driver, query builder, ORM, or dependency selection.
- Production password hashing implementation or password reset/verification-token flows.
- HTTP framework wiring, cookie middleware, CSRF implementation, or login rate limiting.
- Manager roster UI or the AI Staff Identity & Roster Monitor.
- Cross-tenant staff membership and cross-tenant staff login (not supported in the MVP).
- Tamper-evident audit-ledger implementation.
- Production deployment, secrets, backups, RLS enablement, and operational monitoring.

**E1 deliverable:** a reviewable schema proposal only. It is not evidence that PostgreSQL persistence or production authentication has been implemented.
