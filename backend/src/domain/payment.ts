/**
 * Payment lifecycle rules (RN-09, §5.4). Pure domain — no IO, fully testable.
 */

export type PaymentStatus = "pending" | "paid" | "expired";

/**
 * A payment can start checkout only while `pending` and before `due_at`
 * (RN-09: the winner has 24 h). Past due it is `expired` — the sweeper also
 * flips it, but the pay path must not rely on the sweep having run.
 */
export function isPaymentPayable(status: string, dueAtMs: number, nowMs: number): boolean {
  return status === "pending" && dueAtMs > nowMs;
}

/**
 * Webhook event types that mean "the hosted checkout collected the money"
 * (§5.4). `checkout.session.completed` only counts when the session reports
 * `paid` (or `no_payment_required`); `async_payment_succeeded` covers delayed
 * payment methods. Everything else leaves the payment untouched — a rejected
 * or abandoned checkout stays `pending` and can be retried.
 */
export function isPaidWebhookEvent(type: string, paymentStatus: string | null): boolean {
  if (type === "checkout.session.async_payment_succeeded") return true;
  if (type !== "checkout.session.completed") return false;
  return paymentStatus === "paid" || paymentStatus === "no_payment_required";
}
