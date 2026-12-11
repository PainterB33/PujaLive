# PujaLive

![CI](https://github.com/PainterB33/PujaLive/actions/workflows/ci.yml/badge.svg?branch=main)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A real-time penny-auction ("puja") platform: users publish items, others bid in
live rooms over Server-Sent Events, the highest bidder wins and pays a small
entry fee. Built as a portfolio project — **zero real money**, Stripe sandbox
only.

![Demo de PujaLive](docs/evidence/demo.gif)

- **Live demo:** https://pujalive.onrender.com
- **Demo video:** [docs/evidence/demo.gif](docs/evidence/demo.gif) · script: [docs/evidence/demo-script.md](docs/evidence/demo-script.md)
- **Docs:** [Architecture](ARCHITECTURE.md) · [ADRs](docs/adr) · [Evidence](docs/evidence)
- **Español:** [README.es.md](README.es.md)
- **License:** [MIT](LICENSE)

> **v1.0** — all planned features are implemented: accounts, auction
> publishing/listing, photos, consistent bidding, automatic closing, the SSE
> live room, test payments, demo mode, auction registrations with email and
> in-app start notices, and demo bidders. Demo video script:
> [docs/evidence/demo-script.md](docs/evidence/demo-script.md).

## Features

- Same-origin deployment: one Docker image serves the REST API **and** the
  Angular SPA (API under `/api`, SPA fallback to `index.html`).
- `GET /api/health` → `{ status, db, time }` (used as the Render health check).
- `GET /config.json` → runtime frontend config (`apiBaseUrl`), no build-time
  URLs.
- Auction SSE stream `GET /api/auctions/:id/stream` (snapshot, `bid`,
  `status`, `viewers`, heartbeat) backed by the in-memory `SseHub`.
- **Live room:** scoreboard price/leader, skew-corrected countdown from
  `serverNow`, last-20 bid book, viewer count, connection indicator and an
  authenticated bid form with translated rejections. `EventSource`
  reconnects automatically and every `snapshot` replaces the client state.
- Database schema with Drizzle + versioned SQL migrations applied at boot
  under a Postgres advisory lock.
- i18n: Transloco with `es`/`en`, runtime language switch, self-hosted
  Barlow/IBM Plex fonts (no CDN, CSP `self`).
- Security baseline: Helmet CSP, whitelist CORS with credentials, `Origin`
  check on mutating methods (CSRF defense), Zod-validated env that fails fast.
- **Accounts:** register/login/logout/`me` with argon2id hashing, opaque
  HttpOnly sessions, generated unique aliases, per-IP and per-account rate
  limits.
- **Auctions:** create/edit/cancel/list/detail with effective-status
  derivation, ownership checks (scheduled-only edits), text/category/status
  filters, pagination, `serverNow` for skew-corrected countdowns.
- **Photos:** multipart upload → `sharp` pipeline (real-type sniffing,
  ≤ 2 MB, ≤ 1280 px, WebP, EXIF stripped) → `PhotoStorage` port with `local`
  and `cloudinary` adapters; `/uploads` served only in local mode.
- **Bidding:** `POST /api/auctions/:id/bids` — pure domain rules
  (self-bid, liveness, minimum amount, COP validation) evaluated inside a
  single `SELECT … FOR UPDATE` transaction that serializes simultaneous bids;
  accepted bids get a contiguous `seq`, extend the close to +30 s inside the
  last 30 s, and publish domain events **after commit** via the
  `EventPublisher` port.
- **Closing:** derived status + idempotent sweeper (`SWEEPER_INTERVAL_MS`,
  immediate pass at boot) materializes `scheduled→live`, closes auctions with
  winner = last bidder and a `pending` payment due `closes_at + 24 h`,
  expires overdue payments and deletes expired sessions. A late bid also
  finalizes the auction and is rejected `BID_TOO_LATE` even with the sweeper
  stopped.
- **Bid safety:** per-user rate limit (20 bids / 10 s keyed by session),
  uniform `{ error: { code } }` rejections, and an audit record
  (`bid.accepted`/`bid.rejected` with ids, result and reason code, no secrets)
  for every attempt.
- **Payments:** `POST /api/auctions/:id/pay` (winner-only, `pending` and not
  past `due_at`) creates a hosted Stripe Checkout session in COP — capped at
  `due_at` so it cannot outlive the 24 h window — and returns the redirect
  URL. `POST /api/webhooks/stripe` verifies the signature over the **raw
  body**, records the event id in `payment_events` (repeats are 200 no-ops)
  and only then applies `pending → paid` after checking amount, currency and
  metadata. Rejected/abandoned checkouts stay `pending` and retryable; a fake
  provider (`PAYMENT_PROVIDER=fake`) powers local dev, tests and E2E,
  including a simulated hosted-checkout page. The auction detail exposes the
  payment state to winner and seller only, with a visible **"Dinero de
  prueba / Test money"** notice; the return page only reads a query flag and
  never decides payment state. Every attempt logs ids + reason.
- **Demo mode:** `DEMO_MODE_ENABLED` unlocks guest login (`/auth/demo`), a
  one-click 2-minute demo auction and up to three demo bidders that place the
  minimum allowed bid every few seconds through the same `PlaceBid` path —
  ideal for the live demo without real accounts.
- **Registrations:** users subscribe to scheduled auctions
  (`POST/DELETE /api/auctions/:id/registration`, "Mis subastas" view), get an
  in-app banner ~30 s polling when a registered lot starts within 10 minutes,
  and — once their email is verified — a single start-notice email near the
  beginning (`email_sent_at` marks success; failures never affect the
  auction).
- **Email:** verification link at registration (`/verify-email`, single-use
  token, 7-day expiry) and auction start notices sent via the `EmailSender`
  port — Brevo REST API in the cloud, console in local/tests.
- **Accessibility:** semantic landmarks, `aria-live` regions for the live
  price, labelled forms, keyboard-operable controls, visible focus states.
- Frontend "scoreboard" identity: lot-ticket cards, live-room detail with
  countdown, auth pages, full es/en copy.

Known limits (free tiers): Render sleeps the service after ~15 min idle
(cold start up to ~1 min), Neon scales to zero after ~5 min, local photo
storage is ephemeral on Render (`PHOTO_STORAGE=cloudinary` for production),
the SSE hub is in-memory so the backend runs as a **single instance**.

## Tech stack

| Layer             | Technology                                                       | Version        | Used for                                      | Why                                                        |
| ----------------- | ---------------------------------------------------------------- | -------------- | --------------------------------------------- | ---------------------------------------------------------- |
| Language          | TypeScript (strict) on Node.js                                   | 6 / 5.9 · 26   | Backend + frontend + tooling                  | Type safety end-to-end, single runtime                     |
| Backend framework | Fastify                                                          | 5.12           | HTTP API, SSE, static SPA                     | Fast, schema-first, great TS support                       |
| Validation        | Zod + fastify-type-provider-zod                                  | 4.6 / 7.0      | Request payloads, env vars                    | One schema language for inputs and config                  |
| Database          | PostgreSQL                                                       | 17             | System of record                              | Relational data, row locks, `timestamptz`                  |
| ORM / migrations  | Drizzle ORM + drizzle-kit                                        | 0.45 / 0.31    | Typed queries, versioned SQL migrations       | SQL-first, explicit migrations, light runtime              |
| DB driver         | `pg`                                                             | 8.23           | Postgres connectivity                         | Standard, supports `SELECT … FOR UPDATE`                   |
| Password hashing  | argon2                                                           | 0.45           | Password storage                              | Memory-hard, current best practice                         |
| Frontend          | Angular (standalone + signals)                                   | 21             | SPA                                           | Enterprise-grade, signals simplify state                   |
| i18n              | Transloco                                                        | 8.4            | es/en runtime switching                       | HTTP-loaded translations, no rebuild                       |
| Realtime          | SSE (`EventSource`)                                              | native         | Live updates                                  | One-directional push fits auction feeds; simpler than WS   |
| Security HTTP     | @fastify/helmet, @fastify/cors, @fastify/cookie, @fastify/static | —              | Headers, CORS, cookies, SPA, rate limit       | Battle-tested Fastify plugins                              |
| Photos            | sharp + file-type + Cloudinary                                   | 0.35           | Upload validation/storage                     | Free tier, survives redeploys                              |
| Payments          | Stripe Checkout (test mode)                                      | 23.2           | Entry-fee payments                            | Hosted checkout = card data never touches us               |
| Email             | Brevo REST API                                                   | v3             | Transactional mail                            | Free tier, HTTPS-only (Render blocks SMTP)                 |
| Unit/integration  | Vitest + Testcontainers                                          | 5.1 / 12.2     | Backend tests on real Postgres                | Fast, deterministic, no mocks for DB                       |
| E2E               | Playwright                                                       | 1.65           | Browser auction-flow test                     | Real browser verification                                  |
| Quality           | ESLint + Prettier + `tsc --noEmit`                               | —              | Lint/format/typecheck                         | CI-enforced                                                |
| Containers        | Docker multi-stage + Compose                                     | —              | Same image local & cloud                      | Non-root final image, `compose up` runs all                |
| CI                | GitHub Actions + Dependabot + gitleaks                           | —              | Lint, typecheck, tests, builds, secret scan   | Every commit verified, secrets scanned                    |
| Deploy            | Render (Docker web service)                                      | free           | Hosts API + SPA                               | Single origin avoids Safari cookie issues                  |
| DB cloud          | Neon                                                             | free           | Managed Postgres                              | Free Postgres that doesn't expire (Render's does)          |
| Object storage    | Cloudinary                                                       | free           | Auction photos                                | Free tier ≈ 25 credits/month                               |
| Email cloud       | Brevo                                                            | free           | Transactional email                           | ≈ 300 emails/day free                                      |
| Payments cloud    | Stripe                                                           | test mode      | Sandbox payments                              | No real money, full flow testable                          |

