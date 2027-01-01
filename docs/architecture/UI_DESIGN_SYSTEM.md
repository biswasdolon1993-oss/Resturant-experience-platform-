# Stage 1.18 — UI & CSS Design System

Status: **Decided visual and interaction specification**. This document defines the visual language and primary navigation model for the browser-based guest, staff and owner/manager experiences. It does not by itself install frontend dependencies or create a runnable application.

## 1. Design direction

**MIDNIGHT VELVET & CHAMPAGNE** — a restrained, editorial hospitality interface with high operational clarity.

- Canvas: deep obsidian `#090A0F`.
- Surfaces: matte slate `#12141D` and raised slate `#191C28`.
- Elevated slide panels: `bg-[#0D0F17]/90` with `backdrop-blur-xl`.
- Hairline borders: 1px, `rgba(255, 255, 255, 0.08)`.
- Primary accent: brushed Champagne Gold `#E5B96F`.
- Secondary icon/text metal: Platinum `#E2E8F0`.
- Operational states: assistance/urgent `#EF4444`; pending/preparing `#F59E0B`; served/verified `#10B981`; idle `#64748B`.
- Active cards may use subtle gold corner-tick accents. Keep ornamentation restrained and never let it obscure state or action.

## 2. Strict zero-emoji and icon policy

- **No emojis anywhere in product UI**: navigation, docks, buttons, badges, alerts, empty states, notifications, labels or content illustrations.
- Use minimal geometric vector icons with a consistent **1.5px stroke**, preferably inline SVG or `lucide-react`.
- Icon colors are Champagne Gold (`#E5B96F`) or Platinum (`#E2E8F0`); semantic status colors may be used for status indicators where necessary.
- Icons must have accessible names when they communicate meaning. Decorative icons must be hidden from assistive technology.
- Do not rely on color alone to communicate a service-unit state; include a text label or distinct shape/marker.

## 3. Typography

Load fonts through Next.js `next/font/google` when the Next.js application scaffold is introduced.

- **Display / luxury headings:** Cormorant Garamond, semibold/bold. Use for restaurant and hotel names, dish titles and executive KPI figures.
- **Interface / controls:** Plus Jakarta Sans. Use for navigation, body text, forms, buttons, operational data and labels.
- **Numeric data:** use tabular numerals for every price, currency amount, quantity, metric and elapsed timer.
- **Dock labels and status micro-labels:** `text-[11px] font-medium uppercase tracking-[0.14em]` (or the equivalent design token).
- Preserve legibility at mobile sizes and at kitchen-display viewing distance. Do not use display serif for dense operational data.

## 4. Tactical Game-Dock navigation

Replace traditional nested text-menu navigation as the primary navigation pattern with floating, glassmorphic action docks. The interaction should feel like a focused game HUD: a small set of large icon-plus-label action tiles opens a dedicated drawer, sheet or full view.

- Docks are compact, persistent and context-aware; they must not cover critical content, order actions or system status.
- Each tile has a clear label and a large touch target. Mobile primary actions must be at least 56px high.
- Selecting a tile opens its dedicated view using a smooth, restrained slide transition. Use a bottom sheet on guest mobile where appropriate and a slide-over panel for owner/manager detail.
- Slide panels use the defined glass surface, hairline border and backdrop blur. Provide an obvious close/back action, keyboard focus management, Escape handling where appropriate, and reduced-motion behavior.
- Keep the number of dock destinations fixed to the role-specific sets below. Do not add nested menus as a substitute for the dock.

### 4.1 Guest mobile dock — four tiles

The guest dock has exactly four primary destinations:

| Tile | Opens | Required behavior |
|---|---|---|
| **MENU** | Interactive menu | Browse categories and items; open a customization bottom sheet for portion, spice, add-ons and special instructions. Show server-validated prices and availability. |
| **TRACK** | Live order | Show the order status stepper (Pending → Accepted → Preparing → Ready → Served) and a preparation timer when authoritative timing data is available. |
| **LOUNGE** | Waiting entertainment | Local-first mini-games and trivia. Games do not affect orders, money, service priority or operational state. No paid API or cloud AI dependency. |
| **CONCIERGE** | Assistance | Four clear actions: Water, Waiter, Bill and Other. Requests are submitted to the backend and shown with their actual server state. |

