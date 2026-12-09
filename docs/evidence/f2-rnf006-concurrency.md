# RNF-006 — Prueba de concurrencia de pujas (F2)

**Qué se probó:** 50 pujas simultáneas sobre la misma subasta, repetidas
**100 veces** (subasta nueva en cada repetición), con montos repetidos a
propósito para forzar colisiones (`CONCURRENCY_REPS` permite bajarlo en CI;
100 es el valor por defecto en local).

**Cómo se ejecuta:** `cd backend && npx vitest run test/concurrency.test.ts`
(con `CONCURRENCY_REPS=n` para menos repeticiones). Usa Postgres real
(Testcontainers) y el caso de uso `PlaceBid` completo (§5.1).

**Resultado** (`f2-rnf006-concurrency.json`, generado el 2026-12-09):

- 5.000 intentos de puja → **1.270 aceptadas**, 3.730 rechazadas.
- **100/100 repeticiones** cumplieron todos los invariantes:
  - puja aceptada ⇒ fila en `bids`;
  - `seq` contiguo desde 1;
  - precios estrictamente crecientes por `seq`;
  - `bid_count` = filas = aceptadas; `current_price` = última aceptada;
  - tras el cierre, exactamente un ganador (último postor) y un único pago
    `pending` con `due_at = closes_at + 24 h`;
  - 0 ganadores dobles, 0 pujas aceptadas perdidas.
- La prueba de cierre tardío (§9) también está en el mismo archivo de test:
  con el barrido detenido y `closes_at` en el pasado, la puja se rechaza con
  `BID_TOO_LATE` y la subasta queda finalizada con ganador y pago correctos.
