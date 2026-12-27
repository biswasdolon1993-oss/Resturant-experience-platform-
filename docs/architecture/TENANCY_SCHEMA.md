# Tenant and Outlet Registry Schema — E1-A

Status: Proposed design for review. This document does not create a database migration, database tables, application code, or production guarantees.

Related architecture: `FOUNDATION.md` §4.1 and `MODULES.md` tenancy module. Related identity design: `STAFF_IDENTITY_SCHEMA.md`.

## 1. Purpose and boundaries

The registry establishes the authoritative identity of a hospitality business (tenant) and its operating locations (outlets). It is the parent relational boundary for tenant-owned and outlet-scoped records.

- A tenant represents one hospitality business or operating company.
- An outlet represents one restaurant, cafe, hotel property, or other operating location belonging to exactly one tenant.
- One tenant may own multiple outlets.
- An outlet identifier is meaningful only together with its tenant identifier. Repository queries and foreign keys must not rely on `outlet_id` alone.
- The registry contains business identity and lifecycle metadata only. It is not a general store for menus, orders, staff, guest data, or analytics.
- The global tenant registry is the narrowly defined exception already described in `FOUNDATION.md`: it may be read without an existing tenant/outlet context only for tenant resolution and provisioning. That exception must not become a general tenant-data access path.

No production table names, key names, or migration conventions currently exist in the repository. The names and columns below are proposals, not descriptions of existing infrastructure.

## 2. Proposed entity model

Two tables are proposed for the registry.

### 2.1 `tenants` — global tenant registry

| Column | Proposed type | Required | Meaning |
|---|---|---:|---|
| `tenant_id` | UUID | Yes | Stable primary identifier for the hospitality business. |
| `display_name` | VARCHAR(200) | Yes | Business name shown in platform-managed contexts. |
| `status` | TEXT / constrained enum | Yes | Proposed values: `ACTIVE`, `SUSPENDED`, `DISABLED`. |
| `created_at` | TIMESTAMPTZ | Yes | Server/database-generated creation instant. |
| `updated_at` | TIMESTAMPTZ | Yes | Updated on an authorized registry change. |

Proposed constraints:

- Primary key: `tenant_id`.
- `display_name` must contain non-whitespace text after application validation.
- `status` must be one of the defined values.
- Do not add a public slug, domain, tax identifier, billing profile, or contact details until their uniqueness, privacy, and lifecycle requirements are separately designed.
- Tenant rows are not hard-deleted through normal application workflows. Suspension/disablement is represented by status; deletion and retention policy remain open.

Access boundary:

- Tenant creation/provisioning is a platform-operator workflow with the narrowly scoped `tenant:provision` permission.
- Staff authentication may resolve a tenant only through the authenticated staff account's authoritative tenant relationship. A client-supplied tenant identifier is never accepted as proof of tenant membership.
- Tenant status must be checked before issuing a staff session and again during every protected-request/session validation, including atomic idle renewal and rotation, so suspension or disablement takes effect without waiting for a cached status to expire.
- The account-wide staff session is created before outlet selection and is scoped to the tenant derived from the matched staff account. The session repository must join the authoritative account and tenant rows; it must not accept a tenant ID from the browser.
- Outlet status is checked when the account discovers/selects an outlet and whenever a new outlet-scoped request context is resolved. A suspended or closed outlet cannot be selected for new operational work.
- Tenant-wide settings and business data are not made globally readable merely because the registry row is global.

### 2.2 `outlets` — tenant-owned outlet registry

| Column | Proposed type | Required | Meaning |
|---|---|---:|---|
| `tenant_id` | UUID | Yes | Owning tenant. |
| `outlet_id` | UUID | Yes | Stable identifier within the tenant. |
| `display_name` | VARCHAR(200) | Yes | Outlet name. |
| `status` | TEXT / constrained enum | Yes | Proposed values: `ACTIVE`, `SUSPENDED`, `CLOSED`. |
| `created_at` | TIMESTAMPTZ | Yes | Server/database-generated creation instant. |
| `updated_at` | TIMESTAMPTZ | Yes | Updated on an authorized outlet-registry change. |

Proposed constraints:

- Primary key: `(tenant_id, outlet_id)`.
- Foreign key: `tenant_id` references `tenants(tenant_id)`.
- Do not require `outlet_id` to be globally unique. Every query, relationship, and external reference must carry the tenant scope as well.
- Outlet status must be one of the defined values.
- Normal application workflows must not hard-delete an outlet that owns operational history. Closing or suspending an outlet prevents new operational activity while preserving historical records; exact lifecycle behavior requires a separate policy.
- An outlet's tenant ownership is immutable after creation. Moving an outlet between tenants is not an ordinary update and is not supported by this MVP design.

An outlet row contains registry identity only. Outlet settings, floor layouts, menus, service units, orders, and other operational records remain owned by their respective modules and carry both `tenant_id` and `outlet_id`.

## 3. Relational integrity for dependent modules

All outlet-scoped tables must reference the composite outlet key:

```sql
FOREIGN KEY (tenant_id, outlet_id)
  REFERENCES outlets (tenant_id, outlet_id)
```

Tenant-owned tables that do not have outlet scope reference `tenants(tenant_id)` directly. Outlet-scoped tables should also use composite foreign keys for relationships between records whenever that prevents cross-tenant or cross-outlet references.