The guest experience remains browser-based and QR-launched; no app installation or guest account is required for the MVP. The dock must not hide the order review/confirmation action.

### 4.2 Owner and hotel manager command dock — five tiles

The owner/manager dock has exactly five primary destinations:

| Tile | Opens | Required behavior |
|---|---|---|
| **FLOOR** | Floor map | Show service-unit tiles using backend-derived red/amber/green/gray states. Distinguish active guest session without an order from no active session using explicit labels and a non-color cue. |
| **STATS** | Revenue and operations | Show a one-tap segmented **DAY | MONTH | YEAR** switcher. Display revenue, AI upsell attribution, occupancy or active-unit utilization, table turnover and order volume for the selected period. |
| **VAULT** | Cost and money management | Show food/ingredient cost, net profit margin, discount and void leakage, and net cash flow. Clearly identify unavailable, estimated or incomplete source data. |
| **ORDERS** | Order operations | Show current and historical order work appropriate to the manager's permissions, with server-derived statuses and permitted actions. |
| **AI CORE** | AI Co-Founder | Show advisory shift audits and operational recommendations with supporting reasons/data freshness and a clear human-confirmation step for consequential actions. AI never mutates operational state directly. |

The STATS period switcher must be immediately visible within STATS and update the displayed period through a single selection. All metrics must be scoped by tenant/outlet and derived from authoritative backend queries. AI upsell attribution must be labelled as attributed/recorded impact, not presented as causal proof unless the measurement method supports that claim.

**Occupancy integrity:** never infer confirmed physical occupancy from a QR session, order, or green/served status. If confirmed occupancy data is not available, label the metric as active sessions, occupied service units (only if verified), or utilization proxy. Hotel room occupancy must use verified room-status data, not table-session heuristics.

## 5. Service-unit status language

Use these semantic states consistently across floor maps, cards, task summaries and status tags:

- **Red — Assistance required:** an unresolved request requiring attention.
- **Amber — Pending service:** order or service work awaiting action / in preparation, according to the backend projection.
- **Green — Served / verified:** the backend confirms the relevant service milestone. Green does not imply that a guest is physically present or eating.
- **Gray — Idle:** always pair with a precise label distinguishing “Guest session active · No order” from “No active session”.

Status precedence, projection freshness and the source of truth remain backend decisions. The UI must display stale/unknown state honestly rather than guessing.

## 6. Interaction and accessibility standards

- Minimum 56px touch targets for primary guest and waiter actions; maintain adequate spacing between adjacent controls.
- Use clear pressed, selected, disabled, loading and error states without emoji or decorative noise.
- Provide visible keyboard focus, semantic buttons/landmarks, accessible names, and focus trapping/restoration for modal drawers and sheets.
- Respect `prefers-reduced-motion`; slide transitions must become minimal or immediate.
- Do not communicate urgency or success by color alone.
- Use tabular numerals for prices, currency, quantities, KPIs and timers.
- Keep the guest dock usable with one hand and ensure it does not obscure sticky order summaries or confirmation controls.
- Kitchen screens remain a separate high-contrast operational surface; the dock specification must not reduce ticket readability at distance.

## 7. Data authority and product constraints

- Backend responses remain authoritative for price, availability, permissions, order state, assistance state, revenue, cost, margin, cash flow and service-unit state.
- The frontend may format and present values but must not invent financial calculations, override server prices, or promote a client-side estimate as verified data.
- AI Core is advisory. A human with the required permission confirms consequential changes; the AI cannot write directly to the database or change operational state.
- Keep the initial implementation ₹0-first: no paid UI library, paid icon service, paid font service or paid analytics dependency. Google fonts are loaded through the Next.js font integration specified above; evaluate build-time network behavior and provide a reliable local/system fallback before production deployment.
- This specification does not authorize adding dependencies, creating external accounts, merging to `main` or deploying.

## 8. Implementation sequence

1. Establish the Next.js + React + TypeScript + Tailwind application scaffold and connect the existing global tokens and primitives.
2. Add shared dock, icon, drawer and segmented-control primitives.
3. Implement the guest four-tile dock and its views.
4. Implement the owner/manager five-tile dock, floor map, STATS period switcher and VAULT views.
5. Add role/permission-aware navigation, authoritative data loading, accessibility and responsive interaction tests.

Build in small reviewable batches. The current design-token and primitive files are a foundation only; they do not constitute a running UI.
