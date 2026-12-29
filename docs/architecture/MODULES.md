# Restaurant Experience Platform — Modules

Status: Draft for Batch 1. Companion to `FOUNDATION.md`. Decision status tags follow the same convention: **[Decided]**, **[Proposed]**, **[Open]**. Open items are listed in §8.

---

## 1. Scope and conventions

- "Module" means a bounded area of the backend with its own state, its own public interface and its own tests.
- "Operational backend" means the deterministic modules in §2 that own orders, tickets, statuses, tasks, tables, menus, identity and audit. It is ordinary application code. It is **not** an AI agent and must produce correct results with all AI components disabled.
- "AI gateway" means the `ai` module, which hosts the Central AI Manager and the four specialist agents. Agents propose; they never write operational state.
- Module names below are logical. Folder and package names are chosen when code begins.

---

## 2. Module responsibilities

| Module | Responsibility | Owns (state) |
|---|---|---|
| `shared-kernel` | Identifiers, error types, permission names, Zod primitives, domain event contracts, request-context type. No business logic. | Nothing persistent. |
| `identity` | Staff accounts, password verification, sessions, role assignments within a tenant/outlet. | Staff accounts, role bindings, sessions. |
| `tenancy` | Tenant and outlet records, restaurant/property settings (including AI feature enablement and limits, §4.8), and verified tenant/outlet-context resolution. | Tenants, outlets, settings. |
| `catalog` | Menu categories and items, customization option definitions and rules, prices, availability, item-to-station mapping. | Menu, options, rules, prices. |
| `tables` | Phase 2 onward, owns `ServiceUnit` records and service-unit QR tokens/sessions. The restaurant MVP initially creates `TABLE` service units; `ROOM` and `LOUNGE` are reserved for later hospitality workflows. | Service units, token records, service-unit sessions. |
| `ordering` | Order drafts, submission, order lines with immutable snapshots, line status, modification and cancellation rules. | Orders, order lines, snapshots. |
| `kitchen` | Creates kitchen tickets from submitted orders, station queues, preparation status transitions. | Tickets, ticket items, station state. |
| `assistance` | Guest assistance requests and their lifecycle. | Assistance requests. |
| `waiter-tasks` | Waiter task records, recommendation records, sources (rule-based or AI-recommended), confirmation, rejection, completion. | Tasks, recommendation records and their history. |
| `entertainment` | Mini-game sessions and results for guests. No operational data. | Game sessions. |
| `dashboards` | Read-only aggregates and views for managers and owners. | Nothing (reads only). |
| `floor` | Dining-area and table layout (areas, positions), many-to-many waiter section assignments, layout and assignment versions, and read-time display status derived through source-module read ports. Layout and assignment changes are human actions. | Areas, table positions, section assignments, versions, append-only layout/assignment change records. |
| `audit` | Append-only record of state-changing actions and AI invocations. | Audit records. |
| `realtime` | Connection management and fan-out of selected events to authorized clients. | Connection registry (in memory). |
| `ai` | AI gateway: Central AI Manager, specialist agents, adapters, context contracts, validation of agent output, fallback policy. | AI invocation metadata only (via `audit`). |
| `workflows` | Cross-module operational flows that call several modules in order, including AI-assisted steps. | Nothing persistent of its own. |
| `transport` | HTTP routes, realtime endpoints, background job entry points. Authenticates, authorizes, validates input, and calls services. | Nothing persistent. |

### 2.1 Responsibilities explicitly not held by any module

- **Payments** — not in the MVP (see FOUNDATION §1.4).
- **Pricing decisions by AI** — prices come only from `catalog` (FOUNDATION §4.8).
- **Permission grants by AI** — AI holds no permissions.
- **Table display status set by AI or by hand** — display status is derived only by `floor` (§6.9). No component stores it as authority.
- **Layout, section assignment or AI configuration changed by AI** — AI holds no write authority over `floor` or `tenancy` settings (§4.0, §4.8).
- **Confirmed physical occupancy** — not modeled in the MVP (O-34). Only active guest sessions are represented (§6.9).
- **Operational task ownership or completion by AI** — AI never confirms, completes or cancels a task (§6.6).

---

## 3. Module boundaries and dependency direction

### 3.1 Layers

Layers are numbered by dependency depth. A module may depend only on modules at a **lower** layer number, or on `shared-kernel`.

| Layer | Modules | May depend on |
|---|---|---|
| L0 | `shared-kernel` | nothing |
| L0 | `audit` | `shared-kernel` |
| L1 | `identity`, `tenancy`, `catalog`, `tables`, `ordering`, `kitchen`, `assistance`, `waiter-tasks`, `entertainment`, `floor` | L0, and the explicitly listed L1 dependencies in §3.2 |
| L1 (read-only) | `dashboards` | L0, read-query interfaces of L1 modules |
| L2 | `ai` | L0, `audit`, read-query interfaces of L1 modules |
| L3 | `workflows` | L0, L1 services, `ai` |
| L4 | `transport`, `realtime` | everything above |

No module below L4 may depend on `transport` or `realtime`. No L1 operational module may depend on `ai` or `workflows`.

### 3.2 Allowed module dependencies (L1)

| Module | Depends on (besides `shared-kernel` and `audit`) |
|---|---|
| `identity` | none |
| `tenancy` | none |
| `catalog` | none |
| `tables` | none |
| `ordering` | `catalog` (price and option validation service) |
| `kitchen` | none (consumes `ordering` event contracts only) |
| `assistance` | none |
| `waiter-tasks` | none (created through `workflows` or from event contracts) |
| `entertainment` | none |
| `floor` | read-query interfaces of `tables`, `ordering`, `assistance`, `waiter-tasks`; subscribes to their event contracts. It imports no write path of another module. |
| `dashboards` | read-query interfaces of `ordering`, `kitchen`, `assistance`, `waiter-tasks`, `catalog` |

Rules:

- **Import graph is acyclic.** This is enforced by a dependency-check tool in CI once tooling is chosen (O-6).
- **No cross-module table access.** A module reads another module's data only through its exported interface.
- **Events carry their own payload.** A consumer must not call back into the producer to complete an event. For example, the `OrderSubmitted` payload contains the line snapshots that `kitchen` needs. (`floor` is the exception that reads current state rather than using event payloads; §6.9.)
- **Causal loops are allowed at runtime, not in imports.** `ordering` consumes `kitchen` status events to update line status, and `kitchen` consumes `ordering` submission events to create tickets. Each module owns its own state, so no module writes the other's tables.

### 3.3 Authorization is not a module dependency

Modules do not call `identity`. The `transport` layer verifies the session credential, then calls the identity context resolver, which re-reads the staff account and its current role binding from storage for that request. It builds a verified request context (`StaffContext` or `GuestContext`, defined in `shared-kernel`). The resolution rules are in §5.6. Modules receive that context and enforce resource-level rules themselves (for example, "this order belongs to this table session"). This keeps `identity` out of every module's import list.

### 3.4 Event flow, transaction boundaries and delivery

Event types and payload schemas live in `shared-kernel`. Modules publish events through an outbox. Each transaction writes state for one module, plus the outbox rows it produces.

**Approval status of these transactions.** T1–T4 depend on the outbox mechanism, which is **[Proposed] and conditional on O-18**. T5 depends on the floor projection model, which is **[Proposed] and conditional on O-39**. Until these are approved, the table below describes the proposed design only. No implementation may treat any row as an approved decision.

| Transaction | Writes | Commits together | Approval status |
|---|---|---|---|
| T1: `ordering` submit | Order, lines, snapshots, idempotency record | Order rows and the `OrderSubmitted` outbox row | Conditional on O-18 |
| T2: `kitchen` consumes `OrderSubmitted` | Tickets, ticket items, processed-event record for (`kitchen`, event ID) | Ticket creation and the processed-event record | Conditional on O-18 |
| T3: `kitchen` status update | Ticket state and state history | Ticket state change and the `TicketStatusChanged` outbox row | Conditional on O-18 |
| T4: `ordering` consumes `TicketStatusChanged` | Order line states, processed-event record for (`ordering`, event ID) | Line change and the processed-event record | Conditional on O-18 |
| T5: `floor` consumes a source event | Display projection for one table, its revision and source watermark, change-log entries, processed-event record for (`floor`, event ID) | Projection change, change-log entries and the processed-event record (§6.9) | Conditional on O-39 |

Rules:

