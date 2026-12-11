# ADR 0001 — SSE instead of WebSocket for live updates

**Status:** accepted · **Date:** 2026-12

## Context

The live auction room needs server→client push (new bids, status changes,
viewer count). Browsers offer two standard channels: WebSocket and
Server-Sent Events (SSE). Client→server traffic is a single endpoint
(`POST /bids`), which REST already covers.

## Decision

Use **SSE** (`GET /api/auctions/:id/stream`, `EventSource`) fanned out by an
in-memory `SseHub`. The client never writes over the stream; all mutations go
through normal REST + cookies.

## Consequences

- Simpler protocol: plain HTTP, automatic reconnect with `Last-Event-ID`
  semantics for free, works through Render's proxy with zero config.
- One-directional data fits the domain — the server is the only source of
  truth for price/leader/status.
- Cookies flow natively (same-origin), unlike WS which needs explicit origin
  checks.
- Limitation accepted: the hub is in-memory, so the backend must run as a
  single instance. Multi-instance would require Postgres `LISTEN/NOTIFY`.