## Cloud services

Everything external is a free-tier service reached over HTTPS — no inbound
ports, no SMTP, no card data:

| Service    | Role in PujaLive                                   | Free-tier notes                                   |
| ---------- | -------------------------------------------------- | ------------------------------------------------- |
| Render     | Hosts the single Docker image (API + SPA)          | Sleeps after ~15 min idle; cold start ≈ 1 min     |
| Neon       | Managed PostgreSQL (pooled app URL + direct URL)   | Scales to zero after ~5 min idle                  |
| Cloudinary | Auction photo storage (`CLOUDINARY_URL`)           | ≈ 25 credits/month                                |
| Brevo      | Transactional email via REST API (`BREVO_API_KEY`) | ≈ 300 emails/day; sender must be validated first  |
| Stripe     | Hosted Checkout in **test mode**                   | No real money; webhook endpoint for confirmations |

## Architecture & patterns

Light hexagonal architecture (`domain` → `application` → `infrastructure`),
enforced by `backend/test/architecture.test.ts` in CI. See
[ARCHITECTURE.md](ARCHITECTURE.md) for the full picture.

| Pattern                            | Where it lives                                           | Why                                                  |
| ---------------------------------- | -------------------------------------------------------- | ---------------------------------------------------- |
| Hexagonal (ports & adapters)       | `backend/src/{domain,application,infrastructure}`        | Business rules isolated from frameworks/IO           |
| Composition root / manual DI       | `backend/src/main.ts`                                    | Explicit wiring, easy fakes in tests                 |
| Use cases / application services   | `backend/src/application/`                               | One class per user action                            |
| Repository                         | `backend/src/infrastructure/db/`                         | Data access behind functions receiving a tx          |
| Adapter (external providers)       | `backend/src/infrastructure/{payments,email,photos,sse}` | Stripe/Brevo/Cloudinary/SSE hub swappable            |
| Pure domain + value objects        | `backend/src/domain/`                                    | Rules RN-xx testable without IO                      |
| Config by environment (12-factor)  | `backend/src/config/env.ts`                              | Same artifact runs anywhere; fails fast on bad env   |
| Test doubles (fakes)               | `backend/test/`, `e2e/`, fake adapters                   | Deterministic tests, no network                      |
| SSE pub/sub hub                    | `backend/src/infrastructure/sse/sse-hub.ts`              | Fan-out live events to connected clients             |
| Feature folders + signals          | `frontend/src/app/features/`, `core/`                    | Angular standalone, signal-based UI state            |
| Self-hosted design tokens          | `frontend/src/styles/`                                   | Closed palette/typography, no CDN (CSP `self`)       |
| Domain events after commit         | `backend/src/application/bids.ts`, `sweeper.ts`          | Clients never see uncommitted state                  |
| Idempotency by event id            | `payment_events` PK + `application/payments.ts`          | Stripe retries can't double-credit                   |
| Derived state + idempotent sweeper | `backend/src/application/sweeper.ts`                     | Server that sleeps still ends auctions correctly     |
| Pessimistic row locking            | `SELECT … FOR UPDATE` in `infrastructure/db/bid-repository.ts` | Simultaneous bids serialize safely             |
| Hashed single-use tokens           | `email_verifications` + `application/verification.ts`    | Email links can't be replayed or stored in clear     |
| Best-effort side effects           | `application/auction-notices.ts`, `demo-bots.ts`         | Email/bots never block or break the core flow        |

