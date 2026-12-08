# F0 — Deployment metrics (task 8)

Measured 2026-12-08, local Docker (`docker compose`) and Render free tier.

## Local (Docker Compose, same image as production)

| Metric | Value |
|---|---|
| App container memory (idle) | ~47–55 MiB |
| Postgres container memory (idle) | ~37 MiB |
| Cold start, fresh DB + migrations → `/api/health` 200 | ~3 s |
| Warm `/api/health` latency (local) | <10 ms |

Notes:
- "Cold start" here = `docker compose up` on an empty volume; the Node process
  runs pending Drizzle migrations under a Postgres advisory lock before
  listening, so the 3 s includes schema creation.
- Image runs as non-root `node` user; no build tools in the final stage.

## Cloud (Render free + Neon free)

| Metric | Value |
|---|---|
| `GET /api/health` warm latency | ~0.3–0.45 s (from dev machine) |
| `GET /` (SPA) warm latency | ~0.3 s |
| `GET /config.json` | 200, `{ "apiBaseUrl": "/api" }` |
| DB status via health | `"db":"up"` — Neon connected, migrations applied |

Render free-tier notes:
- Service sleeps after ~15 min without traffic; first request after sleep
  triggers a spin-up (typically up to ~1 min). Cold-start latency in the
  cloud is dominated by Render's spin-up, not the app (app boot is ~3 s).
- Free plan limits: 512 MB RAM, 750 instance-hours/month, ephemeral disk.
  App idles at ~55 MiB → fits comfortably.
- Neon free tier: 0.5 GB storage, scale-to-zero after ~5 min idle (first
  query after wake is slower; migrations already applied at boot).

## Plan consumption

- Render: 1 web service, free plan — well inside 750 h/month.
- Neon: 1 project, free plan — schema is a single `users` table, far below
  the 0.5 GB storage limit.
- No paid add-ons in use.