For staff identity, the intended relationships are:

- `staff_accounts(tenant_id)` → `tenants(tenant_id)`.
- `staff_outlet_memberships(tenant_id, outlet_id)` → `outlets(tenant_id, outlet_id)`.
- `staff_outlet_memberships(tenant_id, account_id)` → `staff_accounts(tenant_id, account_id)`.
- `staff_sessions` reference the authoritative staff account. Their tenant scope is derived from that account; it is not supplied by the browser.
- `staff_shifts` reference the same tenant/outlet/account membership so a shift cannot be attached to an outlet where the account has no membership.

The exact staff foreign-key column order and referenced constraints must be reconciled with `STAFF_IDENTITY_SCHEMA.md` before writing migrations. No dependent table may use a foreign key on `outlet_id` alone.

## 4. Tenant and outlet lifecycle rules

These are proposed safeguards; exact manager-facing workflows remain to be designed.

1. A tenant is provisioned through the platform provisioning workflow. A tenant must exist before its first outlet or staff account is created.
2. An outlet is created under one existing tenant. The server derives and persists its `tenant_id`; the client cannot move it to another tenant.
3. Staff accounts are tenant-owned. The MVP allows one account to belong to one tenant only, while permitting memberships at multiple outlets within that tenant.
4. Outlet membership creation requires the outlet to be active and to belong to the staff account's tenant.
5. A suspended/disabled tenant blocks new staff login, account-wide session creation, session resolution, idle renewal, rotation, and protected business operations for that tenant. These checks use current authoritative database state, not a stale cache.
6. A suspended/closed outlet cannot be newly selected for operational work or used to create a new outlet-scoped request context. Historical records remain available only through separately authorized historical/reporting operations.
7. A status change must be re-read from authoritative storage for protected requests. Do not rely on a long-lived cache to preserve access after suspension.
8. Registry changes that affect access must produce appropriate identity-security and audit events. Event transaction/outbox behavior is defined in the identity/audit implementation design, not by this registry proposal.

## 5. Query and isolation requirements

- Global registry lookup is limited to tenant resolution and provisioning.
- Every ordinary tenant-business repository operation receives verified `tenantId` and `outletId`.
- Outlet-scoped SQL constrains both `tenant_id` and `outlet_id` in the same query.
- Tenant-wide operations are explicit identity/tenant-level operations that still receive verified tenant context and verify any required outlet relationship. They are not implemented by omitting tenant filters from general-purpose repositories.
- The outlet-selection value supplied by a browser is only a selector. The server verifies it against the authenticated account's active membership within the session tenant and derives the authoritative `tenantId`, `outletId`, role, authorization version, and permissions from those rows.
- The pre-outlet identity-bootstrap path is limited to exact canonical staff-identifier lookup, credential verification, account-wide session creation/verification, and discovery of that account's own active outlet memberships. It must return no menu, order, guest, staff-roster, analytics, or other outlet business data. The global unique identifier index is not a general unscoped staff repository.
- An absent, unknown, suspended, or cross-tenant outlet selection is denied. The server must not guess a default outlet. No outlet-scoped `StaffContext` may be created until an explicit selector has been verified.
- All SQL is parameterized. Database constraints are a second integrity boundary, not a substitute for service authorization.
- RLS remains proposed in `FOUNDATION.md`; this design does not claim RLS is configured or effective.

## 6. Indexes proposed

- `tenants`: primary-key index on `tenant_id`.
- `outlets`: primary-key index on `(tenant_id, outlet_id)`.
- `outlets`: optional lookup index on `(tenant_id, status, display_name)` for authorized outlet discovery and management.
- Do not add global indexes for outlet names or identifiers without a concrete lookup requirement.
- Any additional index must correspond to a known query pattern and be validated against real query plans once the repository and adapter exist.

## 7. Decisions still required before migration

The following must not be silently guessed during implementation:

1. UUID generation ownership: application-generated UUIDs or PostgreSQL-generated UUIDs.
2. Migration tool and migration file naming/ordering convention.
3. PostgreSQL enum versus `CHECK` constraints for lifecycle status.
4. Whether tenant and outlet display names need case-insensitive uniqueness within a defined scope. No such uniqueness is assumed here.
5. Whether a tenant needs a stable human-readable code or verified domain for tenant discovery. Neither is required by this proposal.
6. Exact status-transition permissions and whether outlet closure is reversible.
7. Whether outlet timezone and default currency belong in the outlet registry or a separate settings module. They are intentionally omitted pending product rules.
8. Database roles, ownership, grants, and migration-only privileges.
9. Whether the current staff schema's global `account_id` unique constraint and tenant-scoped composite key are retained exactly as proposed.
10. The final FK definitions after inspecting all dependent module schemas.
11. The dedicated identity-bootstrap database queries and the separate platform-scoped event path for unknown-identifier login failures.

## 8. Implementation gate

This proposal is not migration approval. Before creating SQL:

1. Review and approve this registry model.
2. Reconcile `STAFF_IDENTITY_SCHEMA.md` against the proposed tenant/outlet keys.
3. Inspect the complete set of dependent table designs and verify composite references.
4. Resolve the migration conventions and database privilege decisions in §7.
5. Request explicit approval for a narrowly scoped migration batch.

No PostgreSQL driver, query builder, migration dependency, SQL file, application code, or database instance is introduced by this E1-A design document.