## Project structure

```
backend/
  src/
    domain/               # Pure rules + error codes (no IO/framework imports)
    application/          # Use cases + ports (auth, auctions, bids, payments,
                          # registrations, verification, auction-notices,
                          # demo-bots, sweeper)
    infrastructure/
      config/env.ts       # Zod env validation — fails fast with clear messages
      db/                 # Drizzle schema, client, repositories, migrator
      http/               # Fastify app: security, CORS, origin check, SPA, routes
      sse/                # In-memory SSE hub + collecting test publisher
      photos/             # sharp pipeline + local/Cloudinary storage adapters
      payments/           # Stripe gateway + fake gateway (tests/E2E/demo)
      email/              # EmailSender port: Brevo REST + console adapters
      clock/ security/    # Clock, RandomSource, argon2, session tokens
    main.ts               # Composition root: migrations → db → services → app
  drizzle/                # Versioned SQL migrations
  scripts/                # seed.ts (demo data) + load-test.ts (latency probe)
  test/                   # Vitest: unit, integration (Testcontainers), arch rules
frontend/
  src/app/
    core/auth/            # Session state (HttpOnly cookie), guard
    core/config/          # Runtime config loader (fetches /config.json)
    core/format/          # COP/dates/countdown formatting (es/en)
    core/http/            # API client + credentials interceptor + error envelope
    core/i18n/            # Transloco setup + language service (es/en)
    features/
      auctions/           # List, live room (SSE + bid form), create/edit,
                          # "mis subastas", registration card
      auth/               # Login, register, verify-email pages
  public/i18n/            # es.json / en.json translation files
e2e/                     # Playwright browser test (auction flow)
Dockerfile                # Multi-stage: build front+back → non-root runtime
docker-compose.yml       # Postgres 17 + app, one command runs everything
.github/workflows/ci.yml  # gitleaks + lint, typecheck, tests, builds, E2E
.github/dependabot.yml    # Weekly dependency updates (14-day cooldown)
docs/adr/                 # Architecture decision records (5)
docs/evidence/            # Measured results: concurrency, latency, resilience
```

