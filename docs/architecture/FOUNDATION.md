# Restaurant Experience Platform — Foundation

Status: Draft for Batch 1. Decision status tags used throughout:

- **[Decided]** — fixed by the project brief; change only with a recorded decision.
- **[Proposed]** — recommended default; accept or amend before implementation depends on it.
- **[Open]** — not yet decided; no implementation may assume a choice.

---

## 1. Product and system overview

### 1.1 Purpose

The Restaurant Experience & Operations Platform lets a restaurant take orders from guests through a browser opened by scanning a QR code at the table, coordinates those orders with the kitchen, and supports waiters and owners with live status, assistance requests and operational recommendations. AI features assist these workflows; they never own the workflows.

### 1.2 Capability areas

| Area | Summary |
|---|---|
| QR ordering | Guests open a table-specific web page by scanning a QR code and place orders without installing an app. |
| Food customization | Structured choices per item: portion, spice level, add-ons and free-text instructions. |
| Order accuracy and kitchen coordination | Orders become kitchen tickets with an immutable snapshot of what was ordered and customized. |
| Live preparation status | Guests and staff see status changes (received, in preparation, ready, served) as they happen. |
| Assistance requests | Guests request a waiter, water, bill or help; requests are tracked to completion. |
| Waiter task recommendations | The system proposes tasks for waiters. A waiter accepts or dismisses a recommendation. An accepted task is then confirmed and completed as separate actions. |
| Entertainment | Mini-games for guests while they wait. They have no effect on orders or money. |
| Live floor map | **[Decided]** A graphical floor plan of the dining area with one tile per table, showing a backend-derived display status, table inspection for waiters within their assigned sections, and AI-assisted suggestions of which table to attend next. Display statuses: assistance requiring attention (red), order pending service (yellow), food served (green), guest session active with no order (grey, labelled as such, with a session marker), and no active session (grey, labelled as such, without that marker). The two grey states have different labels and a non-colour cue; exact visual treatment is a client design choice (`MODULES.md` §6.9). Green means food has been served. It does not establish that guests are eating. Table status reflects active guest sessions and unresolved assistance requests, which can remain after a session ends (`MODULES.md` §6.5 and §6.9). Confirmed physical occupancy is not shown. **[Decided]:** status precedence (assistance, pending service, food served, active session with no order, no active session); normalized 0–10000 layout geometry (O-35); many-to-many waiter-to-section assignment (O-36); read-time status derivation from owner-module read ports under one repeatable-read, read-only snapshot (O-39); and a sanitized assistance summary that excludes free text and guest identity. **[Open]:** waiting duration (O-33), confirmed physical occupancy (O-34), change-log count and retention (O-40), full assistance-request detail access (O-43), and assistance handling when a session ends (O-42). **[Proposed]:** recommendation kinds and acceptance rules (O-41), pending owner confirmation. See `MODULES.md` §6.9–§6.11. |
| Owner and staff dashboards | Role-scoped views for owners, managers, kitchen and floor staff. |

### 1.3 Actors

- **Guest** — anonymous, service-unit-bound session. The restaurant MVP uses a table service unit; no account is required (see Open Decision O-1).
- **Waiter** — floor staff, scoped to one tenant and one outlet, and to their assigned sections on that outlet's floor map.
- **Kitchen staff** — sees tickets for their station(s); updates preparation status.
- **Restaurant manager** — manages menu, tables, dining-area layout, section assignments and staff in their restaurant; cancels tickets and orders; can disable AI features; sees operational dashboards and the full floor map.
- **Restaurant owner** — as manager, plus restaurant-level configuration, reporting, enabling AI features and setting restaurant-level AI limits.
- **Platform operator** — operates the deployment; has no access to tenant business data by default (see Open Decision O-2).

### 1.4 Out of scope for the MVP [Decided]

- Real payment processing. Bills may be displayed; nothing is charged.
- Paid third-party APIs or cloud-managed AI or infrastructure services.
- Native mobile applications. Guest and staff experiences are browser-based.

### 1.5 Manager-first AI philosophy [Decided]

The platform exists to make restaurant managers and their staff more effective. It must support managers rather than pressure them. This principle governs product behavior, notification design, AI suggestions and any commercial feature. It is permanent, and it overrides any feature request that conflicts with it.

