# Vyora — Hospitality Operations Platform

Vyora connects guest QR ordering with restaurant kitchen, waiter, assistance and manager workflows.

## Local development

Requirements: Node.js 24+, PostgreSQL with the repository migrations applied.

### 1. Configure the browser app

Copy `.env.example` to `.env.local` if the API is not running at `http://localhost:4000`. Set `NEXT_PUBLIC_API_BASE_URL` to the API origin reachable by the browser.

### 2. Configure and start the API

Copy `server/env.example` to `server/.env.local`. Fill in the local database URL and the required independent signing secrets. For Google sign-in, also fill in the existing Google OAuth client values and the dedicated OAuth state secret described below. The API start scripts load this file automatically:

```sh
cp server/env.example server/.env.local
npm run api:dev
```

If `server/.env.local` already exists, do not overwrite it with the template; add only the missing settings. The file is ignored by Git. Device and network verification are disabled only for local development. Production defaults to required verification and currently fails closed until real verification providers are configured.

Device and network verification are disabled only for local development. Production defaults to required verification and currently fails closed until real verification providers are configured.

### 3. Start the web app

In a second terminal:

```sh
npm run dev
```

Open `http://localhost:3000` for the staff sign-in workspace. Guest QR URLs use `/t/<qr-secret>`.

### Current operational surfaces

- Guest QR: session initialization, live menu, customization, order submission, order status polling and service requests.
- Kitchen: station-scoped tickets, start preparation and mark ready.
- Waiter: assigned task queue, confirm/complete tasks and assistance queue.
- Owner/manager: outlet-scoped dashboard, floor status and assistance queue.

Staff sign-in requires an existing staff account and active outlet membership. Guest QR access requires an active QR credential already provisioned for the service unit. The current workspace does not yet include account creation, menu authoring, table/QR provisioning or billing/payment setup screens.

The UI polls operational read endpoints every five seconds; it does not claim push-based realtime delivery. Financial analytics remain unavailable until verified financial records and their read models are implemented.

## Verification

```sh
npm test
npm run typecheck
npm run api:typecheck
```

PostgreSQL integration tests require `TEST_DATABASE_URL` pointing to a disposable loopback database whose name clearly contains `test`. Do not point integration cleanup tests at production or a shared database.

## Vyora Staff ID Registry

The API composes a privacy-preserving Staff ID Registry. It stores only tenant-scoped HMAC-SHA-256 fingerprints of Staff IDs and Owner Activation IDs; the original identifiers are returned only at issuance and are not persisted. Independent activation secrets are generated from 192 bits of randomness and stored as Argon2id hashes. The registry key is configured with `STAFF_ID_HMAC_SECRET` (at least 32 bytes), must be kept private and stable, and must be backed up securely: losing or changing it without a planned key migration makes existing identifiers unverifiable. The current registry contract supports Vyora-issued Staff invitations and Owner Activation issuance/redemption against an already-created active staff account. Manager distribution and new-account registration are separate later integration steps; no public issuance route is exposed in this batch.

## Staff Google and Apple sign-in (optional provider setup)

Google and Apple authorization-code sign-in are wired into the staff login page. A provider identity can sign in only when its provider subject has already been explicitly linked to an existing Vyora staff account. Provider email is metadata only: it is never used to discover or automatically link a staff account. OAuth sign-in does not create tenants, staff accounts, outlet memberships or roles.

### Google local setup

1. Use the existing Google Cloud OAuth client (previously named `Vyora Web Client 2`). Do not create a replacement client.
2. Add this exact **Authorized redirect URI** to that OAuth client for local development:

   `http://localhost:4000/api/v1/staff/oauth/google/callback`

3. Copy `server/env.example` to `server/.env.local` and fill in the existing Google client ID and client secret locally. Generate a separate `OAUTH_STATE_SECRET` of at least 32 bytes; it is not the Google client secret. Keep `server/.env.local` private and never commit it.
4. Set the API's existing required database and signing environment values in the same file, or export them in the API terminal.
5. Start the API with `npm run api:dev`. The script loads `server/.env.local` automatically. The frontend continues to use `NEXT_PUBLIC_API_BASE_URL=http://localhost:4000` from `.env.local` at the repository root (or its existing default).

The Google callback must exactly match the URI registered in Google Cloud Console. If the Google OAuth consent screen is in Testing mode, the Google account used for the test must be added as a test user. Do not paste client secrets into chat, source files, or GitHub.

### OAuth behavior

The Google callback uses S256 PKCE. Apple uses its exact HTTPS callback `/api/v1/staff/oauth/apple/callback` with `form_post` response mode; Apple callback domains must be registered and verified with Apple. Start a sign-in redirect at `GET /api/v1/staff/oauth/google/start` or `GET /api/v1/staff/oauth/apple/start`. An already authenticated staff member can start explicit identity linking with `?intent=link`. The callback creates a standard Vyora staff session only when the verified provider subject is already linked; otherwise it redirects with a `not-linked` result. An unlinked Google account must first be linked from an authenticated Vyora account. Provider credentials are optional; when Google is not configured, its start endpoint returns HTTP 503. Never commit provider secrets or private keys.