## Running it

Prerequisites: Docker Desktop (or Docker + Compose plugin).

```bash
docker compose up --build
```

Then open http://localhost:3000 — the Angular app loads the auction list. Sign
up (or use **"Explorar como invitado" / guest login** — `DEMO_MODE_ENABLED`
is on in compose) to publish lots. Seed demo data with:

```bash
npm --prefix backend run seed   # 8 demo accounts + 24 auctions, idempotent
```

`docker compose down` stops it; `down -v` also wipes the DB **and** the local
uploads volume (photos).

Without Docker: copy `.env.example` to `.env`, point `DATABASE_URL` at any
Postgres, then `npm --prefix backend run dev` (API on :3000; it also serves a
previously built SPA if `backend/public/index.html` exists).

### Load & resilience probes

```bash
cd backend
npm run load-test   # SSE latency probe: 50 clients + bids → docs/evidence/f3-rnf007-*
LOAD_TEST_TARGET=remote \
LOAD_TEST_BASE_URL=https://pujalive.onrender.com \
npm run load-test   # cloud run: same probe, published without a threshold
npx vitest run test/resilience.test.ts   # restart mid-auction → docs/evidence/f3-rnf008-*
```

`LOAD_TEST_CLIENTS`, `LOAD_TEST_BIDS` and `LOAD_TEST_BIDDER_SESSIONS` tune the
probe; the local mode boots its own Postgres via Testcontainers with fake
adapters, while `remote` registers throwaway users through the public API.

