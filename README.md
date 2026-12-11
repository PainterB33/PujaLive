# PujaLive

A real-time penny-auction ("puja") platform: users publish items, others bid in
live rooms over Server-Sent Events, the highest bidder wins and pays a small
entry fee. Built as a portfolio project — **zero real money**, Stripe sandbox
only.

- **Live demo:** https://pujalive.onrender.com
- **Docs:** [Architecture](docs/) · [ADRs](docs/adr) · [Evidence](docs/evidence)
- **License:** [MIT](LICENSE)

> Status: **Phase F4 (test payments) complete** — accounts, auction
> publishing/listing, photos, consistent bidding, automatic closing, the SSE
> stream, the live room UI and the winner payment flow (hosted checkout +
> signed webhook) are live. Email and demo data arrive in later phases.

## Features

Implemented through F3:

- Same-origin deployment: one Docker image serves the REST API **and** the
  Angular SPA (API under `/api`, SPA fallback to `index.html`).
- `GET /api/health` → `{ status, db, time }` (used as the Render health check).
- `GET /config.json` → runtime frontend config (`apiBaseUrl`), no build-time
  URLs.
- Auction SSE stream `GET /api/auctions/:id/stream` (snapshot, `bid`,
  `status`, `viewers`, heartbeat) backed by the in-memory `SseHub`.
- **Live room (F3):** scoreboard price/leader, skew-corrected countdown from
  `serverNow`, last-20 bid book, viewer count, connection indicator and an
  authenticated bid form with translated rejections. `EventSource`
  reconnects automatically and every `snapshot` replaces the client state.
- Database sessions-ready schema foundation: Drizzle + versioned SQL
  migrations applied at boot under a Postgres advisory lock.
- i18n: Transloco with `es`/`en`, runtime language switch, self-hosted
  Barlow/IBM Plex fonts (no CDN, CSP `self`).
- Security baseline: Helmet CSP, whitelist CORS with credentials, `Origin`
  check on mutating methods (CSRF defense), Zod-validated env that fails fast.
- **Accounts (F1):** register/login/logout/`me` with argon2id hashing,
  opaque HttpOnly sessions, generated unique aliases, per-IP and per-account
  rate limits, `/auth/demo` route (enabled by `DEMO_MODE_ENABLED`).
- **Auctions (F1):** create/edit/cancel/list/detail with effective-status
  derivation, RBAC on ownership (RN-08: scheduled-only edits), text/category/
  status filters, pagination, `serverNow` for skew-corrected countdowns.
- **Photos (F1):** multipart upload → `sharp` pipeline (real-type sniffing,
  ≤ 2 MB, ≤ 1280 px, WebP, EXIF stripped) → `PhotoStorage` port with `local`
  and `cloudinary` adapters; `/uploads` served only in local mode.
- **Bidding (F2):** `POST /api/auctions/:id/bids` — pure domain rules
  (RN-02/03/04/06/10) evaluated inside a single `SELECT … FOR UPDATE`
  transaction that serializes simultaneous bids (RN-05); accepted bids get a
  contiguous `seq`, extend the close to +30 s inside the last 30 s (RN-06),
  and publish domain events **after commit** via the `EventPublisher` port.
- **Closing (F2):** derived status + idempotent sweeper (`SWEEPER_INTERVAL_MS`,
  immediate pass at boot) materializes `scheduled→live`, closes auctions with
  winner = last bidder and a `pending` payment due `closes_at + 24 h` (RN-09),
  expires overdue payments and deletes expired sessions. A late bid also
  finalizes the auction and is rejected `BID_TOO_LATE` even with the sweeper
  stopped (RF-007).
- **Bid safety (F2):** per-user rate limit (20 bids / 10 s keyed by session),
  uniform `{ error: { code } }` rejections, and an audit record
  (`bid.accepted`/`bid.rejected` with ids, result and reason code, no secrets)
  for every attempt (RNF-009, RNF-015).
