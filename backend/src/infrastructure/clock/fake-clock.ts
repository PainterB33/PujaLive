import type { Clock } from "../../application/ports.js";

/**
 * Controllable Clock for tests (§3.2 fake adapter). Time only moves when the
 * test calls `set`/`advance`, so bid and closing rules can be exercised
 * deterministically.
 */
export class FakeClock implements Clock {
  private current: Date;

  constructor(initial: Date | number = new Date(0)) {
    this.current = new Date(initial);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(instant: Date | number): void {
    this.current = new Date(instant);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