- **No aggressive commercial pressure.** Operational screens contain no subscription or upgrade promotions, no countdowns and no interruptions that block work. Any future commercial feature lives in a dedicated, non-intrusive location and never sits in the path of an operational task.
- **No unnecessary notifications.** Notifications are sent only for conditions that need a human action now, such as an unacknowledged assistance request, a failed kitchen delivery or a ticket delayed past a threshold (thresholds: O-20). Managers can configure each notification type. Repeated conditions are grouped, not repeated.
- **Proactive, actionable recommendations.** A recommendation states its reason, the data it is based on and one concrete action the manager or waiter can take. Every recommendation can be dismissed, and a dismissed condition is not presented again unless its state changes.
- **Honest communication and transparent uncertainty.** AI output says when it is uncertain, shows the age of the data it used where relevant, and returns "no suggestion" rather than a guess. AI output is never presented as established fact or as an instruction from authority.
- **Respectful disagreement.** When a proposed management decision could harm operations or guests, for example cancelling a line already in preparation, disabling a kitchen station during service or removing an allergy note, the system states the concern plainly, explains the likely consequence and requires explicit acknowledgement before continuing. It does not silently block the manager. It refuses only where a safety invariant or a permission rule forbids the action, and then it explains why.
- **Manager control over consequential actions.** No AI component changes prices, menu items, orders, ticket or task states, roles or permissions. Consequential changes are made only by a person with the required permission, after confirmation. A manager can disable any AI feature for their restaurant.
- **No essential feature behind paid AI.** Ordering, kitchen coordination, live status, assistance requests, waiter tasks, staff management and dashboards work fully without AI. AI features are optional aids. No essential operational capability is locked behind an AI tier or any paid service.

---

## 2. Technology decisions and rationale

| Concern | Decision | Status | Rationale |
|---|---|---|---|
| Web UI | Next.js, React, TypeScript | [Decided] | Single language across the web surfaces; server rendering suits the guest QR page. |
| Styling | Tailwind CSS | [Decided] | Brief requirement; keeps styling co-located and consistent. |
| Backend | Node.js and TypeScript | [Decided] | Single language across the stack; shares types with the UI. |
| Backend HTTP framework | To be chosen | [Open] O-3 | Candidate criteria: TypeScript-first, schema-validation integration, low overhead. |
| Persistence | PostgreSQL | [Decided] | Relational integrity for orders, money-like totals and tenant-scoped data; self-hostable without paid services. |
| Data access | Query builder or typed client; not decided | [Open] O-4 | Must support parameterized queries only and migrations. |
| Validation | Zod | [Decided] | Brief requirement. Used at every trust boundary: HTTP input, AI outputs, event payloads, configuration. |
| AI | Replaceable adapters; mock or rule-based implementations first | [Decided] | No paid APIs; essential ordering must not depend on AI. |
| Realtime updates | Server-Sent Events or WebSocket | [Open] O-5 | Both are free to run. Recommendation: SSE for one-directional status fan-out; decide before Batch with live status. |
| Monorepo layout | Single repository, modular monolith | [Proposed] | Keeps module boundaries enforceable by tooling without service-deployment overhead. Tooling choice is open (O-6). |
| Tests | Unit and integration tests; framework not chosen | [Open] O-6 | Must run without paid services and without external network. |

### 2.1 Why a modular monolith

- The domain is tightly coupled at the ordering boundary (order, ticket, status, waiter task). Splitting it into services now would add distributed consistency problems without a corresponding benefit.
- Modules are still separated by explicit interfaces, so a module can be extracted later if load or ownership requires it.
- One deployable and one database simplify the least-privilege and tenant-isolation model in the MVP.

### 2.2 Why no paid or cloud services

Everything required (runtime, database, realtime, AI mock logic, testing) must run on a developer machine or a self-hosted server. Any future managed service must be introduced through an adapter boundary and recorded as a decision.

---

## 3. High-level architecture

### 3.1 Runtime components

