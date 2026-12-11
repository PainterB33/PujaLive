# ADR 0002 — Pessimistic row locking for bids

**Status:** accepted · **Date:** 2026-12

## Context

Two bidders submitting in the same millisecond must never both be accepted
against the same price (RN-05), and the "current price + minimum increment"
rule must be evaluated against a consistent snapshot. Options: optimistic
concurrency (retry on conflict), serializable isolation, or a row lock.

## Decision

`BidService.placeBid` runs the whole critical section in **one transaction**
that starts with `SELECT … FOR UPDATE` on the auction row (with a short
`lock_timeout` → `AUCTION_BUSY`). Inside the lock: derive effective status,
run the pure `placeBid()` domain function, insert the bid with contiguous
`seq`, update price/leader/`closes_at`, commit — then publish events.

## Consequences

- Bids serialize in arrival order with zero retries and zero phantom reads;
  the 50-bidder × 100-repetition test holds every invariant.
- Lock contention is bounded by `lock_timeout` and the per-user bid rate
  limit (20 bids / 10 s), so a stuck locker can't freeze the room.
- Cost: one DB round-trip per bid inside the lock — fine at portfolio scale.
- Optimistic locking was rejected: conflicts would need application-level
  retry loops and still couldn't guarantee the min-increment check.