## Configuration

All variables are documented in [.env.example](.env.example). Required in
production: `NODE_ENV`, `DATABASE_URL`, `APP_BASE_URL`, `PAYMENT_PROVIDER`,
`EMAIL_PROVIDER`, `PHOTO_STORAGE`, `COOKIE_SECURE=true`. Highlights:

| Variable                                      | Required    | Purpose                                                                    |
| --------------------------------------------- | ----------- | -------------------------------------------------------------------------- |
| `DATABASE_URL` / `MIGRATION_DATABASE_URL`     | yes / no    | App pool (Neon pooled) / direct URL for migrations                         |
| `APP_BASE_URL`                                | yes         | Public URL — drives Origin checks, email/payment links                     |
| `CORS_ALLOWED_ORIGINS`                        | no          | Comma-separated whitelist; empty = same-origin only                        |
| `PUBLIC_API_BASE_URL`                         | no          | API base for the front via `/config.json`; empty = `/api`                  |
| `COOKIE_SECURE` / `COOKIE_SAMESITE`           | prod / no   | `none` requires `Secure=true` or boot fails                                |
| `SESSION_TTL_HOURS`                           | no          | Session lifetime (default 168 h)                                           |
| `PAYMENT_PROVIDER`                            | yes         | `stripe` / `wompi` / `fake` (`fake` needs `ALLOW_FAKE_PAYMENTS` in prod)   |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | if `stripe` | Test-mode keys; webhook secret from the dashboard endpoint                 |
| `PHOTO_STORAGE`                               | yes         | `cloudinary` / `local` (+ `LOCAL_UPLOAD_DIR` or `CLOUDINARY_URL`)          |
| `EMAIL_PROVIDER`                              | yes         | `brevo` / `console`                                                        |
| `BREVO_API_KEY` / `EMAIL_FROM`                | if `brevo`  | API key + a sender address already validated in the Brevo account          |
| `DEMO_MODE_ENABLED`                           | no          | Guest login, demo auction and demo bidders                                 |
| `SWEEPER_INTERVAL_MS`                         | no          | State sweeper cadence (default 1000)                                       |
| `TRUST_PROXY`                                 | no          | `true` behind Render's proxy for real client IPs                           |

Invalid combos (missing var, `SameSite=none` without `Secure`, fake payments in
prod…) make the server **refuse to boot** with a message naming the variable.

## Tests

```bash
cd backend && npm test      # Vitest: env validation, CORS, health, SPA, migrations
                            # (Testcontainers), auth, auctions, bids, sweeper,
                            # payments, registrations, email notices, demo bots
cd frontend && npm test     # Vitest via Angular builder
cd e2e && npm test          # Playwright browser auction flow
npm run lint && npm run typecheck   # enforced in CI for all packages
```

Coverage highlights: env-var validation edge cases, CORS whitelist + preflight +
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
amount/currency/metadata mismatch, declined-payment retry), the Stripe adapter
(COP centavos conversion, `expires_at` clamping, signature verification),
registrations + upcoming notices, email verification tokens (single-use,
expiry) and start notices (verified users only, one email each, best effort),
demo bidders (3 bots, minimum bids, price cap) and the RNF-008 restart probe.

Measured non-functional evidence:

- **Concurrency:** 50 simultaneous bids × 100 repetitions, all invariants
  held — [docs/evidence/f2-rnf006-concurrency.md](docs/evidence/f2-rnf006-concurrency.md).
- **Latency:** 50 SSE clients, p95 ≈ 40 ms local (< 1 s target) —
  [docs/evidence/f3-rnf007-latency-local.json](docs/evidence/f3-rnf007-latency-local.json).
  Cloud run on Render: p95 ≈ 284 ms —
  [docs/evidence/f3-rnf007-latency-remote.json](docs/evidence/f3-rnf007-latency-remote.json).
- **Resilience:** backend restart mid-auction, bids preserved and clients
  reconnected in ~200 ms (< 15 s) —
  [docs/evidence/f3-rnf008-resilience.md](docs/evidence/f3-rnf008-resilience.md).