```
 Guest browser ──┐                          ┌── Owner / manager browser
 (QR table page) │                          │   (dashboards, menu, tables)
                 │                          │
 Waiter browser ─┤                          ├─ Kitchen display browser
                 ▼                          ▼
        ┌──────────────────────────────────────────────┐
        │  Web applications (Next.js, React, Tailwind)  │
        │   - guest app   - staff app                   │
        └───────────────────────┬──────────────────────┘
                                │ HTTPS (JSON, Zod-validated)
                                │ + realtime channel (see O-5)
        ┌───────────────────────▼──────────────────────┐
        │  Backend (Node.js + TypeScript)              │
        │                                              │
        │  API layer  →  Application services          │
        │                 (operational backend)        │
        │                       │                      │
        │          ┌────────────┴───────────┐          │
        │          │  AI gateway             │          │
        │          │  (Central AI Manager +  │          │
        │          │   4 specialist agents,  │          │
        │          │   replaceable adapters) │          │
        │          └────────────────────────┘          │
        │  In-process domain event bus                  │
        └───────────────────────┬──────────────────────┘
                                │ parameterized SQL
        ┌───────────────────────▼──────────────────────┐
        │  PostgreSQL (single database, tenant_id on   │
        │  every tenant-owned row)                     │
        └──────────────────────────────────────────────┘
```

**Tenancy invariant.** Every tenant-owned record carries `tenant_id`. Records that are not tenant-owned are listed as explicit exceptions in §4.1. A new table must be classified before it is created.

### 3.2 Principles

1. **Operational backend is authoritative.** Orders, prices, tickets, statuses, tasks and permissions are computed and enforced by deterministic backend code. [Decided]
2. **AI proposes; the backend decides.** AI components return suggestions. The backend validates each suggestion against current state and rules before any state change. [Decided]
3. **Essential paths do not depend on AI.** Browsing the menu, placing an order with customizations, sending a kitchen ticket, updating status, and requesting assistance all work with every AI component disabled or failing. [Decided]
4. **Modules communicate through declared interfaces and events**, never by reading each other's tables. See `MODULES.md`.
5. **Each deployment serves one logical system.** Tenants are isolated by data scoping, not by separate deployments (O-7 covers whether a future per-tenant deployment is supported).

### 3.3 Application surfaces

| Surface | Users | Authentication | Notes |
|---|---|---|---|
| Guest app | Guests | Service-unit session token (issued on QR scan; `TABLE` in the restaurant MVP) | Read-only menu for other service units; can act only on its own service-unit session. |
| Staff app | Waiters, kitchen, managers, owners | Staff login with role | Role determines visible screens and actions. Includes the live floor map: waiters see their assigned sections, managers and owners see all sections. |
| Kitchen display | Kitchen staff | Staff login bound to a station | Same staff app, restricted view. |
| Platform admin | Platform operator | Separate operator login (O-2) | Minimal scope: tenant provisioning. |

---

## 4. Security, privacy and tenant isolation

### 4.1 Tenancy model [Decided]

- A **tenant** is the hospitality business or operating company. An **outlet** is a restaurant, cafe, hotel property or other operating location belonging to that tenant.
- Tenant-owned records carry `tenant_id`. Outlet-scoped operational records carry both `tenant_id` and `outlet_id`; `outlet_id` is never treated as globally unique or trusted without its tenant.
- Every ordinary tenant-business repository operation requires a verified `tenantId` and `outletId` context. Outlet-scoped SQL reads and writes constrain both columns in the same query. Tenant-wide records use an explicitly authorized tenant-level operation that still receives both values and verifies that the outlet belongs to the tenant; there is no unscoped tenant fallback. The only pre-outlet exception is the dedicated identity-bootstrap path in `identity`, limited to canonical staff-identifier lookup, credential/session establishment, and discovery/selection of that account's own active outlet memberships. It derives the account and tenant from authoritative records, returns no outlet business data, and is not a general tenant-wide repository API.
- `tenant_id` and `outlet_id` are derived only from the authenticated staff binding, verified guest service-unit session, or explicitly scoped system workflow. They are never accepted from request bodies, query strings or client-side state as the source of truth.
- Cross-tenant and cross-outlet reads and writes are forbidden at the service layer. Repository APIs require scope as a parameter; resource IDs alone never establish authority.
- **Record classification.** Every persisted record has exactly one ownership class, and no record may be created without one. The classes are mutually exclusive. Outlet scope is a subtype of tenant ownership, not a separate class:
  - *Tenant-owned* — carries `tenant_id`. This covers tenant configuration and the tenant registry's business identity. Access to tenant-wide records still requires a verified tenant/outlet request context and an explicitly authorized tenant-level operation.
  - *Outlet-scoped subtype of tenant-owned* — carries both `tenant_id` and `outlet_id`. This covers outlet staff bindings, service units, floor layouts, assignments and version counters, floor display projections and change-log entries, service-unit sessions and token records, menus and options, orders, lines and snapshots, tickets, assistance requests, waiter tasks and recommendation records, game sessions, outbox rows, processed-event records, and outlet audit records. It is governed by every tenant-owned rule. It is not a fifth class.
  - *Global registry* — the tenant registry itself: one row per hospitality business with identifier, name, status and creation time. It holds no restaurant business data. It is the only globally readable record class, and only for tenant resolution and provisioning. The narrowly scoped identity-bootstrap operation may look up one staff account by an exact canonical, globally unique login identifier before tenant selection; the staff account remains tenant-owned and this operation may return only the minimum identity/credential fields required to authenticate that account.
  - *Platform-scoped* — platform operator accounts, and an operator audit stream that records operator actions such as tenant provisioning. It carries no tenant business data.
  - *Deployment configuration* — settings that are not stored per tenant, such as signing keys and deployment-wide limits. Tenant APIs cannot read them.
