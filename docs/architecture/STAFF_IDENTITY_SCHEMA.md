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

Global uniqueness is an identifier rule. It does **not** decide whether an account may belong to more than one tenant.

### 1.2 Existing authorization invariants

- The backend derives tenant, outlet, role, and permissions from authoritative records. Client-supplied role, tenant, outlet, or permission values are never authoritative.
- Staff permissions are derived from the canonical role-to-permission mapping in `shared-kernel/permissions.ts`; do not persist a second editable permissions list in the membership row.
- A staff account's current status and credential version are checked when resolving a session.
- The active outlet membership and its current role/authorization version are re-read for every protected request.
- An active shift is not required to authenticate. Operations declare their own active-shift requirement.
- Tenant/outlet resource checks remain mandatory after role permission checks.
- AI agents receive no staff accounts, sessions, roles, or permissions of their own.

### 1.3 Tenant boundary that must be reconciled

The current Foundation says a staff account belongs to a tenant, while O-32 leaves cross-tenant login/membership open. This proposal therefore models an account as tenant-owned and allows multiple outlet memberships **within that tenant**. It does not silently enable cross-tenant membership.

There is also a bootstrap question: a staff member can authenticate before selecting an outlet, but the current Foundation says tenant-business repository operations require verified `tenantId` and `outletId`. An account-level session lookup may occur before an outlet is selected. Before E2, the architecture must explicitly define this narrow identity-bootstrap operation and its tenant-scoping guarantees, or change the login flow to select a verified outlet before session creation. Do not weaken the general tenant/outlet invariant to solve this implicitly.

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

- Primary key: `(tenant_id, account_id)`; also expose a unique `account_id` if globally unique UUID lookup is needed by current contracts.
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

Every session resolution must join the current account row and require: account status `ACTIVE`; session not revoked; session credential version equals the current account credential version; current time before both expiry timestamps. Idle renewal must be one atomic conditional database operation that repeats these predicates and caps idle expiry at absolute expiry.

Rotation must be one database transaction: lock and revalidate the old session and current account; require the expected old expiry values and a still-valid session; revoke the old token and insert the replacement; roll back both changes if either step fails. Concurrent rotations must not produce two valid replacements.

**Open:** whether sessions are account-wide within a tenant or bound to a selected outlet. The current service contract creates a session from `accountId` and `credentialVersion` only. If sessions become outlet-bound, the authentication service contract and login flow must be changed before E2. This decision must also resolve the identity-bootstrap tenant/outlet question in §1.3.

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

**Open:** whether a single account may hold memberships in multiple tenants (O-32). This schema proposal does not authorize that behavior.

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
- Composite foreign key to the staff outlet membership.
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
9. All SQL must be parameterized. Every tenant/outlet-scoped query must include verified scope in the same query, with composite foreign keys where they can enforce tenant/outlet consistency.
10. The application database role must not own the tables or have schema-alteration privileges. Migrations run under a separate deployment/migration role.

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

1. Resolve the open decisions in §1.3 and §2.2, and confirm tenant/outlet record classification against FOUNDATION §4.1.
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
- Cross-tenant staff membership approval.
- Tamper-evident audit-ledger implementation.
- Production deployment, secrets, backups, RLS enablement, and operational monitoring.

**E1 deliverable:** a reviewable schema proposal only. It is not evidence that PostgreSQL persistence or production authentication has been implemented.
