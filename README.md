# Vyora — Hospitality Operations Platform

Vyora connects guest QR ordering with restaurant kitchen, waiter, assistance and manager workflows.

## Local development

Requirements: Node.js 24+, PostgreSQL with the repository migrations applied.

### 1. Configure the browser app

Copy `.env.example` to `.env.local` if the API is not running at `http://localhost:4000`. Set `NEXT_PUBLIC_API_BASE_URL` to the API origin reachable by the browser.

### 2. Start the API

In the API terminal, export the local development settings (replace the database name and secrets with your own local values):

```sh
export NODE_ENV=development
export HOST=0.0.0.0
export PORT=4000
export DATABASE_URL='postgresql://USER@localhost/LOCAL_DATABASE'
export GUEST_SESSION_SIGNING_SECRET='replace-with-at-least-32-random-bytes'
export STAFF_WEB_ORIGINS='http://localhost:3000'
export DEVICE_VERIFICATION_MODE=disabled
export NETWORK_VERIFICATION_MODE=disabled
npm run api:dev
```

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