- **Exceptions cannot bypass isolation.** Global-registry and platform-scoped records never contain tenant business data, and no platform-operator read joins them to tenant business data. The identity-bootstrap exception is a narrowly defined identity operation, not general access to tenant-owned staff or business records. Tenant business data is readable only with that tenant's context, including for platform operators (O-2).
- **Staff identity and outlet binding are distinct.** A staff account belongs to exactly one tenant in the MVP; it may hold active memberships at multiple outlets within that tenant, with an outlet-specific role at each. Cross-tenant staff membership and cross-tenant staff login are not supported (O-32 is decided: No). Login and session establishment occur before outlet selection through the dedicated identity-bootstrap path. The server must not guess a default outlet: an authenticated user explicitly selects one active membership before an outlet-scoped `StaffContext` is created.
- **Classification is part of design.** A new table or record type is classified in these documents before it is created. Unclassified records are not permitted.

### 4.2 Defense in depth [Proposed]

- Application-layer scoping is mandatory.
- PostgreSQL row-level security (RLS) keyed on session-scoped tenant and outlet settings is proposed as a second layer (O-9). If adopted, it must be tested with negative cases (wrong tenant or outlet returns zero rows).

### 4.3 Least privilege and roles

- Authorization is role-based per outlet, expressed as explicit permission names (for example `order:read:floor`, `ticket:status:update:station`, `task:confirm`). The complete list and the holder of each permission are in `MODULES.md` §5.2. Each permission name is defined once in `shared-kernel`.
- Each route and each command declares its required permissions. Absence of a declaration denies access.
- Staff roles are granted the minimum permissions needed for their function. Kitchen staff cannot read payment-like totals or manage staff. Waiters cannot change the menu.
- AI components hold **no credentials and no direct database access**. They receive only the read-only context that the backend assembles for a specific request, and their proposals are executed under the requesting user's permissions — never more.
- The staff role hierarchy, the manager and owner boundary, and the meaning of `staff:manage:staff`, `staff:manage:managers` and `role:grant:owner` are defined in `MODULES.md` §5.4.
- Consequential actions are held only by managers and owners: ticket cancellation (`ticket:cancel`), dining-area layout and section assignment (`floor:layout:write`, `floor:assignment:write`), and AI feature settings (`ai:feature:disable`, `ai:feature:enable`, `ai:limits:write`). Kitchen staff cannot cancel tickets. See `MODULES.md` §5.2.
- **AI settings authority.** Managers hold `ai:feature:disable` and may switch off any AI feature. Owners hold `ai:feature:enable` and `ai:limits:write`, so only owners may enable an AI feature or set restaurant-level AI limits. No AI component can change either. Deployment-wide AI ceilings are governed by **[Open] O-31**. A restaurant limit may restrict a ceiling but never widen it (`MODULES.md` §4.8).

### 4.4 Guest sessions and QR tokens