- **Atomicity.** A consumer's side effects and its processed-event record commit in one transaction. After a crash, either both exist or neither does.
- **Publication after commit.** Events are published only from committed outbox rows. Nothing is published from inside an uncommitted transaction. Fan-out to `realtime` is best-effort and never authoritative. Clients refetch state.
- **At-least-once delivery.** A consumer may receive the same event more than once, including after a restart. It skips any event whose (consumer, event ID) is already recorded. Event IDs are assigned when the outbox row is written and are never regenerated on retry.
- **Order per aggregate.** Each event carries a sequence number scoped to its aggregate. The aggregates are the order and each station ticket, as defined in §3.6. A consumer applies an event only when it is the next expected sequence for that aggregate. Otherwise the event waits. This prevents a status update from applying before the submission it refers to. `floor` is the exception: its projection is recomputed from current state (§6.9), so its correctness does not depend on this rule.
- **Two kinds of idempotency.** The client-supplied idempotency key (O-25) stops duplicate orders from the guest's device. Event IDs stop duplicate processing inside the system. Both are required.
- **Bounded retry.** A failed consumer attempt is retried on a bounded schedule. Backoff values and maximum attempts are **[Open] O-20**. Error records store a stable error code and an attempt count, never a stack trace.
- **Retry exhaustion: the event is kept, not dropped.** After the maximum attempts, the outbox row is marked `FAILED_DELIVERY`. It is not deleted, and no later event for the same aggregate is applied past it. The consequences are:
  - the order line stays `SUBMITTED` and is flagged "kitchen delivery failed";
  - the manager dashboard shows the failure under "Needs attention", with the order, table, time of first failure, attempt count and stable error code;
  - the floor waiter sees the same flag on that table session, because the waiter must act on it;
  - guests see only "received". Failure details are never shown to guests;
  - a manager or owner holding `delivery:redeliver` can request a redelivery under the rules in §3.6. Redelivery does not bypass consumer idempotency.
- **Manager visibility without alert fatigue.** Each failed aggregate produces one grouped dashboard entry, not one notification per attempt. The alert channel is part of O-20.
- **Durable delivery mechanism.** **[Proposed]** a transactional outbox written in T1 and T3 and read by an idempotent relay, as described above. The mechanism is not final: **O-18 remains Open** until the owner approves it.
- `realtime` subscribes to a selected set of events and fans them out. No module depends on `realtime`.

### 3.5 Why these boundaries

- `ordering` is the most valuable write path. Keeping it dependent only on `catalog` keeps pricing and order validity deterministic and testable without a kitchen, a waiter or AI.
- `kitchen`, `assistance` and `waiter-tasks` react to events. They can fail or be restarted without blocking a guest's order.
- AI sits above the operational modules so that removing it removes only suggestions.

### 3.6 Redelivery, aggregate sequencing and ticket uniqueness [Decided, with Open items as stated]

**Aggregates and sequence scope.**
- An *order aggregate* covers the order and its `OrderSubmitted` event.
- A *ticket aggregate* is one station ticket. An order with items at several stations produces one ticket aggregate per station. Each ticket aggregate has its own sequence, starting with its creation.
- Sequence numbers are never compared across aggregates. Events from different station tickets of the same order have no mutual ordering guarantee.
- `ordering` therefore applies `TicketStatusChanged` with monotonic rules: a line moves only forward through its state machine. A late event from one station cannot move a line backwards. If O-23 allows one item at several stations, a line's state is derived from all of its ticket items, not from the last event applied.

**Ticket uniqueness.** Kitchen ticket creation (T2) is protected by three independent checks: (a) the processed-event record for (`kitchen`, event ID); (b) a unique constraint on (order ID, station ID); (c) creation in the same transaction as that record. Any one of them prevents a second ticket for the same station. Redelivery therefore cannot create a duplicate.

**Outbox states.** `PENDING` → `DELIVERED`, or `PENDING` → `FAILED_DELIVERY` after the maximum attempts (O-20). `FAILED_DELIVERY` → `PENDING_REDELIVERY` on an accepted redelivery request, → `DELIVERED` on success, or back to `FAILED_DELIVERY` on another failure.

**Redelivery of a `FAILED_DELIVERY` event.**
1. The request names the failed outbox row. It requires `delivery:redeliver`, is tenant-scoped to that row, and carries its own idempotency key (O-25 applies).
2. The original event ID and payload are used unchanged. No new event ID is created.
3. The row moves from `FAILED_DELIVERY` to `PENDING_REDELIVERY` by compare-and-set on the row's version. Only one concurrent request can succeed. Others receive the current state, or `CONFLICT_STATE` if the row is no longer redeliverable.
4. Before any side effect, the consumer checks its processed-event record. If an earlier attempt already committed but its response was lost, the consumer records no second effect and marks the row `DELIVERED`.
5. Later events for the same aggregate stay held, unapplied, until the failed event is delivered. Redelivery therefore cannot be overtaken by later events for its aggregate, and later events are never applied out of order.
6. Each attempt is audited with the attempt number, the actor for manual requests, and the result code.
7. Whether a manual redelivery restarts the automatic retry budget is open (O-38). Retry counts and backoff values are open (O-20).
8. A failed event blocks only its own aggregate. Other aggregates, such as the ticket for another station, continue normally.

---

## 4. The AI agents

There are five AI agents: one coordinator and four specialists. All live in the `ai` module, and all share the contract rules in §4.0, §4.6 and §4.7.

### 4.0 Shared contract rules [Decided]

- Each agent is accessed through an interface with a **typed input** (a read-only context DTO assembled by the caller from read-query interfaces) and a **typed output** (a proposal, validated with Zod).
- Agents hold **no database access, no credentials and no permissions**.
- An agent's output is a **proposal**. It is executed only by an operational module's command, under the requesting user's permissions, after that module's own validation.
- Each agent has a deterministic **mock or rule-based adapter** in the MVP. Model-backed adapters can replace it later without changing callers.
- Each invocation is recorded in `audit` with: agent name, requesting actor, context version, and a redacted summary. The outcome is exactly one of the states in §7.2: `ACCEPTED`, `REJECTED_INVALID`, `TIMED_OUT`, `UNAVAILABLE` or `NO_SUGGESTION`.
- Each agent can be disabled by configuration. A disabled agent behaves as `UNAVAILABLE` (§7.2).
- Consistent with FOUNDATION §1.5, no agent output takes effect without human confirmation where it would change a price, menu item, order line, ticket or task state, table display status, active guest session, confirmed occupancy, section assignment, layout, role or permission. Creating a PROPOSED recommendation record (§6.6) is not an operational change, because it alters no task, line, ticket, table or assignment. A manager can disable any agent for their restaurant. Only the configuration in §4.8 changes what an agent may do.

### 4.1 Central AI Manager (coordinator)

- **Purpose:** single entry point for AI requests from `workflows` and `transport`. Chooses the specialist agent, applies timeouts and concurrency limits, calls the adapter, validates output against the agent's schema, applies the fallback policy, and returns either a validated proposal or an explicit "no suggestion" result.
- **Does:** routing, budgets, timeouts, validation, fallback selection and audit logging. It applies the effective AI configuration (§4.8), which it reads as an input and never writes.
- **Does not:** make business decisions, hold order or task state, decide prices, decide permissions, write AI configuration, enable or disable features, widen its own limits, or call operational command services directly. It returns results to the caller.
- **Failure behavior:** if the manager itself fails, callers receive "no suggestion" and continue the operational flow.

### 4.2 Order AI

- **Purpose:** help a guest customize an order.
- **Inputs:** the guest's draft order lines, the item's option rules and option list from `catalog`, and the guest's free-text instruction.
- **Outputs (proposal types only):**
  - `suggestOptions` — option selections drawn from the item's defined options.
  - `structureInstruction` — maps free text such as "less spicy" to an existing spice option, or keeps it as free text if no option matches.
- **Guest confirmation is required** before any selection is applied to a draft line.
- **Must not:** invent items or options, set or change prices, change quantities without confirmation, or drop free-text instructions the kitchen should see.
- **Fallback:** the guest uses the normal option selectors and a plain text instruction box. Nothing is lost.

### 4.3 Entertainment AI

- **Purpose:** choose or vary a mini-game for a waiting guest from a fixed, restaurant-approved set.
- **Inputs:** table session identifier and game history for that session (no order data).
- **Outputs:** a game identifier from the approved set and optional difficulty setting.
- **Must not:** read or affect orders, bills, tickets or tasks; show content outside the approved set; collect personal data from guests.
- **Fallback:** a fixed rotation of approved games, selected by `entertainment` without AI.

