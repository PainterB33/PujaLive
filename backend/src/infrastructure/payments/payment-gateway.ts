import type { EnvConfig } from "../../config/env.js";
import type { PaymentGateway } from "../../application/ports.js";
import { FakePaymentGateway } from "./fake-payment-gateway.js";
import { StripePaymentGateway } from "./stripe-payment-gateway.js";

/** Selects the PaymentGateway adapter from configuration (§4, RNF-001). */
export function createPaymentGateway(env: EnvConfig): PaymentGateway {
  if (env.PAYMENT_PROVIDER === "stripe") {
    // env validation guarantees both keys are set for stripe.
    return new StripePaymentGateway({
      secretKey: env.STRIPE_SECRET_KEY as string,
      webhookSecret: env.STRIPE_WEBHOOK_SECRET as string,
    });
  }
  if (env.PAYMENT_PROVIDER === "fake") {
    return new FakePaymentGateway({ checkoutUrlBase: env.APP_BASE_URL });
  }
  throw new Error("PAYMENT_PROVIDER=wompi is not implemented (plan B only, §2)");
}