- **Payments (F4):** `POST /api/auctions/:id/pay` (winner-only, `pending` and
  not past `due_at`) creates a hosted Stripe Checkout session in COP — capped
  at `due_at` so it cannot outlive the 24 h window — and returns the redirect
  URL. `POST /api/webhooks/stripe` verifies the signature over the **raw
  body**, records the event id in `payment_events` (repeats are 200 no-ops)
  and only then applies `pending → paid` after checking amount, currency and
  metadata. Rejected/abandoned checkouts stay `pending` and retryable; a
  fake provider (`PAYMENT_PROVIDER=fake`) powers local dev, tests and E2E,
  including a simulated hosted-checkout page. The auction detail exposes the
  payment state to winner and seller only, with a visible **"Dinero de
  prueba / Test money"** notice; the return page only reads a query flag and
  never decides payment state. Every attempt logs ids + reason (RNF-015).
- Frontend "scoreboard" identity (v1.1 design): lot-ticket cards, live-room
  detail with countdown, auth pages, full es/en copy.

Known limits (free tiers): Render sleeps the service after ~15 min idle
(cold start up to ~1 min), Neon scales to zero after ~5 min, local photo
storage is ephemeral on Render (`PHOTO_STORAGE=cloudinary` for production).

## Tech stack

| Layer             | Technology                                                       | Version        | Used for                                | Why                                                      |
| ----------------- | ---------------------------------------------------------------- | -------------- | --------------------------------------- | -------------------------------------------------------- |
| Language          | TypeScript (strict) on Node.js                                   | TS 6 / Node 26 | Backend + build tooling                 | Type safety end-to-end, single runtime                   |
| Backend framework | Fastify                                                          | 5.12           | HTTP API, SSE, static SPA               | Fast, schema-first, great TS support                     |
| Validation        | Zod + fastify-type-provider-zod                                  | 4.6 / 7.0      | Request payloads, env vars              | One schema language for inputs and config                |
| Database          | PostgreSQL                                                       | 17             | System of record                        | Relational data, row locks, `timestamptz`                |
| ORM / migrations  | Drizzle ORM + drizzle-kit                                        | 0.45 / 0.31    | Typed queries, versioned SQL migrations | SQL-first, explicit migrations, light runtime            |
| DB driver         | `pg`                                                             | 8.23           | Postgres connectivity                   | Standard, supports `SELECT … FOR UPDATE`                 |
| Frontend          | Angular (standalone + signals)                                   | 21             | SPA                                     | Enterprise-grade, signals simplify state                 |
| i18n              | Transloco                                                        | 8.4            | es/en runtime switching                 | HTTP-loaded translations, no rebuild                     |
| Realtime          | SSE (`EventSource`)                                              | native         | Live updates                            | One-directional push fits auction feeds; simpler than WS |
| Security HTTP     | @fastify/helmet, @fastify/cors, @fastify/cookie, @fastify/static | —              | Headers, CORS, cookies, SPA             | Battle-tested Fastify plugins                            |
| Auth              | DB sessions + argon2id                                           | 0.45           | Login, sessions                         | Opaque server-side sessions, no JWT                      |
| Photos            | sharp + file-type + Cloudinary                                   | 0.35           | Upload validation/storage               | Free tier, survives redeploys                            |
| Payments          | Stripe Checkout (test mode)                                      | 23.2           | Entry-fee payments                      | Hosted checkout = card data never touches us             |
| Email             | Brevo REST API _(F6)_                                            | —              | Transactional mail                      | Free tier, HTTPS-only (Render blocks SMTP)               |
| Tests             | Vitest + Testcontainers _(F2+)_                                  | 5.1            | Unit/integration tests                  | Fast, real Postgres via containers                       |
| E2E               | Playwright _(F6)_                                                | —              | One browser test                        | Real browser verification                                |
| Quality           | ESLint + Prettier + `tsc --noEmit`                               | —              | Lint/format/typecheck                   | CI-enforced                                              |
| Containers        | Docker multi-stage + Compose                                     | —              | Same image local & cloud                | Non-root final image, `compose up` runs all              |
| CI                | GitHub Actions + Dependabot + gitleaks                           | —              | Lint, typecheck, tests, build, secrets  | Every commit verified, secrets scanned                   |
| Deploy            | Render (Docker web service)                                      | free           | Hosts API + SPA                         | Single origin avoids Safari cookie issues                |
| DB cloud          | Neon                                                             | free           | Managed Postgres                        | Free Postgres that doesn't expire (Render's does)        |
| Object storage    | Cloudinary _(F1)_                                                | free           | Auction photos                          | Free tier ≈ 25 credits/month                             |
| Email cloud       | Brevo _(F4)_                                                     | free           | Transactional email                     | ≈ 300 emails/day free                                    |
| Payments cloud    | Stripe                                                           | test mode      | Sandbox payments                        | No real money, full flow testable                        |