### 4.4 Waiter Assistant AI

- **Purpose:** recommend which table a waiter should attend next, and which waiting tasks deserve priority, from the current floor state. It recommends only.
- **Inputs:** a read-only snapshot limited to the requesting waiter's assigned sections (or the manager's full view). It contains each table's display status (§6.9), underlying order state, open assistance requests, waiting durations, each waiter's open-task count, and a snapshot version (a digest, §6.9).
- **Outputs:** two proposal types, each with a `recommendationKind` fixed by its schema:
  - `suggestTask`: `{ recommendationKind: TASK, taskType, targetTableSessionId, sourceRefs[], priorityHint, reasonCode }`. `taskType` comes from the rule-based task types in §6.6.
  - `suggestNextTable`: `{ recommendationKind: FOCUS, tableId, sourceRefs[], reasonCode, snapshotVersion }`. `snapshotVersion` is the floor snapshot digest (§6.9).
  - `reasonCode` comes from an enumerated list.
- **Must not:** set or change display status, active guest sessions, confirmed occupancy, section assignment or layout; change any task's state, including confirming, completing or cancelling a task; assign a table or task to a waiter; propose a table outside the requesting waiter's assigned scope or outside the snapshot; present a suggestion as an instruction; omit a table that is in ASSISTANCE status from the deterministic list (§6.11).
- **Confirmation:** each output is stored as a PROPOSED recommendation record (§6.6). A `TASK` record creates an operational task only when a waiter with `task:confirm` accepts it, and the task is then `OPEN` (§6.6). A `FOCUS` record changes no operational state (§6.11). Dismissal is also a human action.
- **Fallback:** operational events always create deterministic tasks (§6.6). The deterministic urgency order (§6.11) is shown without AI. Without AI, waiters still see every required task and table, in that order.

### 4.5 Table Assistance AI

- **Purpose:** help a guest express a request. It turns free text into one of the enumerated assistance request types and suggests a short helpful reply from restaurant-approved answers.
- **Inputs:** guest free text, enumerated request types (O-22), and the restaurant's approved answer list.
- **Outputs:** `suggestRequestType` (with confidence bucket) and `suggestAnswer` (chosen from the approved list only).
- **Guest confirmation is required** before a request is created with the suggested type.
- **Must not:** create requests, change request state, give medical, allergy or safety advice, or answer from anything outside the approved list. If a guest mentions an allergy, the system must still route the message to a human request (see §6.5 and O-22).
- **Fallback:** the guest selects a request type from buttons. Free text is saved and routed to a waiter as a general "help" request.

### 4.6 Free-text and prompt-safety rules [Decided]

These apply to Order AI, Table Assistance AI and any future agent that receives guest text.

- All guest text is **untrusted data**. It is passed to adapters in a clearly delimited data field, never concatenated into instructions.
- Agent output must match the agent's Zod schema. Anything else is discarded and logged as `REJECTED_INVALID`. This includes an output whose `recommendationKind` does not match its schema.
- Output that references an unknown item, option, request type, approved answer or game is discarded.
- Agents have **no tool-calling** in the MVP. They cannot trigger commands, network calls or file access.
- Free text that the kitchen or waiter needs is always preserved verbatim in the order or request record, even when an agent has structured it.
- Guest text is length-limited before it reaches any agent (limit set with O-21).
- Audit logs store a redacted summary and the structured outcome, not the full guest text.

### 4.7 Proposal staleness [Decided]

- Each proposal carries the **version** of the state it was computed from (order line version, ticket version, or floor snapshot digest).
- A command that receives a proposal checks that the relevant version is unchanged. If it changed, the proposal is discarded and the caller is told to refresh.
- Proposal versions for floor suggestions are the floor snapshot digests defined in §6.9. They are compared for equality only.

### 4.8 AI configuration and authority [Decided]

- **Ownership.** AI feature enablement, per-agent limits (timeouts, budgets, maximum guest text length) and other AI settings are restaurant settings owned by `tenancy`. Only authorized humans change them, through the restaurant settings interface.
- **Permissions.** `ai:feature:disable` is held by managers and owners, so a manager can always switch off an AI feature (FOUNDATION §1.5). `ai:feature:enable` and `ai:limits:write` are held by owners only. Every change is audited with actor, previous value, new value and time.
- **Reading.** The Central AI Manager receives the effective configuration as a read-only input supplied by its caller. It cannot write configuration.
- **Limits.** The effective limit for any AI call is the most restrictive of the restaurant setting and any deployment-wide ceiling. Whether deployment ceilings exist, and who sets them, is open (O-31). A restaurant setting may restrict a ceiling but never widen it.
- **No self-grant.** No AI component can enable itself, widen a limit, grant a permission or alter configuration. A configuration change applies to invocations that start after it is saved.

---

## 5. Backend authority and permission boundaries

### 5.1 Principles [Decided]

1. The backend is the only authority for state changes. Clients send intents; the backend validates and records.
2. Every tenant-business operation receives verified `tenantId` and `outletId` scope. Both are derived server-side; client-supplied scope is never authoritative.
3. Every route and command declares the permissions it requires. A missing declaration denies access.
4. Verified tenant and outlet scope is applied to every tenant-business read and write (FOUNDATION §4.1). Outlet-scoped queries constrain both `tenant_id` and `outlet_id`; requests for resources outside either scope return "not found".
5. Actions are attributed to a staff user, guest service-unit session, or system workflow. AI never appears as an actor. Where AI influenced an action, the audit record references the AI invocation ID.
6. A user cannot grant a permission they do not hold, and nobody can change their own role. The manager and owner boundary is defined in §5.4.

### 5.2 Actors and permission sets (initial)

This table is the canonical list of permission names. FOUNDATION §4.3 refers to it.

| Actor | Permissions |
|---|---|
| Guest (table session) | `menu:read`, `order:create`, `order:read:own`, `order:modify:own` (rules in O-19), `assistance:create`, `game:play` |
| Waiter | `order:read:floor`, `line:serve`, `floor:read:assigned`, `task:read`, `task:confirm`, `task:complete`, `assistance:acknowledge`, `assistance:resolve`, `table:session:read` |
| Kitchen staff | `ticket:read:station`, `ticket:status:update:station` |
| Restaurant manager | All waiter and kitchen permissions for the restaurant, plus `menu:write`, `table:manage`, `table:token:rotate`, `table:session:end`, `staff:manage:staff`, `order:cancel`, `ticket:cancel`, `delivery:redeliver`, `floor:read:all`, `floor:layout:write`, `floor:assignment:write`, `ai:feature:disable`, `dashboard:read` |
| Restaurant owner | All manager permissions, plus `staff:manage:managers`, `role:grant:owner`, `ai:feature:enable`, `ai:limits:write`, `restaurant:settings:write` |
| Platform operator | `tenant:provision` only (O-2) |
| System (event consumers, workflows) | Only the specific commands their workflow needs, each declared |
| AI agents | None |

Notes:

- Permission names are defined once in `shared-kernel`. They are not created ad hoc.
- Kitchen staff have no access to bills, totals or guest identity; they see only items, options and instructions for their station.
- A guest's `order:read:own` covers only lines in the guest's own table session.
- `line:serve` is the only permission that can set an order line to `SERVED` (§5.5). It is held by waiters, managers and owners.
- `staff:manage:staff`, `staff:manage:managers` and `role:grant:owner` are governed by the validation rules in §5.4. Holding a permission does not allow a change that those rules forbid.
- `table:session:end` ends a guest's table session immediately (FOUNDATION §4.4). It does not delete orders, and it does not resolve assistance requests (§6.5).
- `delivery:redeliver` requests a redelivery of a `FAILED_DELIVERY` event under the rules in §3.6.
- `ticket:cancel` (managers and owners only) is the only permission that can set a ticket to `CANCELLED` (§6.4). `ticket:status:update:station` never authorizes cancellation, and kitchen staff do not hold `ticket:cancel`.
- `task:confirm` authorizes two distinct actions, and neither is available to AI: accepting a `TASK` recommendation, which creates an `OPEN` task, and moving an `OPEN` task to `CONFIRMED` (§6.6).
- `floor:read:assigned` limits a waiter's floor map and table inspection to assigned sections. `floor:read:all` is for managers and owners. Neither exposes any tenant's data beyond the caller's own restaurant. Floor scope also grants the sanitized assistance summary in the map and inspection, which is **[Proposed]** and awaits owner confirmation (§6.9). Full assistance detail is governed by O-43, which is **[Open]**.
- `floor:layout:write` and `floor:assignment:write` are held by managers and owners only (§6.10). AI holds neither.
- `ai:feature:disable` (managers and owners), and `ai:feature:enable` and `ai:limits:write` (owners only), govern AI configuration (§4.8).

