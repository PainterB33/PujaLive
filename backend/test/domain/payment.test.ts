import { describe, expect, it } from "vitest";
import { isPaidWebhookEvent, isPaymentPayable } from "../../src/domain/payment.js";

describe("isPaymentPayable (RN-09)", () => {
  const now = 1_000_000;

  it("allows pending payments before due_at", () => {
    expect(isPaymentPayable("pending", now + 1, now)).toBe(true);
  });

  it("rejects pending payments at or after due_at", () => {
    expect(isPaymentPayable("pending", now, now)).toBe(false);
    expect(isPaymentPayable("pending", now - 1, now)).toBe(false);
  });

  it("rejects paid and expired payments regardless of time", () => {
    expect(isPaymentPayable("paid", now + 1000, now)).toBe(false);
    expect(isPaymentPayable("expired", now + 1000, now)).toBe(false);
  });
});

describe("isPaidWebhookEvent (§5.4)", () => {
  it("accepts completed sessions only when paid", () => {
    expect(isPaidWebhookEvent("checkout.session.completed", "paid")).toBe(true);
    expect(isPaidWebhookEvent("checkout.session.completed", "no_payment_required")).toBe(true);
    expect(isPaidWebhookEvent("checkout.session.completed", "unpaid")).toBe(false);
    expect(isPaidWebhookEvent("checkout.session.completed", null)).toBe(false);
  });

  it("accepts async_payment_succeeded regardless of payment_status", () => {
    expect(isPaidWebhookEvent("checkout.session.async_payment_succeeded", "unpaid")).toBe(true);
    expect(isPaidWebhookEvent("checkout.session.async_payment_succeeded", null)).toBe(true);
  });

  it("ignores every other event type", () => {
    for (const type of [
      "checkout.session.async_payment_failed",
      "checkout.session.expired",
      "payment_intent.succeeded",
      "",
    ]) {
      expect(isPaidWebhookEvent(type, "paid")).toBe(false);
    }
  });
});