## Architecture & patterns

Light hexagonal architecture (`domain` → `application` → `infrastructure`),
enforced by `backend/test/architecture.test.ts` in CI.

| Pattern                            | Where it lives                                           | Why                                                |
| ---------------------------------- | -------------------------------------------------------- | -------------------------------------------------- |
| Hexagonal (ports & adapters)       | `backend/src/{domain,application,infrastructure}`        | Business rules isolated from frameworks/IO         |
| Composition root / manual DI       | `backend/src/main.ts`                                    | Explicit wiring, easy fakes in tests               |
| Use cases / application services   | `backend/src/application/`                               | One class per user action                          |
| Repository                         | `backend/src/infrastructure/db/`                         | Data access behind functions receiving a tx        |
| Adapter (external providers)       | `backend/src/infrastructure/{payments,email,photos,sse}` | Stripe/Brevo/Cloudinary/SSE hub swappable          |
| Pure domain + value objects        | `backend/src/domain/` (`Money` in F1)                    | Rules RN-xx testable without IO                    |
| Config by environment (12-factor)  | `backend/src/config/env.ts`                              | Same artifact runs anywhere; fails fast on bad env |
| Test doubles (fakes)               | `backend/test/`, fake adapters                           | Deterministic tests, no network                    |
| SSE pub/sub hub                    | `backend/src/infrastructure/sse/sse-hub.ts`              | Fan-out live events to connected clients           |
| Feature folders + signals          | `frontend/src/app/features/`, `core/`                    | Angular standalone, signal-based UI state          |
| Self-hosted design tokens          | `frontend/src/styles/`                                   | Closed palette/typography, no CDN (CSP `self`)     |
| Domain events after commit         | `backend/src/application/bids.ts`, `sweeper.ts`          | Clients never see uncommitted state                |
| Idempotency by event id            | `payment_events` PK + `application/payments.ts`          | Stripe retries can't double-credit                 |
| Derived state + idempotent sweeper | `backend/src/application/sweeper.ts` _(F2)_              | Server that sleeps still ends auctions correctly   |
| Pessimistic row locking            | `SELECT … FOR UPDATE` in bids _(F2)_                     | Simultaneous bids serialize safely                 |

## Project structure

```
backend/
  src/
    domain/               # Pure rules, error codes (no IO/framework imports)
    application/          # Use cases + ports (auth, auctions, bids, sweeper)
    infrastructure/
      config/env.ts       # Zod env validation — fails fast with clear messages
      db/                 # Drizzle schema, client, advisory-locked migrator
      http/               # Fastify app: security, CORS, origin check, SPA, routes
      sse/ photos/ payments/ email/ clock/   # Adapters (email arrives in F6)
    main.ts               # Composition root: migrations → db → app → listen
  drizzle/                # Versioned SQL migrations
  test/                   # Vitest: unit, integration, architecture rules
  scripts/load-test.ts    # RNF-007 SSE latency probe (local + remote)
frontend/
  src/app/
    core/auth/            # Session state (HttpOnly cookie), guard
    core/config/          # Runtime config loader (fetches /config.json)
    core/format/          # COP/dates/countdown formatting (es/en)
    core/http/            # API client + credentials interceptor + error envelope
    core/i18n/            # Transloco setup + language service (es/en)
    features/
      auctions/           # List, live room (SSE + bid form), create/edit form
      auth/               # Login + register pages
Dockerfile                # Multi-stage: build front+back → non-root runtime
docker-compose.yml       # Postgres 17 + app, one command runs everything
.github/workflows/ci.yml  # lint, typecheck, tests, builds, gitleaks
.github/dependabot.yml    # Weekly dependency updates (14-day cooldown)
docs/adr/ docs/evidence/  # Architecture decisions & measured results
```

## Running it

Prerequisites: Docker Desktop (or Docker + Compose plugin).

```bash
docker compose up --build
```

Then open http://localhost:3000 — the Angular app loads the auction list. Sign
up (or use the demo login — enabled in compose) to publish lots.
`docker compose down` stops it; `down -v` also wipes the DB **and** the local
uploads volume (photos).

