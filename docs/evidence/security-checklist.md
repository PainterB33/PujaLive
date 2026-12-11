# Security checklist (§13) — final review before v1.0

Date: 2026-12 · Scope: full git history (52 commits) + current tree.

- [x] **0 secrets in repo and history.** `gitleaks git --log-opts="--all"`:
  52 commits scanned, **no leaks found**. `.env`, `.env.*` are gitignored
  (`.env.example` whitelisted); `git log --all -- .env` is empty — a real
  `.env` was never committed. `.env.example` contains placeholders only.
- [x] **Env validated at boot, no insecure defaults in prod.** Zod schema in
  `backend/src/config/env.ts` fails fast naming the variable; invalid combos
  (`SameSite=none` without `Secure`, `COOKIE_SECURE` missing in prod, fake
  payments without `ALLOW_FAKE_PAYMENTS`) refuse to boot.
- [x] **argon2id passwords; only token hashes in DB; HttpOnly+Secure cookie
  in cloud.** argon2 hashing via `Argon2PasswordHasher`; sessions store
  SHA-256 hashes only; `COOKIE_SECURE=true` + `HttpOnly` on Render.
- [x] **Origin check active; CORS whitelist; helmet.** `createOriginCheckHook`
  rejects mutating requests without a matching `Origin`/`Referer` (403
  `FORBIDDEN_ORIGIN`); CORS only lists `CORS_ALLOWED_ORIGINS` with
  credentials; Helmet CSP `default-src 'self'`.
- [x] **Rate limits tested; TRUST_PROXY correct.** Per-IP and per-account auth
  limits, per-user bid limit (20 bids / 10 s); `TRUST_PROXY=true` on Render so
  limits key on real client IPs.
- [x] **Server-side authorization tested.** Ownership checks on edit/cancel
  (scheduled-only), winner-only `pay`, seller cannot bid (`BID_SELF`),
  registration only on scheduled lots, demo routes behind
  `DEMO_MODE_ENABLED` + session. Covered by integration tests.
- [x] **Photos: content-type sniffing, ≤ 2 MB, no EXIF.** `file-type` magic
  bytes + sharp re-encode to WebP ≤ 1280 px strips metadata; foreign
  `photo_url` rejected on edit.
- [x] **Webhook: signature verified, idempotent, amount/currency/metadata
  checked.** Stripe signature over the raw body; `payment_events` PK dedupes;
  `pending → paid` only after re-checking amount, currency and metadata.
- [x] **Responses and logs without emails, tokens or passwords; no card
  data.** Fastify logger redacts `authorization`, `cookie`, `password`,
  `token`, `email` paths; audit logs carry ids + reason codes only
  (RNF-015); public views expose alias, never e-mail (RNF-010); own-account
  `email` is only returned by `/auth/me` to its owner; verification tokens
  stored as SHA-256.
- [x] **`fake` payments can't activate by accident in prod.** Boot fails when
  `NODE_ENV=production` + `PAYMENT_PROVIDER=fake` without
  `ALLOW_FAKE_PAYMENTS=true`.
- [x] **Dependabot + npm audit reviewed; licenses MIT-compatible.**
  `npm audit --omit=dev`: **0 vulnerabilities** in backend, frontend and e2e.
  Remaining advisories are dev-only transitive chains (`@angular/build`,
  `vitest`, `drizzle-kit`, `testcontainers`) whose fixes require breaking
  major upgrades — deferred, none ship to the production runtime.
  Dependency licenses are all permissive (MIT, Apache-2.0, BSD, ISC,
  MPL-2.0 file-level, CC0) — compatible with the project's MIT license.
  Dependabot runs weekly with a 14-day cooldown.

**Result: checklist green.**