- Each service unit has a QR link containing a signed, opaque service-unit token. In the restaurant MVP, the service unit is a `TABLE`; future supported kinds include `ROOM` and `LOUNGE`. The token resolves to one service unit inside one tenant and outlet; it grants no staff capability.
- Scanning starts or resumes a **service-unit session**. The guest receives a short-lived session credential scoped to that session, service unit, tenant and outlet only.
- A guest session can read and modify only its own service-unit session's orders and requests.
- **Token guessing.** Tokens are random values with a minimum entropy and a verifiable signature, checked before any lookup. Resolution attempts are rate-limited per client and per token. Unknown, malformed, invalid and rotated tokens all return the same generic error. Logs record counts, never token values. The minimum entropy and rate-limit thresholds are **[Open] O-27**.
- **Leaked or rotated tokens.** A manager can rotate a service unit's token and can end any service-unit session immediately. Rotation stops new sessions from using the old token. Ending a session revokes its guest credential at once. Its orders remain in the outlet's records, but the guest can no longer modify or request anything through it. Whether existing sessions also end automatically on rotation is part of **O-10**.
- **Unauthorized service-unit access.** A guest credential is bound to exactly one service-unit session, service unit, tenant and outlet. It is a distinct credential type from staff credentials, and neither can be presented as the other. The public menu contains no order, request or guest data.
- **Session isolation.** Every guest read or write of orders, requests or game data is filtered by the service-unit session and its tenant/outlet scope in the credential. A resource identifier that belongs to another session returns "not found", the same answer as for a nonexistent resource.
- **Repeated assistance requests.** A new request of a type that is already open for the same table session is collapsed into the existing request and creates no new task. Numeric limits and the duplicate window are **[Open] O-28** (see `MODULES.md` §8).
- Token lifetimes, guest credential lifetimes, signing-key management and the rotation procedure: **[Open] O-10**.

### 4.5 Authentication

- Staff authenticate with a password-based login in the MVP. Password hashing uses a modern memory-hard algorithm; the exact algorithm is an implementation decision to be recorded when chosen.
- Session tokens are stored server-side or as signed, expiring, revocable credentials. Choice: **[Open] O-11**.
- Multi-factor authentication is not in the MVP. It is an open requirement for owner and platform-operator accounts (O-12).
- **Current-role verification.** Each protected request re-resolves the staff account's status and role binding from stored records. Cached authority is not used for protected commands. Demotion or deactivation takes effect on the next protected command (`MODULES.md` §5.6).

### 4.6 Input handling

- Every HTTP body, query parameter, AI output and event payload is parsed with a Zod schema before use. Unknown fields are rejected or stripped explicitly, never passed through.
- All database access is parameterized. Dynamic identifiers (column or table names) are never built from input.
- Customer free-text instructions (special requests) are length-limited, stored as plain text, and rendered with output escaping. They are never interpreted as code, markup or prompts for AI components without an explicit safety step (see `MODULES.md` §4.6).

### 4.7 Privacy

- **Data minimization:** the MVP collects no guest identity by default. Table and order data is retained only for the operational need (see O-1 and O-13 on retention).
- Staff personal data is limited to name, login and role.
- Logs must not contain passwords, session credentials, table tokens, or full free-text instructions. Identifiers in logs are internal IDs.
- Analytics (if any) is aggregated and does not include guest-level identifiers in the MVP.
- External AI providers are not used. Any future external AI use requires a data-sharing decision (O-14) and must receive only the minimum data needed.

### 4.8 Money and pricing integrity [Decided]

- Prices are computed by the backend from the menu and the customization rules at the time of the order.
- The client may display prices but never supplies a price the backend trusts.
- Each order line stores an immutable snapshot of name, price, selected options and quantity. Later menu edits do not change past orders.
- No payment is taken. Any displayed total is informational.

### 4.9 Transport and operations

- All traffic uses HTTPS in any non-local deployment.
- Errors returned to clients contain a stable error code and a safe message, never stack traces or internal identifiers.
- Audit records for staff actions that change operational state (status changes, task confirmations, menu edits, role changes) are kept with actor, tenant, time and action.

---

## 5. Development principles

1. **Read before changing.** Modules are added to the existing structure; nothing is re-architected without a recorded decision.
2. **Explicit over implicit.** Contracts, permissions and state transitions are written down and tested, not inferred.
3. **Mark unknowns.** An unresolved requirement is recorded as Open in these documents and surfaced to the owner. It is not silently filled with an assumed behavior.
4. **Small, verifiable batches.** Work proceeds in batches with a clear scope and a verification step.
5. **No speculative features.** Do not build for futures that are not in the brief. Extension points exist where the brief names an extension (AI adapters, dashboards, entertainment).
6. **Tests protect the invariants:** tenant isolation, order-price integrity, state transitions, permission denial, AI-disabled operation.
7. **Independence from prior projects.** No code, configuration or assets are reused from earlier projects, including NEXORA.