Without Docker: copy `.env.example` to `.env`, point `DATABASE_URL` at any
Postgres, then `npm --prefix backend run dev` (API on :3000; it also serves a
previously built SPA if `backend/public/index.html` exists). Load demo data with
`npm --prefix backend run seed` — idempotent: 8 demo accounts and 24 auctions
across scheduled/live/ended/cancelled states, with generated category photos
uploaded through `PhotoStorage`.

### Load & resilience probes

```bash
cd backend
npm run load-test   # RNF-007: 50 SSE clients + bids → docs/evidence/f3-rnf007-*
LOAD_TEST_TARGET=remote \
LOAD_TEST_BASE_URL=https://pujalive.onrender.com \
npm run load-test   # cloud run: same probe, published without a threshold
npx vitest run test/resilience.test.ts   # RNF-008: restart mid-auction → docs/evidence/f3-rnf008-*
```

`LOAD_TEST_CLIENTS`, `LOAD_TEST_BIDS` and `LOAD_TEST_BIDDER_SESSIONS` tune the
probe; the local mode boots its own Postgres via Testcontainers with fake
adapters, while `remote` registers throwaway users through the public API.

## Configuration

All variables are documented in [.env.example](.env.example). Required in
production: `NODE_ENV`, `DATABASE_URL`, `APP_BASE_URL`, `PAYMENT_PROVIDER`,
`EMAIL_PROVIDER`, `PHOTO_STORAGE`, `COOKIE_SECURE=true`. Highlights:

| Variable                                      | Required    | Purpose                                                                  |
| --------------------------------------------- | ----------- | ------------------------------------------------------------------------ |
| `DATABASE_URL` / `MIGRATION_DATABASE_URL`     | yes / no    | App pool (Neon pooled) / direct URL for migrations                       |
| `APP_BASE_URL`                                | yes         | Public URL — drives Origin checks, email/payment links                   |
| `CORS_ALLOWED_ORIGINS`                        | no          | Comma-separated whitelist; empty = same-origin only                      |
| `PUBLIC_API_BASE_URL`                         | no          | API base for the front via `/config.json`; empty = `/api`                |
| `COOKIE_SECURE` / `COOKIE_SAMESITE`           | prod / no   | `none` requires `Secure=true` or boot fails                              |
| `PAYMENT_PROVIDER`                            | yes         | `stripe` / `wompi` / `fake` (`fake` needs `ALLOW_FAKE_PAYMENTS` in prod) |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | if `stripe` | Test-mode keys; webhook secret from the dashboard endpoint               |
| `PHOTO_STORAGE`                               | yes         | `cloudinary` / `local` (+ `LOCAL_UPLOAD_DIR` or `CLOUDINARY_URL`)        |
| `EMAIL_PROVIDER`                              | yes         | `brevo` / `console`                                                      |
| `TRUST_PROXY`                                 | no          | `true` behind Render's proxy for real client IPs                         |

Invalid combos (missing var, `SameSite=none` without `Secure`, fake payments in
prod…) make the server **refuse to boot** with a message naming the variable.

## Tests

```bash
cd backend && npm test      # Vitest: env validation, CORS, health, SPA, migrations (Testcontainers)
cd frontend && npm test     # Vitest via Angular builder
npm run lint && npm run typecheck   # both packages, enforced in CI
```