- **Deployment metrics (F0):**
  [docs/evidence/f0-deployment-metrics.md](docs/evidence/f0-deployment-metrics.md).

## Deployment

The same Docker image runs locally and in the cloud; only env vars change.

- **Compute:** Render free web service (Docker), health check `/api/health`.
  Live at https://pujalive.onrender.com.
- **Realtime:** the SSE hub is in-memory, so keep **one** Render instance.
  `EventSource` reconnects by itself after cold starts/restarts and each
  reconnect gets a fresh `snapshot`. `TRUST_PROXY=true` keeps real client IPs
  for rate limits.
- **Database:** Neon free Postgres — pooled URL in `DATABASE_URL`, direct URL
  in `MIGRATION_DATABASE_URL` (advisory locks don't survive PgBouncer).
- **Photos:** `PHOTO_STORAGE=cloudinary` + `CLOUDINARY_URL` (local disk is
  ephemeral on Render).
- **Email:** `EMAIL_PROVIDER=brevo` + `BREVO_API_KEY` + `EMAIL_FROM`. In the
  Brevo dashboard first validate the sender address
  (**Senders, Domains & Dedicated IPs → Senders**), then set the API key and
  sender in Render → Environment. `EMAIL_PROVIDER=console` prints emails to
  the logs for local/dev.
- **Payments:** with `PAYMENT_PROVIDER=stripe`, create a webhook endpoint in
  the Stripe dashboard (test mode): `https://<host>/api/webhooks/stripe`,
  events `checkout.session.completed` and
  `checkout.session.async_payment_failed`/`_succeeded`; copy its signing
  secret into `STRIPE_WEBHOOK_SECRET` together with the test
  `STRIPE_SECRET_KEY`. Checkout sessions are capped at the payment `due_at`.
  Verify with a test card (`4242 4242 4242 4242`) and close the browser
  before the return — the webhook still marks the payment `paid`.
- **Env:** key prod values: `NODE_ENV=production`, `TRUST_PROXY=true`,
  `COOKIE_SECURE=true`, `APP_BASE_URL=https://pujalive.onrender.com`,
  `DEMO_MODE_ENABLED=true`, `PHOTO_STORAGE=cloudinary`,
  `EMAIL_PROVIDER=brevo`. For the public demo keep
  `PAYMENT_PROVIDER=fake` + `ALLOW_FAKE_PAYMENTS=true`.

Free-tier caveats: service sleeps after ~15 min idle (first hit takes up to
~1 min), ephemeral disk (use `PHOTO_STORAGE=cloudinary` in production), Neon
cold queries after ~5 min idle. Measured metrics:
[docs/evidence/f0-deployment-metrics.md](docs/evidence/f0-deployment-metrics.md).

## Security

- Opaque DB sessions in HttpOnly cookies (argon2id password hashing) — no JWT.
- Helmet CSP (`default-src 'self'`, no plugins), CORS whitelist with credentials.
- `Origin`/`Referer` check on every mutating request → 403 `FORBIDDEN_ORIGIN`.
- Zod validation on all inputs; Postgres parameterized queries via Drizzle.
- Verification and session tokens stored only as SHA-256 hashes; verification
  links are single-use and expire.
- Email verification gates start-notice emails; demo accounts/bidders are
  excluded from transactional email.
- Card data never touches our servers (Stripe hosted Checkout); webhook
  signatures verified over the raw body, event-id idempotency, amount /
  currency / metadata re-checked before `pending → paid`.
- Rate limits on auth and bids; `TRUST_PROXY` for real client IPs behind Render.
- Secrets scanning with gitleaks in CI; `.env*` gitignored; logs redact
  cookies, tokens, passwords and emails.
- `fake` payment provider cannot activate in production unless
  `ALLOW_FAKE_PAYMENTS=true` is set explicitly.
- Full pre-release review (secrets scan, audits, licenses):
  [docs/evidence/security-checklist.md](docs/evidence/security-checklist.md).

## License & attribution

[MIT](LICENSE) © PujaLive contributors. Built with Angular, Fastify, Drizzle,
PostgreSQL/Neon, Render, Cloudinary, Brevo, Stripe (test mode), Transloco and
Vitest.
