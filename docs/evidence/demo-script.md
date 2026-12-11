# Demo script (≈ 3 min) — for the GIF and the live walkthrough

Two screens side by side: **desktop** (seller/viewer) and **mobile** (second
bidder). Everything below runs against https://pujalive.onrender.com.

## 0:00 — Explore and create a demo auction

- Open the auction list; show categories, filters and live/scheduled badges.
- Click **demo auction** (guest login is enabled): a 2-minute "Subasta demo
  relámpago" appears and opens its live room.

## 0:30 — Bid from both screens

- On mobile, enter as guest (or a second account) and place a first bid.
- On desktop, show the price/leader update arriving over SSE without reload,
  the bid book filling up and the viewer count.

## 1:20 — Demo bidders and closing extension

- Click **"Poner postores demo"** on the demo auction: three bot bidders start
  placing the minimum bid every few seconds — the room animates by itself.
- In the last 30 s, keep bidding manually to show the **+30 s extension**
  ("Últimos segundos" chip and the countdown resetting).

## 2:00 — Win and pay with test money

- Let the auction close with a winner (a bot or yourself).
- Open the payment card as winner: **"Dinero de prueba"** notice is visible.
- Pay via the fake checkout; the webhook marks the payment `paid` even if the
  browser closes before the return.

## 2:40 — Show the evidence

- Open `docs/evidence/f2-rnf006-concurrency.md` (50 simultaneous bids × 100
  reps, all invariants held) and the latency graphs
  `f3-rnf007-latency-*.svg`.

## Optional extras (if time permits)

- Register for a scheduled auction → in-app banner when it is about to start
  → verification email + start notice (Brevo).
- "Mis subastas" view listing the registrations.