### 5.3 Invariants that tests must protect

- A guest cannot read or modify another table session's orders, requests or game data.
- A staff user cannot read or change another tenant's data.
- A client-supplied price, tenant ID or permission claim is never trusted.
- An order line's snapshot does not change after submission.
- A ticket or order line cannot move to a status outside its state machine (§6.4).
- Removing every AI agent does not change the outcome of order submission, ticket creation, status updates, assistance requests or task completion.
- Managers never hold an owner-only permission, and no manager can change an owner or manager account (§5.4).
- No account can change its own role, deactivate itself, or change its own permissions.
- Every restaurant keeps at least one active owner.
- An order line becomes `SERVED` only through `line:serve`, and only from `READY` (§5.5).
- AI cannot set table display status, active guest sessions, confirmed occupancy, section assignment, layout or AI configuration (§4.0, §4.8).
- AI cannot confirm, complete or cancel a task, and cannot accept a recommendation (§6.6).
- A ticket cannot become `CANCELLED` without `ticket:cancel`, and no kitchen permission authorizes it (§6.4).
- A redelivery cannot create a second ticket for the same order and station (§3.6).
- A waiter's floor map and table inspection never include a table outside the assigned sections (§6.9).
- Display status is a pure function of the source state it is computed from: identical source state produces identical status on every server, every refetch and every rebuild of the projection (§6.9).
- A stale projection recomputation never overwrites a newer projection (§6.9).
- A projection revision, a layout version and an assignment version are never compared with one another (§6.9).
- Accepting a `FOCUS` recommendation creates no task, ticket, order line, table change or assignment change, and no backend component infers an action from recommendation text (§6.11).
- Ending a table session never resolves, cancels or deletes an open or acknowledged assistance request (§6.5, O-42).
- A new table session never hides an unresolved assistance request from an earlier session at the same table (§6.5, §6.9).
- A `TASK` recommendation is never accepted by an actor whose current scope does not include its target table session (§6.6).
- Revoked or deactivated authority has no effect from the next protected command onward (§5.6).

### 5.4 Staff role hierarchy and the manager/owner boundary [Decided]

Roles within an outlet, highest first: **Owner**, **Manager**, then **Waiter** and **Kitchen staff**. Waiters and kitchen staff are peers and manage no one. Manager-level permissions are held by managers and owners. Owner-only permissions are held only by owners. A manager never holds an owner-only permission.

Permission split for staff management (`staff:manage:staff`, `staff:manage:managers`, with `role:grant:owner` and `restaurant:settings:write` alongside):

| Permission | Allows | Held by |
|---|---|---|
| `staff:manage:staff` | Create, deactivate, reactivate, and change the role of Waiter and Kitchen staff accounts | Manager, Owner |
| `staff:manage:managers` | Create, deactivate, reactivate, and change the role of Manager accounts, including granting or revoking the Manager role | Owner only |
| `role:grant:owner` | Grant or revoke the Owner role | Owner only |
| `restaurant:settings:write` | Change restaurant-level settings | Owner only |

Whether managers may create other managers is open (O-29). The table above is the recorded default.

Backend validation for every staff-management command, enforced in the `identity` service:

1. The actor holds the permission for the target role class in the table above.
2. The actor's rank is strictly higher than the target account's current rank, except that an owner holding `role:grant:owner` may change another owner's role. The new role is never higher than the actor's own rank. A manager therefore cannot change an owner or a manager account, and cannot promote anyone to Manager or Owner.
3. Nobody can change their own role, deactivate their own account, or change their own permissions. Self-elevation is impossible whatever permissions the actor holds.
4. The actor's role is the current role binding, read from storage for the request in which the command runs (§5.6). It is never taken from the request body or from a cached value.
5. A command that would leave a restaurant with no active owner is rejected.
6. Each successful change is audited with actor, target, previous role, new role and time.
7. Platform operators cannot grant restaurant roles (O-2).

### 5.5 Order-line serve authorization [Decided]

Setting an order line to `SERVED` is the only transition that records food as delivered to a guest. There is exactly one path to it.

- **Who may do it.** Holders of `line:serve` within their table scope: waiters, managers and owners. Kitchen staff, guests and AI components cannot. For a waiter, table scope is the open O-24 and O-36 question described under Scope.
- **Scope.** The line must belong to a service-unit session in the actor's verified tenant and outlet. The service unit must be within the actor's current outlet scope.
- **Role permission and table scope are separate checks.** `line:serve` is necessary but not sufficient. Holding it does not give a waiter access to every table. The actor must also be within the table's section scope. Which floor or waiter may serve which lines is recorded as O-24, and the section-assignment structure that the scope check depends on is recorded as O-36. Both are Open. No single-waiter, multi-waiter or handoff model is assumed here.
- **Precondition.** The line must be `READY`. Serving a line in `SUBMITTED` or `IN_PREPARATION` is a `CONFLICT_STATE` error.
- **Backend validation.** The command reads the current line and its version. It checks permission, scope and precondition, then applies the change in the same transaction, and only if the version still matches. A version mismatch returns `CONFLICT_STATE`. A repeated serve command for a line that is already `SERVED` returns the existing state, makes no second change and writes no second audit record.
- **Audit.** Each successful transition writes one audit record: actor ID, actor role, `tenant_id`, `outlet_id`, service-unit ID, order line ID, previous state, new state, time and client request ID.
- **No state reversal in the MVP.** A correction to a served line is a manager action, audited separately. Whether any correction is permitted is governed by O-19.
- **Task completion is not a serving path.** Completing a serve-related waiter task happens as a consequence of serving the line. It never sets line state on its own.
- **Guest visibility.** The guest sees `SERVED` when the state changes. This is the line state. It is not a claim that the guest is eating (§6.9).

### 5.6 Verified request context and current-role verification [Decided]

1. For every staff request, `transport` verifies the session credential and then calls the `identity` context resolver. The resolver reads from storage, within that request, the staff account's status (active or deactivated) and its current role binding for the restaurant.
2. The resolver returns a `StaffContext`: account ID, verified `tenantId` and `outletId`, current role, the permissions that role grants (from the permission map defined in `shared-kernel`), session ID and a context version. Modules receive this object. They never call `identity`.
3. Protected commands and queries require a `StaffContext` produced in the same request. A context from a cache, an earlier request, a stored session, an event or the client is never accepted.
4. No cache of account status or role binding is used. Any future cache requires a recorded decision that includes synchronous invalidation on role change and on deactivation.
5. Demotion, deactivation and permission changes take effect on the next protected command, because that command re-resolves the account. A deactivated account's credentials are refused at that point.
6. Event consumers and scheduled workflows act as the **system** actor, not as the staff member who caused the original event. Their authority comes only from the command permissions declared for their workflow (§5.2). The originating actor ID is recorded for audit and confers no authority when the event is processed later.
7. The resolver is called only by `transport`. No operational module imports `identity` (§3.3).

---

## 6. Important operational workflows

### 6.1 Guest opens a service unit

1. Guest scans the QR code for a service unit. In the restaurant MVP this is a table (`ServiceUnitType = TABLE`); future hospitality workflows may use `ROOM` or `LOUNGE`. The link contains a signed, opaque service-unit token.
2. `transport` asks `tables` to resolve the token. Resolution establishes the service unit's `tenant_id` and `outlet_id`; invalid or rotated tokens are refused with the same generic error as an unknown token. Resolution attempts are rate-limited (O-27).
3. `tables` starts or resumes a service-unit session and returns a session credential bound to that session, service unit, tenant and outlet.
4. `transport` returns the menu for the resolved outlet. Menu responses contain no staff, order or guest data.
5. If a manager ends the session, its credential stops working immediately. The guest sees a neutral "session ended, please ask staff" message. Orders already placed remain in the record. Assistance requests follow §6.5.
6. Every later guest request is filtered by the service-unit session and verified tenant/outlet scope in the credential (FOUNDATION §4.4). A resource identifier from another session or outlet returns "not found".

### 6.2 Guest places an order

