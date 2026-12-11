# PujaLive — Architecture

One deployable unit: a Fastify backend that also serves the built Angular SPA
(same origin in production). Light hexagonal architecture inside the backend;
the frontend is feature-foldered Angular standalone components with signals.

## Diagram

```mermaid
flowchart LR
    subgraph Browser
        SPA[Angular SPA<br/>SSE client · bid form]
    end

    subgraph Render["Render (single Docker container)"]
        API[Fastify API<br/>REST · SSE · SPA static]
        SW[StateSweeper<br/>1 s interval]
        NT[AuctionNotices<br/>60 s interval]
        BT[DemoBot runners<br/>on demand]
    end

    subgraph Neon["Neon PostgreSQL"]
        DB[(users · sessions · auctions<br/>bids · payments ·<br/>registrations · email_verifications)]
    end

    subgraph External["External services (HTTPS only)"]
        ST[Stripe Checkout + webhook]
        BR[Brevo REST API]
        CL[Cloudinary]
    end

    SPA -->|"REST + cookies"| API
    SPA -->|"GET /api/auctions/:id/stream<br/>EventSource"| API
    API --> DB
    SW --> DB
    NT --> DB
    BT -->|"same PlaceBid path"| API
    API -->|"checkout session"| ST
    ST -->|"signed webhook"| API
    API -->|"verification + notices"| BR
    API -->|"photo upload"| CL
```

## Layers and ports

`backend/src/` is split so dependencies point inward only (enforced by
`test/architecture.test.ts`):

- **`domain/`** — pure rules, no IO: auction/bid state machine, money (COP
  integer), auth validation, payment rules, central `ERROR_CODES`.
- **`application/`** — use cases + port interfaces: `AuthService`,
  `AuctionService`, `BidService`, `PaymentService`, `RegistrationService`,
  `EmailVerificationService`, `AuctionNoticeService`, `DemoBotService`,
  `StateSweeper`. Ports in `ports.ts`: `Clock`, `PasswordHasher`,
  `SessionTokens`, `RandomSource`, `PhotoStorage`, `EventPublisher`,
  `PaymentGateway`, `EmailSender`, `AppLogger`.
- **`infrastructure/`** — adapters: Drizzle repositories, Fastify routes,
  Stripe/fake gateways, Brevo/console senders, sharp/Cloudinary/local photos,
  in-memory `SseHub`, argon2, session tokens, Zod env config.
- **`main.ts`** — composition root: migrations → db → services → `buildApp`.

## Concurrent bids (RN-05)

Every bid runs inside **one transaction** that first takes
`SELECT … FOR UPDATE` on the auction row (`lock_timeout` guards against
stuck lockers → `AUCTION_BUSY`). With the row locked, server time decides the
effective status, the pure `placeBid()` domain function validates
(self-bid, liveness, minimum amount, COP format), and an accepted bid inserts
with contiguous `seq` and updates price/leader/`closes_at`. Events publish
**after commit**, so clients never see uncommitted state. Two bidders in the
same millisecond therefore serialize: exactly one wins each slot, in arrival
order.

## Closing with a sleeping server

Status is **derived** from `starts_at`/`closes_at` vs. server time — nothing
relies on a timer firing. The `StateSweeper` (1 s interval + pass at boot)
materializes `scheduled→live`, closes auctions whose `closes_at` passed
(winner = last bidder, `pending` payment due `closes_at + 24 h`), expires
payments and sessions. All transitions are idempotent, so a Render cold
start simply catches up. A late bid also finalizes inline and is rejected
`BID_TOO_LATE` even if the sweeper never ran.

## Payment confirmation

The browser only ever sees a hosted-checkout redirect URL. Stripe posts a
signed webhook to `/api/webhooks/stripe`; the signature is verified over the
**raw body**, the event id is recorded in `payment_events` (repeats are 200
no-ops), and `pending → paid` applies only after re-checking amount, currency
and metadata against the stored payment. Card data never reaches our servers.
The return page reads a query flag for UX only — never decides state.

## Known limits / what changes with multiple instances

- **SSE hub is in-memory** → exactly one backend instance today. With several
  instances it would move to Postgres `LISTEN/NOTIFY` (not built).
- **Bot runners and sweeper are in-process** — same single-instance
  assumption; runners are best-effort and re-derivable.
- Neon serverless + Render free tier: cold starts, pooled connections for the
  app (`DATABASE_URL`) vs. direct URL for migrations (`MIGRATION_DATABASE_URL`,
  advisory locks don't survive PgBouncer).
- Email is best-effort by design: verification gates *notices*, never the
  auction flow; `email_sent_at` is written only after a successful send.
