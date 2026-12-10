import { isPaidWebhookEvent, isPaymentPayable } from "../domain/payment.js";
import { ERROR_CODES } from "../domain/errors.js";
import { UseCaseError } from "./errors.js";
import type { AppLogger, Clock, PaymentGateway, PaymentWebhookEvent } from "./ports.js";

/**
 * Payment use cases (§5.4, RN-09, RNF-015).
 *
 * `pay`: only the winner, only while `pending` and before `due_at`. The
 * hosted-checkout session is created outside any DB transaction (external
 * call) and its provider id is stored as `provider_ref`.
 *
 * `handleWebhook`: the raw body is verified by the gateway (signature), then
 * in ONE transaction the event id is recorded in `payment_events`
 * (idempotency — a repeated event is a no-op), the event type decides whether
 * it can mark the payment `paid`, and amount/currency/metadata must match the
 * stored payment before the `pending → paid` transition. Ignored and
 * mismatched events are still recorded and acknowledged so providers stop
 * retrying; only an invalid signature is rejected.
 */

export type PaymentRecordStatus = "pending" | "paid" | "expired";

export interface PaymentRecord {
  id: string;
  auctionId: string;
  winnerId: string;
  amount: number;
  status: PaymentRecordStatus;
  provider: string;
  providerRef: string | null;
  dueAt: Date;
}

export interface AuctionPayment extends PaymentRecord {
  auctionTitle: string;
}

/** Transaction handle for webhook processing (§5.4). */
export interface PaymentTx {
  getPaymentById(id: string): Promise<PaymentRecord | null>;
  /**
   * INSERT into `payment_events`; returns false when `(provider, eventId)`
   * was already recorded — the caller must then skip processing.
   */
  recordEvent(provider: string, eventId: string): Promise<boolean>;
  /** `pending → paid`, guarded so a repeated transition is a no-op. */
  markPaid(paymentId: string, providerRef: string | null): Promise<void>;
}

export interface PaymentRepository {
  getByAuctionId(auctionId: string): Promise<AuctionPayment | null>;
  withPaymentTx<T>(fn: (tx: PaymentTx) => Promise<T>): Promise<T>;
  /** Store the checkout session id; only while still `pending`. */
  attachCheckoutSession(paymentId: string, sessionId: string, now: Date): Promise<void>;
  /** `pending → expired` once `due_at` passed without a sweep (RN-09). */
  expirePayment(paymentId: string, now: Date): Promise<void>;
}

export interface CheckoutRedirect {
  paymentId: string;
  checkoutUrl: string;
  /** Provider checkout session id (also stored as `provider_ref`). */
  sessionId: string;
}

export type WebhookOutcome = "processed" | "duplicate" | "ignored" | "rejected";

export interface PaymentServiceDeps {
  payments: PaymentRepository;
  gateway: PaymentGateway;
  /** Provider name recorded on `payment_events` (e.g. env.PAYMENT_PROVIDER). */
  provider: string;
  /** Public app URL — builds the checkout success/cancel return URLs. */
  appBaseUrl: string;
  clock: Clock;
  /** RNF-015: every payment attempt and webhook leaves a record with ids. */
  logger?: AppLogger;
}

export class PaymentService {
  constructor(private readonly deps: PaymentServiceDeps) {}

