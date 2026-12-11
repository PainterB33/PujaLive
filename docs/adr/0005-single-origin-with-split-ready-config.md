# ADR 0005 — Single origin in production, split-ready config

**Status:** accepted · **Date:** 2026-12

## Context

The backend can serve the Angular `dist` directly or run separately from it.
Two `*.onrender.com` services are "cross-site", and Safari on iPhone blocks
third-party cookies — which would silently break sessions for mobile users.

## Decision

**Default: one origin.** The same Docker image serves REST + SSE + the SPA
(`@fastify/static` with `index.html` fallback for non-`/api` routes), so
cookies are first-party everywhere and CORS disappears in production.
The code still supports split deployments via env only:
`PUBLIC_API_BASE_URL` (front runtime config via `/config.json`),
`CORS_ALLOWED_ORIGINS`, `COOKIE_DOMAIN`, `COOKIE_SAMESITE=none` +
`COOKIE_SECURE=true`.

## Consequences

- No CORS/cookie pitfalls in the deployed demo; one Render service to pay
  for and monitor.
- `/config.json` keeps the frontend free of build-time URLs — the same SPA
  bundle works against any API base.
- Invalid combos (`SameSite=none` without `Secure`) fail fast at boot.