1. Client sends draft lines with item IDs, selected option IDs, quantities, and optional free-text instruction. A client-generated idempotency key is attached (O-25).
2. `transport` validates the request with Zod.
3. `workflows` (optionally) calls `ai` for option suggestions while the guest is editing. This step is not part of submission.
4. `ordering` asks `catalog` to validate each option selection and to compute prices. Invalid combinations are rejected with a field-level error.
5. `ordering` writes the order, line snapshots, and an outbox event in one transaction (T1, conditional on O-18).
6. The response returns the order ID and line statuses. The guest UI shows "sent" only after this response is received. If the request fails, the UI shows "not sent" and keeps the draft.
7. A repeated request with the same idempotency key returns the original result and creates nothing new.

### 6.3 Kitchen ticket creation

1. The `kitchen` consumer receives `OrderSubmitted` from the outbox.
2. It creates one ticket per station that has items in the order, using the item-to-station mapping in the snapshot (O-23).
3. Ticket creation is idempotent on (order ID, station ID).
4. Tickets appear on the kitchen display in real time; if realtime is down, the display refetches on reconnect.
5. If ticket creation fails after the maximum attempts, the event is handled as described in §3.4 (retry exhaustion). The failure is visible to the manager and the floor, and a redelivery can be requested under §3.6. Nothing is dropped silently.

### 6.4 Preparation status

Ticket states:

```
QUEUED ──► IN_PREPARATION ──► READY
  │               │
  └───────────────┴──► CANCELLED   (requires ticket:cancel)
```

Order line states:

```
SUBMITTED ──► IN_PREPARATION ──► READY ──► SERVED
    │                │
    └────────────────┴──► CANCELLED   (rules in O-19)
```

- Kitchen staff move tickets forward. Each move emits `TicketStatusChanged` (T3, conditional on O-18).
- `ordering` consumes that event and updates the affected line states (T4, conditional on O-18).
- `SERVED` is set only by the `line:serve` command, authorized and validated as in §5.5. There is one serving path. Completing a serve-related task is a consequence of serving the line, never an alternative to it. Assignment scope is O-24.
- `CANCELLED` is set only by `ticket:cancel`, from `QUEUED` or `IN_PREPARATION`. Cancelling a `READY` ticket is not defined and is open (O-37). Kitchen status permissions never authorize cancellation.
- When a ticket is cancelled, its lines move to `CANCELLED` under the rules in O-19. Lines whose items are at other stations are not affected.
- Illegal transitions return a conflict error and do not change state.

### 6.5 Assistance request

1. Guest chooses a request type, or submits free text through Table Assistance AI with confirmation (§4.5).
2. `assistance` checks for an open request of the same type in the same table session. If one exists, it returns that request and creates nothing new. Otherwise it records the request and emits `AssistanceRequested`. Requests are also subject to a per-session rate limit (O-28).
3. Waiter tasks are created deterministically from the event (§6.6).
4. Requests are acknowledged and resolved by staff. The guest sees the current status.
5. Free-text requests are stored verbatim. A request that mentions an allergy or safety concern is always routed as a human request, never answered by AI (O-22).
6. **Ending a session with unresolved requests.** Ending a table session, whether by manager action, expiry or token rotation, never resolves, cancels or deletes an open (`OPEN`) or acknowledged (`ACKNOWLEDGED`) assistance request. Those requests stay visible to staff in the table's floor scope until a staff member resolves them. Visibility is per table, not per session: a new session at the same table does not hide them. While they remain unresolved, the table keeps the assistance status in §6.9 even though it has no active session. How long they remain, who may close them after the session has ended, and whether they ever expire are **[Open] O-42**. The requirement that they never silently disappear is decided.

### 6.6 Waiter tasks

- **Rule-based tasks (always on):** created from `AssistanceRequested`, `TicketReady` for each order that has all lines ready, and `BillRequested`. Each has a source reference. Rule-based tasks start `OPEN`.
- **Recommendation records (AI, optional):** `workflows` calls Waiter Assistant AI on a schedule or after relevant events, validates the proposal (§4.7), and stores it as a **recommendation record** in `waiter-tasks`. A recommendation record is a non-operational proposal. It changes no task, line, ticket, table status, active session or assignment, and it is not shown as an actionable task. Its `recommendationKind` is `TASK` or `FOCUS` (§6.11).
- **Recommendation lifecycle:** `PROPOSED` → `ACCEPTED`; `PROPOSED` → `DISMISSED`; `PROPOSED` → `EXPIRED` (its snapshot digest is no longer current); `PROPOSED` → `SUPERSEDED` (a newer snapshot produced a replacement). The effect of `ACCEPTED` depends on the kind:
  - `TASK`: creates exactly one `OPEN` operational task, linked to the recommendation (see the distinction below).
  - `FOCUS`: creates nothing beyond the record's own state (§6.11).
- **Task lifecycle (operational only):** `OPEN` → `CONFIRMED` → `DONE`, or `OPEN` → `CANCELLED` when the source is resolved elsewhere. Tasks have no "recommended" state.
  - `OPEN` means the task exists. It needs no waiter action to exist.
  - `CONFIRMED` means a waiter holding `task:confirm` has taken ownership of an `OPEN` task. This is a separate command on the task itself.
  - `DONE` requires `task:complete`.
- **Two distinct `task:confirm` actions, neither available to AI.**
  - *Accepting a recommendation* (recommendation record `PROPOSED` → `ACCEPTED`, `kind = TASK`) creates one `OPEN` task. It does not set that task to `CONFIRMED`.
  - *Confirming a task* (task `OPEN` → `CONFIRMED`) is a separate action on the task.
  - Accepting a recommendation never sets a task state directly, and it never confirms or completes anything.
- **Acceptance and dismissal.** Acceptance of a `TASK` requires `task:confirm` and a scope check. The target table session must lie inside the accepting staff member's current scope, verified against the current `StaffContext` (§5.6). The role permission alone is not sufficient, and no waiter may accept a `TASK` for a table outside their scope. The scope check uses the viewer-scope rules in §5.2 (`floor:read:assigned`, or `floor:read:all` for managers and owners). That is the current rule only. The final scope model depends on O-24 and O-36, which are Open, so it is not assumed here. Acceptance of a `FOCUS` requires the scope check in §6.11. Both re-check the snapshot digest under the accepting user's `StaffContext`. If the digest has changed, the command returns `CONFLICT_STATE` and creates nothing. Repeated acceptance of a `TASK` returns the task it already created and creates no second one. Repeated acceptance of a `FOCUS` returns the accepted record.
- A dismissed recommendation is not regenerated for the same source within the same snapshot digest.

### 6.7 Entertainment

1. Guest opens the game screen from their table session.
2. `entertainment` chooses a game (Entertainment AI, or the fixed rotation as fallback).
3. Game results are stored against the table session only.
4. Games have no effect on orders, prices, tickets, tasks or bills.

### 6.8 Dashboards

- Dashboards query read interfaces only. They never write.
- Data shown is tenant-scoped and permission-scoped. A kitchen view does not show revenue.
- Stale data is labeled with the time it was computed.

### 6.9 Live floor map

**Status labels.** Each part of this section carries its own label:
- **[Decided]:** the live floor map exists in the MVP and its broad scope; the display-status principle; scoping by assigned section; determinism without AI; the split of guest-session state from confirmed occupancy; the meaning of the green status as food served; and the human-only authority over layout and assignment.
- **[Decided safety requirement]:** a table session ending never silently removes an unresolved assistance request (§6.5).
- **[Proposed, O-39]:** the projection and version model: the per-table projection revision, the source watermark and consistency rules, the floor snapshot digest, layout and assignment change signals, and the sanitized change log.
- **[Proposed]:** the sanitized assistance summary in the map and inspection, which floor scope grants (see below). It awaits owner confirmation. O-43 covers only full request detail, not the summary.
- **[Open]:** waiting duration (O-33), confirmed physical occupancy (O-34), change-log length and retention (O-40), the policy for unresolved requests after a session ends (O-42), and the permission for full assistance detail (O-43).

Nothing in an open or proposed part is approved by this document. Implementation must not assume a choice for any open item.

**[Decided] Model and scope.** The floor map combines layout configuration owned by `floor` with a display status for each table. Layout is configuration. Display status is a projection of authoritative records. It is never a source of truth and is never accepted as input to any command. Waiters see the tables in their assigned sections (`floor:read:assigned`). Managers and owners see every table in the restaurant (`floor:read:all`). A table outside the viewer's scope is never sent to that client, not even as a placeholder. Display status is computed without any AI dependency.