  async pay(userId: string, auctionId: string): Promise<CheckoutRedirect> {
    try {
      const payment = await this.deps.payments.getByAuctionId(auctionId);
      if (!payment) {
        throw new UseCaseError(ERROR_CODES.PAYMENT_NOT_FOUND, 404);
      }
      if (payment.winnerId !== userId) {
        throw new UseCaseError(ERROR_CODES.FORBIDDEN, 403);
      }
      if (payment.status === "paid") {
        throw new UseCaseError(ERROR_CODES.PAYMENT_ALREADY_PAID, 409);
      }

      const now = this.deps.clock.now();
      if (!isPaymentPayable(payment.status, payment.dueAt.getTime(), now.getTime())) {
        if (payment.status === "pending") {
          await this.deps.payments.expirePayment(payment.id, now);
        }
        throw new UseCaseError(ERROR_CODES.PAYMENT_EXPIRED, 410);
      }

      const session = await this.deps.gateway.createCheckoutSession({
        paymentId: payment.id,
        auctionId,
        amountCop: payment.amount,
        productName: payment.auctionTitle,
        successUrl: `${this.deps.appBaseUrl}/auctions/${auctionId}?payment=success`,
        cancelUrl: `${this.deps.appBaseUrl}/auctions/${auctionId}?payment=cancel`,
        // Cap the hosted checkout at due_at so it cannot outlive the payment
        // window (RN-09): a session created near expiry must not stay payable
        // after the payment is marked `expired`.
        expiresAt: payment.dueAt,
      });
      await this.deps.payments.attachCheckoutSession(payment.id, session.id, now);

      this.deps.logger?.info(
        {
          event: "payment.checkout_created",
          paymentId: payment.id,
          auctionId,
          winnerId: userId,
          sessionId: session.id,
        },
        "checkout session created",
      );

      return {
        paymentId: payment.id,
        checkoutUrl: session.url,
        sessionId: session.id,
      };
    } catch (error) {
      if (error instanceof UseCaseError) {
        this.deps.logger?.warn(
          { event: "payment.rejected", auctionId, userId, code: error.code },
          "payment rejected",
        );
      }
      throw error;
    }
  }

  async handleWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
  ): Promise<WebhookOutcome> {
    const event = await this.deps.gateway.parseWebhookEvent(rawBody, signatureHeader);
    if (!event) {
      this.deps.logger?.warn(
        { event: "payment.webhook_rejected", provider: this.deps.provider },
        "webhook rejected: invalid signature or malformed payload",
      );
      return "rejected";
    }
    return this.processVerifiedEvent(event);
  }

  /**
   * Applies an already verified provider event (§5.4). Also used by the fake
   * checkout endpoint, which synthesizes the event locally — test money only.
   */
  async processVerifiedEvent(event: PaymentWebhookEvent): Promise<WebhookOutcome> {
    const outcome = await this.deps.payments.withPaymentTx(async (tx): Promise<WebhookOutcome> => {
      // Idempotency first (§5.4): a repeated provider event never reprocesses.
      const isNew = await tx.recordEvent(this.deps.provider, event.id);
      if (!isNew) return "duplicate";

      if (!isPaidWebhookEvent(event.type, event.paymentStatus)) {
        return "ignored";
      }

      const paymentId = event.metadata.payment_id;
      if (!paymentId) {
        this.deps.logger?.warn(
          { event: "payment.webhook_ignored", provider: this.deps.provider, eventId: event.id },
          "webhook ignored: missing payment_id metadata",
        );
        return "ignored";
      }

      const payment = await tx.getPaymentById(paymentId);
      if (!payment) {
        this.deps.logger?.warn(
          {
            event: "payment.webhook_ignored",
            provider: this.deps.provider,
            eventId: event.id,
            paymentId,
            reason: "payment_not_found",
          },
          "webhook ignored: unknown payment",
        );
        return "ignored";
      }
      if (payment.status !== "pending") {
        return "ignored";
      }

      // §5.4: amount, currency and metadata must match the stored payment.
      const matches =
        event.amountCop === payment.amount &&
        event.currency === "cop" &&
        event.metadata.auction_id === payment.auctionId;
      if (!matches) {
        this.deps.logger?.warn(
          {
            event: "payment.webhook_ignored",
            provider: this.deps.provider,
            eventId: event.id,
            paymentId,
            reason: "amount_currency_metadata_mismatch",
          },
          "webhook ignored: payment details mismatch",
        );
        return "ignored";
      }

      await tx.markPaid(payment.id, event.sessionId);
      return "processed";
    });

    this.deps.logger?.info(
      {
        event: "payment.webhook",
        provider: this.deps.provider,
        eventId: event.id,
        paymentId: event.metadata.payment_id ?? null,
        type: event.type,
        outcome,
      },
      "webhook processed",
    );
    return outcome;
  }
}
