# ADR 0004 — Database sessions instead of JWT

**Status:** accepted · **Date:** 2026-12

## Context

Authentication needs a session mechanism. JWTs are stateless but can't be
revoked before expiry and complicate cookie/CSRF handling; DB sessions add a
lookup per request but give instant revocation and simple rotation.

## Decision

Opaque random session tokens issued at login/register/demo-login. Only the
**SHA-256 hash** is stored (`sessions` table, with `expires_at`); the raw
token lives only in an HttpOnly cookie. `SESSION_TTL_HOURS` (default 168 h)
bounds lifetime; the sweeper deletes expired rows. Logout and admin-style
revocation are trivial deletes.

## Consequences

- Instant revocation (logout, expiry, future "log out everywhere").
- No token-signing secrets to manage or rotate; a DB leak exposes only hashes.
- One indexed PK lookup per authenticated request — negligible at this scale.
- Cookie attributes (`Secure`, `SameSite`, `Domain`) come from env so the
  same code works same-origin in prod and split-origin in dev.