**[Decided] Read-time derivation and source consistency (O-39).**
- The MVP computes table display status on each floor-map read; it does not persist a status projection or maintain per-table projection revisions.
- `floor` obtains active guest sessions from the `tables` read port, line states from the `ordering` read port, and unresolved assistance summaries from the `assistance` read port. It does not query those modules' tables directly.
- The composite reader executes these source reads inside one PostgreSQL `REPEATABLE READ READ ONLY` transaction. The captured map therefore uses one consistent database snapshot.
- The source payload is used only to derive the read response. Display status is never accepted by a command and never written back as operational authority.
- Layout and assignment versions remain independent counters. A map refetch returns both versions and the capture time. Realtime fan-out and projection change events are deferred; clients refetch after reconnect or on their normal refresh cycle.

**[Proposed, O-39] Consistency of a recomputation.** Multiple module reads must not produce a torn projection, meaning one that mixes source states from different moments.
- Each recomputation reads all of its sources within one database read snapshot. The session, lines, assistance requests and timestamps come from one consistent state. Separate reads at different times are not allowed.
- The projection row stores the **source watermark** of the snapshot it was computed from. The watermark is an opaque value supplied by the persistence layer. The mechanism is Open under O-39. Candidates include a database snapshot marker and a per-table source-version vector. No candidate is approved here.
- A write is applied only if it advances the projection revision by compare-and-set and its watermark is not older than the stored one. A recomputation that would move the watermark backwards is discarded. The trigger is re-queued under the retry rules (O-20) and recomputed from current state. An older computation therefore cannot overwrite newer state.
- If the chosen mechanism cannot establish that one watermark is not older than another, the write is rejected rather than applied.

**[Decided] Occupancy is split into two facts.** They are never merged.
- *Active guest session:* a table session exists and has not ended (§6.1). In the MVP only a guest QR scan creates one.
- *Confirmed physical occupancy:* guests are known to be seated at the table. **[Open] O-34.** It is not modeled in the MVP.

A guest session does not prove that guests are seated. A session can begin before anyone sits down, and it can stay open after guests leave. Until O-34 is decided, no tile, label, field or inspection output may state that a table is occupied or that guests are seated. Labels say "guest session active" or "no active session".

**[Decided, O-33] Display status rules.** The rules are evaluated in order, and the first match is the display status. Rule 2 intentionally precedes rule 3, so a partly served table remains pending service.

| Priority | Condition, derived from source state | Display status | Colour |
|---|---|---|---|
| 1 | At least one assistance request for the table, from any session (current or ended), is `OPEN` or `ACKNOWLEDGED` | `ASSISTANCE` | RED |
| 2 | At least one non-cancelled line is `SUBMITTED`, `IN_PREPARATION` or `READY` | `ORDER_PENDING_SERVICE` | YELLOW |
| 3 | At least one non-cancelled line exists, and every non-cancelled line is `SERVED` | `FOOD_SERVED` | GREEN |
| 4 | An active guest session exists, with no non-cancelled line | `SESSION_NO_ORDER` | GRAY, labelled "guest session active, no order" |
| 5 | No active guest session | `NO_ACTIVE_SESSION` | GRAY, labelled "no active session" |

- Rule 2 placed before rule 3 means that a partly served table shows as pending service.
- **Green means food served.** `FOOD_SERVED` means that every non-cancelled line has the line state `SERVED`. It does not show that guests are eating. No eating state is modeled in the MVP, and none is proposed here.
- Rule 1 can apply to a table with no active session, because of the unresolved-request rule in §6.5. Until O-42 is decided, that consequence stands.
- **Grey states.** `SESSION_NO_ORDER` and `NO_ACTIVE_SESSION` are both GRAY, so colour alone cannot tell them apart. Each has its own label, and `SESSION_NO_ORDER` also carries a session marker that `NO_ACTIVE_SESSION` does not. The exact visual treatment is a client design choice and is not a decided rule.
- **Red, yellow and green** each carry a text label as well as colour, so the status does not rely on colour alone.

**[Decided] Underlying state preserved.** Each table carries three values at once: the display status, the order-state summary (counts per line state, with per-line states kept for inspection), and the assistance indicator. When the display status is `ASSISTANCE`, the tile shows the assistance indicator prominently and still shows the order-state badge. Nothing underneath is replaced.

**[Decided] Assistance indicator.** It lists the open request types and whether each is `OPEN` or `ACKNOWLEDGED`. Both states keep the table RED until the request is resolved. The indicator text differs so a waiter can see whether anyone has acknowledged the request.

**[Proposed] Assistance summary in the map and inspection.** Awaiting owner confirmation. O-43 governs only full request detail. Floor scope (`floor:read:assigned` or `floor:read:all`) grants a sanitized assistance summary. Its query returns every `OPEN` or `ACKNOWLEDGED` request for the table, whichever session created it. Resolved requests are not in the summary. The summary contains each request's type, its state (`OPEN` or `ACKNOWLEDGED`) and its age. It never contains free text, guest identity or the request's internal history. Full request detail, including any free text that may mention an allergy, is not part of floor inspection. Whether a waiter may read full detail, and through which permission, is **[Open] O-43**. Until O-43 is decided, staff open full detail only through the assistance module's own screens, which apply that module's permissions and the same section scope.

**[Open, O-33] Waiting duration.** Proposed: the time elapsed since the earliest of the oldest unresolved assistance request and the oldest line that is not yet served. If neither exists, no duration is shown. The definition is open.

**[Open, O-36] Assigned waiter.** The waiter or waiters assigned to the table's section (§6.10). How multiple waiters and handoffs work is open.

**[Proposed, O-39] Projection revision for realtime.**
- Each table's projection carries a `projectionRevision`, an integer owned by `floor`. It is set when the table's projection is first created and advances by exactly one each time `floor` commits a content change to that table's projection. The advance uses compare-and-set on the current value. No other module writes it.
- Revisions are compared only within one table. They are never compared with layout versions, assignment versions, other tables' revisions or source-record versions, because those change independently and do not form one chronological sequence.
- `layoutVersion` is an integer owned by `floor` that advances on each successful layout save (§6.10). `assignmentVersion` is an integer owned by `floor` that advances on each successful section-assignment change in the restaurant.
- A client applies a table change only if its revision is exactly one greater than the revision it shows. An equal or lower revision is ignored. A higher revision (a gap) or an unknown table triggers a full refetch of the viewer's scope.
- A full refetch returns the `layoutVersion`, the `assignmentVersion`, and each in-scope table's projection and `projectionRevision`.
- Table IDs are not reused after a table is removed, so a revision sequence is never restarted under the same ID.

**[Proposed, O-39] Layout and assignment change detection.** A table revision alone cannot detect these changes. A table can move from one waiter's section to another's while its own projection stays the same.
- Every `FloorStatusChanged` event carries `layoutVersion` and `assignmentVersion` as well as the table's `projectionRevision`. A client whose known `layoutVersion` or `assignmentVersion` differs from the event's values refetches its scope, even if its table revision sequence looks continuous.
- Committed layout saves and section-assignment changes also emit `FloorLayoutChanged` and `FloorAssignmentChanged`. Each carries the new version and the affected scope (table IDs or waiter IDs). Both are published under the outbox rules and are conditional on O-18.
- Clients never infer a layout or assignment change from a table revision.

**[Proposed, O-39] Snapshot version for AI proposals.**
- A floor snapshot is the read-only input passed to Waiter Assistant AI for one viewer's scope (§4.4). Its version is a **digest**, not a counter.
- The digest covers, in canonical order: the `layoutVersion`; the `assignmentVersion`; the ID and `projectionRevision` of each in-scope table; and, for each in-scope waiter, the open-task count and its revision from `waiter-tasks`.
- Snapshot digests are compared for equality only. They are never ordered, and no digest is compared with a single table's revision.
- Any change to a digest input produces a different digest. This covers layout edits, assignment changes, changes to any in-scope table, and changes to waiter workload.
- Waiting duration is shown with the capture time of the snapshot. Elapsed time alone does not change the digest and does not invalidate a suggestion.
- Acceptance recomputes the digest for the accepting viewer's current scope under the current `StaffContext` (§5.6) and compares it for equality (§6.6). Any difference returns `CONFLICT_STATE` and creates nothing.
- Strict equality can invalidate suggestions more often than strictly necessary. That is accepted: the caller refreshes, and no suggestion is applied on an assumption.