Current coverage: env-var validation edge cases, CORS whitelist + preflight +
Origin-check CSRF guard, health endpoint, SSE stream, SPA static hosting +
fallback, Drizzle migrations on a real Postgres container, hexagonal
dependency rules, auth flows (register/login/logout/me, demo flag, rate
limits), auction CRUD with ownership/state authorization and photo
validation (>2 MB, fake types, foreign `photo_url`), the PlaceBid use case
(accept/reject paths, live materialization, late-close finalization), the
state sweeper (live/close transitions, payment + session expiry), the bids
route (auth, rejection codes, per-user 429), the SSE stream (snapshot, `bid`,
`status`, `viewers`, alias-only payloads), the payment flow end-to-end on real
Postgres (winner-only pay, fake hosted checkout, signed-webhook idempotency,
amount/currency/metadata mismatch, declined-payment retry, RNF-015 log
records), the Stripe adapter (COP centavos conversion, `expires_at` clamping,
signature verification) and the RNF-008 restart probe.
**RNF-006 concurrency evidence:** 50 simultaneous bids × 100 repetitions, all
invariants held —
[docs/evidence/f2-rnf006-concurrency.md](docs/evidence/f2-rnf006-concurrency.md).
**RNF-007 latency:** 50 clients, p95 ≈ 40 ms local (< 1 s target) —
[docs/evidence/f3-rnf007-latency-local.json](docs/evidence/f3-rnf007-latency-local.json).
Cloud run on Render (published without a threshold): p95 ≈ 284 ms —
[docs/evidence/f3-rnf007-latency-remote.json](docs/evidence/f3-rnf007-latency-remote.json).
**RNF-008 resilience:** backend restart mid-auction, bids preserved and clients
reconnected in ~200 ms (< 15 s) —
[docs/evidence/f3-rnf008-resilience.md](docs/evidence/f3-rnf008-resilience.md).

## Deployment

- **Compute:** Render free web service (Docker), health check `/api/health`.
  Each phase ships on its own branch (`phase/fN-*`); point the Render service
  at the branch to deploy it, or merge to `main` and track that.
  Live at https://pujalive.onrender.com (tracks the merged phase branch).
- **Realtime (F3):** the SSE hub is in-memory, so keep **one** Render instance.
  `EventSource` reconnects by itself after cold starts/restarts and each
  reconnect gets a fresh `snapshot` (RNF-008). No extra proxy config is needed;
  `TRUST_PROXY=true` keeps real client IPs for rate limits.
- **Database:** Neon free Postgres — pooled URL in `DATABASE_URL`, direct URL
  in `MIGRATION_DATABASE_URL` (advisory locks don't survive PgBouncer).
- **Payments (F4):** with `PAYMENT_PROVIDER=stripe`, create a webhook endpoint
  in the Stripe dashboard (test mode): `https://<host>/api/webhooks/stripe`,
  events `checkout.session.completed` and
  `checkout.session.async_payment_failed`/`_succeeded`; copy its signing
  secret into `STRIPE_WEBHOOK_SECRET` together with the test `STRIPE_SECRET_KEY`.
  Checkout sessions are capped at the payment `due_at` (Stripe allows
  30 min–24 h). Verify with a test card (`4242 4242 4242 4242`) and close the
  browser before the return — the webhook still marks the payment `paid`.
  For the public demo keep `PAYMENT_PROVIDER=fake` + `ALLOW_FAKE_PAYMENTS=true`.
- **Env:** see the Render dashboard env group; key prod values:
  `NODE_ENV=production`, `TRUST_PROXY=true`, `COOKIE_SECURE=true`,
  `APP_BASE_URL=https://pujalive.onrender.com`, same-origin defaults elsewhere.
  For the public demo keep `PAYMENT_PROVIDER=fake` + `ALLOW_FAKE_PAYMENTS=true`,
  `EMAIL_PROVIDER=console`, `DEMO_MODE_ENABLED=true` and
  `PHOTO_STORAGE=cloudinary` + `CLOUDINARY_URL` (local disk is ephemeral).

Free-tier caveats: service sleeps after ~15 min idle (first hit takes up to
~1 min), ephemeral disk (use `PHOTO_STORAGE=cloudinary` in production), Neon cold queries
after ~5 min idle. Measured metrics: [docs/evidence/f0-deployment-metrics.md](docs/evidence/f0-deployment-metrics.md).

## Security

- Opaque DB sessions in HttpOnly cookies (argon2id password hashing) — no JWT.
- Helmet CSP (`default-src 'self'`, no plugins), CORS whitelist with credentials.
- `Origin`/`Referer` check on every mutating request → 403 `FORBIDDEN_ORIGIN`.
- Zod validation on all inputs; Postgres parameterized queries via Drizzle.
- Card data never touches our servers (Stripe hosted Checkout, F4); webhook
  signatures verified over the raw body, event-id idempotency, amount /
  currency / metadata re-checked before `pending → paid`.
- Secrets scanning with gitleaks in CI; `.env*` gitignored; public repo rules.

## License & attribution

[MIT](LICENSE) © PujaLive contributors. Built with Angular, Fastify, Drizzle,
PostgreSQL/Neon, Render, Transloco and Vitest.