---

## 6. Future extensibility

These are extension points, not commitments:

- **AI adapters:** each agent is accessed through an interface. Mock or rule-based implementations are replaced by model-backed ones without changing callers.
- **Realtime transport:** isolated behind an interface so SSE, WebSocket or polling can be swapped (O-5).
- **Payments:** the order and total model is designed so a payment module can attach later, but no payment entity exists in the MVP.
- **Multi-outlet and hospitality expansion:** the tenant/outlet hierarchy is part of the foundation. From Phase 2, restaurant tables are represented through the shared `ServiceUnit` model; the initial kind is `TABLE`, with `ROOM` and `LOUNGE` reserved for later hospitality workflows.
- **Deployment units:** module boundaries are kept so a module can be extracted into its own deployable if required.
- **Localization:** user-facing text is kept out of logic, but no localization framework is chosen (O-15).

---

## 7. Open decisions

| ID | Question | Recommendation | Blocks |
|---|---|---|---|
| O-1 | Must guests have accounts or can they stay anonymous? | Anonymous, table-bound sessions in the MVP. | Guest session design, loyalty features. |
| O-2 | Does a platform operator role exist in the MVP, and what can it see? | Tenant provisioning only; no tenant business data. | Platform admin scope. |
| O-3 | Backend HTTP framework. | Choose on TypeScript support and schema-validation fit. | Backend skeleton. |
| O-4 | Data access layer (query builder, typed client, ORM). | Parameterized query builder with explicit migrations. | Persistence module. |
| O-5 | Realtime transport for live status and waiter tasks. | SSE for server-to-client updates. | Live status batch. |
| O-6 | Monorepo tooling and test framework. | Workspace-based package manager; test runner TBD. | Any package.json. |
| O-7 | Is per-tenant deployment ever required? | Not in the MVP. | Deployment model. |
| O-8 | How much multi-outlet management is included in the MVP? | Model tenant and outlet scope from the beginning; defer multi-outlet administration UI and cross-outlet reporting until a later phase. | Schema and management UI. |
| O-9 | Adopt PostgreSQL row-level security as a second layer? | Yes, with negative tests. | Persistence setup. |
| O-10 | Table token and guest session lifetimes; signing-key rotation. | Decide during guest-session batch. | QR flow. |
| O-11 | Staff session mechanism (server-side session vs signed token). | Server-side revocable sessions. | Auth module. |
| O-12 | MFA for owner and platform accounts. | Later; record as requirement. | Owner account security. |
| O-13 | Retention periods for orders, requests and audit logs. | Not defined; must be set before production use. | Data lifecycle. |
| O-14 | Data-sharing policy for any future external AI provider. | Not applicable until a provider is introduced. | Adapter implementations. |
| O-15 | Localization requirements. | English only in the MVP. | UI text structure. |
| O-16 | Currency and tax display rules. | Single currency per tenant; no tax engine in the MVP. | Pricing display. |
| O-17 | Password hashing algorithm and policy. | Memory-hard algorithm with standard parameters. | Auth. |
| O-27 | Minimum token entropy, signature algorithm and rate-limit thresholds for table-token resolution. | Set during the guest-session batch; no values are assumed here. | QR flow (§4.4). |
| O-31 | Whether deployment-wide AI ceilings exist above restaurant-level settings, and who sets them. | Restaurant settings may only restrict further than any deployment ceiling. The ceilings themselves are not decided. | AI configuration (`MODULES.md` §4.8). |
| O-32 | Whether one staff login may belong to more than one restaurant. | No. Staff accounts are tenant-owned in the MVP. | Identity model and tenant isolation (§4.1). |

---

## 8. Consistency with the module design

The module responsibilities, boundaries, dependency rules and AI-agent contracts are defined in `docs/architecture/MODULES.md`. Where this document and that document describe the same concern (tenancy, permissions, AI authority, AI failure behavior), they must agree; any change to one requires a matching change to the other.