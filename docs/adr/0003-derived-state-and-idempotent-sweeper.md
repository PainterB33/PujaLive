# ADR 0003 — Derived state from timestamps + idempotent sweeper

**Status:** accepted · **Date:** 2026-12

## Context

Auctions transition `scheduled → live → ended` at wall-clock instants, but
the backend runs on Render's free tier: it sleeps when idle and restarts
arbitrarily. Timers in memory cannot be trusted to fire.

## Decision

Auction status is **derived** from `starts_at`/`closes_at` vs. server time —
`effectiveStatus()` is a pure function, so reads are always correct even if
no background job ever ran. A `StateSweeper` (1 s interval + immediate pass at
boot) *materializes* transitions: `scheduled→live`, closing auctions
(winner = last bidder, `pending` payment due `closes_at + 24 h`), expiring
payments and sessions. Every transition is idempotent and safe to repeat
after a restart.

## Consequences

- A sleeping/cold-starting server catches up correctly; a late bid also
  finalizes inline and returns `BID_TOO_LATE`, so correctness never depends
  on the sweeper having run.
- No distributed scheduler or cron needed — one interval in the process.
- Trade-off: `status` column can lag `closes_at` by up to one sweep
  interval; all reads compensate via `effectiveStatus`.