**[Proposed, O-40] Recent changes and the inspection history.** The content of each entry is Proposed. The number of entries returned and their retention are **[Open] O-40**.
- For each committed projection change, `floor` writes one sanitized change-log entry for the table in T5. Each entry records the table, the projection revision, the change kind (for example: line state changed, assistance opened, assistance acknowledged, assistance resolved, session started, session ended, assignment changed), the affected line or request ID, the previous and new state, the actor role (`GUEST`, `SYSTEM`, or the staff role), and the time.
- Entries never contain guest identity, tokens, free text or staff names.
- Inspection returns the most recent entries for one table, within the viewer's scope and under the inspection permissions. The number of entries returned and the retention period are open (O-40).
- The change log is a floor-owned projection. It is not a view of `audit`. `floor` does not read `audit`. No floor component or permission grants access to the full audit stream, and this design adds no read path to it.

**[Decided] Inspection.** Table inspection is Decided. Tapping a table returns, within the viewer's scope, the fields below. Inspection requires `table:session:read` and `order:read:floor`, plus the viewer's floor scope. The fields do not share one approval state, so each is listed separately:
- **Decided core:** whether a guest session is active (never guest identity), the display status, and order lines with their states.
- **[Proposed]:** the sanitized assistance summary (above). It awaits owner confirmation.
- **[Proposed, O-40]:** recent change-log entries. Their number and retention are **[Open] O-40**.
- **[Decided]:** the active waiter account IDs assigned to the table's section are available through the floor layout's section-assignment data.
- **[Open] O-33:** the waiting duration.
- **[Open] O-43:** full assistance-request detail. It is not part of inspection.

Until an Open field is decided, it is not returned. No unresolved field is presented as approved.

**[Decided] Determinism.** Display status is a pure function of the source state it is computed from, and of the rule table above. Identical source state produces identical output on every server, every refetch and every rebuild of the projection. This function has no AI dependency.

**[Decided] Disconnection.** While disconnected, the map shows its last-updated time and is marked stale. On reconnect it refetches the full scope, applying the revision and version rules above. No status is inferred from missed events.

**[Decided] Notifications.** Map changes never create notifications by themselves. Only the conditions in FOUNDATION §1.5 notify.

### 6.10 Floor layout and section assignment

**Status labels.** [Decided]: managers and owners hold layout and assignment authority, human changes only, versioned saves, the active-session removal rule, normalized canvas geometry (O-35), and many-to-many section assignments (O-36). Realtime change signals remain deferred.

- Managers and owners configure dining areas and table positions in the layout editor (`floor:layout:write`). Geometry uses a normalized 0–10000 canvas: `x` and `y` are the top-left origin, width and height are positive canvas units, and rotation is limited to 0/90/180/270 degrees. `level_name` is a display label, not a physical-floor model. These values are not physical measurements.
- Layout is versioned by `layoutVersion` (§6.9). Each save names the `layoutVersion` it was based on. A save against an older version returns `CONFLICT_STATE`. The editor then shows the current layout and keeps the user's draft locally until they resubmit.
- A table with an active guest session cannot be removed or moved to another area until its session has ended (`table:session:end`). Removing a table never deletes its orders, and it does not resolve or delete its assistance requests (§6.5).
- Section assignment (`floor:assignment:write`, managers and owners) is many-to-many: each section may have multiple waiters, and each waiter may serve multiple sections. A table's scope comes from its area's section. Only active waiter memberships in the same outlet may be assigned. Assignment changes advance `assignmentVersion`. No primary waiter, per-table override or handoff behavior is modeled.
- Each successful layout save and section-assignment replacement writes an append-only `floor_management_events` record. Realtime events are deferred; clients refetch to observe changes.
- AI holds no layout or assignment authority. A suggestion may name a table, but assigning a waiter to a section is always a human change.
- Every layout and assignment change is audited with actor, previous and new version, and time.

### 6.11 Next-table recommendation and urgency order

**Status labels.** [Decided]: Waiter Assistant AI may propose a next table, the waiter sees it beside a deterministic list, and humans confirm. [Proposed, O-41, pending owner confirmation]: the `TASK` and `FOCUS` recommendation kinds and the `FOCUS` acceptance rule. Waiting-duration ordering remains open under O-33.

- Waiter Assistant AI (§4.4) receives the viewer's scope snapshot and may propose a `suggestNextTable` output. This is an output of the existing agent, not a new agent.
- The waiter sees the suggestion beside the deterministic urgency list.
- **Recommendation kinds [Proposed, O-41].** Each recommendation record has a `recommendationKind`, fixed at creation by the output schema of the agent:
  - `TASK` (from `suggestTask`). Accepting it requires `task:confirm` and a scope check that the target table session is inside the accepting actor's current scope (§6.6). It creates exactly one `OPEN` operational task. The task is not `CONFIRMED` by acceptance (§6.6).
  - `FOCUS` (from `suggestNextTable`). Accepting it requires that the table is inside the accepting viewer's current scope (`floor:read:assigned` or `floor:read:all`) and that the snapshot digest still matches (§6.9). It changes only the recommendation record's state to `ACCEPTED`. It creates no task, ticket, order line, table state or assignment, and it does not require `task:confirm`. The client may use the acceptance to focus the table's tile. The backend performs no other action.
- The backend reads `recommendationKind` only from the stored record. It never infers an action from the reason code, the suggestion text, the table ID or the presence of a target. An output whose kind does not match its schema is rejected (§4.6).
- Dismissal of either kind is a human action and changes only the recommendation record.
- **Urgency order (deterministic, no AI).** Tables are ordered by display status: `ASSISTANCE` first, then `ORDER_PENDING_SERVICE`, then `FOOD_SERVED`, then `SESSION_NO_ORDER`, then `NO_ACTIVE_SESSION`. Within a status, a longer waiting duration comes first. The table identifier is the final tie-breaker. The placement of partly served tables follows O-33.
- The deterministic list always includes every `ASSISTANCE` table. AI output can add suggestions but cannot remove or reorder a table in a way that hides it.
- The snapshot includes each waiter's open-task count, so suggestions can account for workload. AI cannot reassign tables or tasks on the basis of workload.

---

## 7. Error handling and AI-failure behavior

### 7.1 Error model [Decided]

- Every error has a stable code (for example `VALIDATION_FAILED`, `NOT_FOUND`, `FORBIDDEN`, `CONFLICT_STATE`, `IDEMPOTENCY_MISMATCH`, `RATE_LIMITED`, `INTERNAL`), a safe message, and optional field-level details.
- "Not found" is returned for resources outside the caller's tenant or session, to avoid revealing that they exist.
- Commands are atomic. A failure leaves no partial order, ticket or task.
- No stack traces, SQL messages or internal IDs are returned to clients.

### 7.2 AI failure states

Every agent call resolves to exactly one of: `ACCEPTED`, `REJECTED_INVALID`, `TIMED_OUT`, `UNAVAILABLE` (disabled or adapter error), or `NO_SUGGESTION`. These are the same outcome values recorded in `audit` (§4.0). Callers treat all non-accepted outcomes the same way: the operational flow continues without the suggestion.

Timeouts and budgets are configuration with proposed defaults (O-21).

### 7.3 Per-agent fallback

| Agent | When AI is unavailable |
|---|---|
| Central AI Manager | Returns `UNAVAILABLE` to all callers. |
| Order AI | Guest uses option selectors and plain text instruction. |
| Entertainment AI | Fixed approved game rotation. |
| Waiter Assistant AI | Rule-based tasks and the deterministic urgency order (§6.11). No AI suggestions are shown. |
| Table Assistance AI | Guest selects request type from buttons; free text goes to a general help request. |

### 7.4 Operational failures

| Situation | Behavior |
|---|---|
| Database unavailable | Write commands return `INTERNAL` with no partial state. Guest UI shows "not sent". Read screens show a stale-data warning. |
| Realtime connection lost | Client refetches authoritative state on reconnect. Server state is never inferred from client events. |
| Event consumer fails | Retried on a bounded schedule with the same event ID. Duplicates are skipped through the processed-event record. After the maximum attempts, the event is marked `FAILED_DELIVERY` and surfaces as described in §3.4: manager dashboard, floor flag and a manual redelivery under §3.6. Order submission is not rolled back, because the order is already durable. Values: O-20. |
| Kitchen ticket delayed | Order line shows `SUBMITTED` until the ticket exists. Manager dashboard shows lines older than a threshold (threshold: O-20). |
| Rate limit exceeded on guest endpoints | `RATE_LIMITED` with retry hint. Existing session and orders are unaffected. |
| Table token rotated while a guest session is active | Existing session continues until expiry (O-10); new sessions require the new token. |
| Table session ended with unresolved assistance requests | Requests are kept and stay visible to staff in scope; the table keeps the assistance status (§6.5). Retention and closure policy: O-42. |
| Stale AI proposal | Discarded with `CONFLICT_STATE`; the caller refreshes context. |
| Recommendation accepted after its snapshot digest changed | `CONFLICT_STATE`; nothing is created beyond the unchanged record; the caller refreshes. |
| Floor recomputation with an older source watermark | Write rejected; the trigger is re-queued under O-20 and recomputed from current state. The newer projection is kept (§6.9). |
| Floor map realtime disconnected | Map is marked stale with its last-updated time. The full scope is refetched on reconnect (§6.9). |
| Floor client sees a revision gap, an unknown table, or a changed layout or assignment version | Full refetch of the viewer's scope (§6.9). No status is inferred from the event alone. |
| Layout save against an older version | `CONFLICT_STATE`; the current layout is shown and the draft is kept until resubmitted (§6.10). |

---

## 8. Open decisions

| ID | Question | Recommendation | Affects |
|---|---|---|---|
| O-18 | Durable delivery for kitchen ticket creation: transactional outbox or another mechanism. | Transactional outbox with idempotent consumers, as described in §3.4. Still Open until approved. T1–T4 depend on it. | §3.4, §6.2–§6.4 |
| O-19 | Guest order modification and cancellation rules after submission, and whether any correction to a served line is permitted. | Guest may add lines until `IN_PREPARATION`; only manager cancels after that. | §5.5, §6.4, §5.2 |
| O-20 | Retry count and backoff schedule, the `FAILED_DELIVERY` alert channel, and the kitchen-delay threshold. | Bounded retries and one grouped manager-dashboard entry per failed aggregate (§3.4). No values are set, and none are assumed. | §3.4, §6.9, §7.4 |
| O-21 | AI timeouts, budgets and maximum guest text length. | Configuration with conservative defaults; values to be set. | §4.6, §7.2 |
| O-22 | Enumerated assistance request types and the allergy/safety routing list. | Starter set: waiter, water, bill, help. Safety terms route to a human request. | §4.5, §6.5 |
| O-23 | Station routing model (item-to-station mapping and multi-station items). | One primary station per item. | §6.3 |
| O-24 | Assignment scope: whether a waiter serves lines on any floor or only an assigned floor, and whether waiter tasks are per floor or per waiter. The serving permission itself is decided in §5.5. | Per floor; any waiter with `task:confirm` may act. | §4.4, §5.5, §6.4, §6.6 |
| O-25 | Idempotency key policy for order submission and assistance requests. | Required client-generated key, retained for a fixed window. | §6.2 |
| O-26 | Entertainment content source and whether game results are retained. | Restaurant-approved fixed set; results retained per table session only. | §4.3, §6.7 |
| O-28 | Rate limits and duplicate window for assistance requests per table session. | Collapse duplicate open requests of the same type; numeric limits to be set. | §6.5 |
| O-29 | Whether managers may create or deactivate other manager accounts. | No: owner only, as in §5.4. Delegation to managers would need a recorded decision. | §5.2, §5.4 |
| O-30 | Retention of outbox rows and processed-event records. | Keep until delivery is confirmed, then for an audit window still to be set. | §3.4 |
| O-33 | Display precedence when a table's lines are partly served (proposed: pending service wins over food served), the placement of tables with no order in the urgency order, and the waiting-duration definition. | The rule order in §6.9 and the urgency order in §6.11 are proposals and are not approved. | §6.9, §6.11 |
| O-34 | Confirmed physical occupancy: whether staff may mark a table as occupied, how that differs from an active guest session, and what that record means. Also whether a session with no guests may be ended automatically. | Not decided. Until decided, only active guest sessions are shown, and no label or field claims that guests are seated (§6.9). | §6.9, §6.11 |
| O-35 | Layout geometry model: coordinate system, multi-level properties and maximum layout size. | Not decided. No geometry format is assumed. | §6.10 |
| O-36 | Section assignment model: one or several waiters per section, and table handoff between waiters. | Not decided. Decide before the assigned-waiter display is built. | §6.9, §6.10 |
| O-37 | Whether a `READY` ticket may be cancelled, and how a cancelled ready item is accounted for. | Not permitted until decided (§6.4). | §6.4 |
| O-38 | Whether a manual redelivery restarts the automatic retry budget. | Not decided. O-20 values are also open. | §3.6 |
| O-39 | Floor projection and version model: an event-triggered projection recomputed from current state in one read snapshot, with a source watermark that prevents stale overwrites, per-table revisions, layout and assignment change events, and digest-based snapshot versions (§6.9). The alternative is computing status on every read. | Proposed as in §6.9. The watermark mechanism is not chosen. Conditional on O-18 for its events and transactions. | §3.4 (T5), §4.7, §6.9, §6.10, §6.11 |
| O-40 | Number of change-log entries returned in inspection, and their retention period. | Not set. The change log is sanitized and floor-owned, and it is not a view of `audit`. | §6.9 |
| O-41 | Recommendation kinds: `TASK` (creates one `OPEN` operational task on acceptance with `task:confirm`, which does not confirm the task) and `FOCUS` (records acceptance only, scoped to the viewer's floor scope). | Proposed as in §6.6 and §6.11. Pending owner confirmation. | §4.4, §6.6, §6.11 |
| O-42 | Policy for assistance requests that remain `OPEN` or `ACKNOWLEDGED` after their table session ends: how long they stay, who may close them, and whether they expire. The requirement that they never silently disappear is decided (§6.5). | Not decided. Requests stay visible to staff in scope until resolved. | §6.5, §6.9, §7.4 |
| O-43 | Whether a waiter may read full assistance request detail, including free text, from the floor map or inspection, and through which permission. | Not decided. Floor inspection shows only the sanitized summary. Full detail stays in the assistance module's own screens under its permissions and section scope. | §5.2, §6.9 |

---

## 9. Consistency with FOUNDATION

- The five agents, their authority limits, the AI-failure principle and tenant/outlet scoping in this document match `FOUNDATION.md` §3.2, §4.1, §4.3 and §4.6.
- Permission names and role scope match FOUNDATION §4.3. The canonical permission list is §5.2 of this document, and FOUNDATION §4.3 refers to it.
- Owner and manager AI authority match across documents: managers disable AI features (`ai:feature:disable`); owners enable them and set restaurant-level limits (`ai:feature:enable`, `ai:limits:write`). Deployment-wide ceilings are O-31 (FOUNDATION §4.3, this document §4.8).
- Open decisions use one shared sequence. FOUNDATION §7 holds O-1 to O-17, O-27, O-31 and O-32. This document holds O-18 to O-26, O-28 to O-30 and O-33 to O-43. No ID is reused. The reference to O-28 in FOUNDATION §4.4 points to this document.
- The floor map is described in FOUNDATION §1.2 and §3.3 and detailed in §6.9–§6.11. It adds the `floor` module and no agent. The count of AI agents stays at five.
- FOUNDATION §1.2 cross-references the floor-map open and proposed items: O-33 to O-36 (open), O-39 (proposed), O-40 (open), O-41 (proposed, pending owner confirmation), O-42 and O-43 (open). Every one of those IDs is defined in §8 of this document.
- Floor projection, change-log and version records are outlet-scoped tenant-owned records and are classified as such in FOUNDATION §4.1.
- Recommendation records (§6.6) are the only stored AI output that users act on, and they never change operational state. AI invocations are stored only as audit metadata (§4.0). Current-role verification (§5.6) is referenced from FOUNDATION §4.5. The `ServiceUnit` abstraction is planned from Phase 2; the restaurant MVP begins with `TABLE`.
- Outbox transactions T1–T4 are conditional on O-18, and T5 is conditional on O-39 (§3.4). Neither is presented as an approved decision.
- The manager-first principle (FOUNDATION §1.5) is reflected in §3.4 (manager visibility of failures), §4.0 (human confirmation and agent disablement), §6.5 (collapsed duplicate requests and no silent removal of unresolved requests), and §6.8 (dashboards show only permitted data).