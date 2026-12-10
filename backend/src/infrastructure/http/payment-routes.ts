import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { PaymentService } from "../../application/payments.js";
import type { AuthService } from "../../application/auth.js";
import { UseCaseError } from "../../application/errors.js";
import { ERROR_CODES } from "../../domain/errors.js";
import type { FakePaymentGateway } from "../payments/fake-payment-gateway.js";
import { SESSION_COOKIE_NAME } from "./cookies.js";

const idParamsSchema = z.object({ id: z.string().uuid() });
const fakeSessionParamsSchema = z.object({ sessionId: z.string().min(1).max(100) });
const fakeSessionQuerySchema = z.object({ result: z.enum(["cancel"]).optional() });

export interface PaymentRoutesDeps {
  payments: PaymentService;
  auth: AuthService;
  /** Present only when PAYMENT_PROVIDER=fake: enables the fake checkout page. */
  fakeGateway?: FakePaymentGateway;
}

/**
 * Payment routes (§7, §5.4):
 * - `POST /api/auctions/:id/pay` — winner-only, returns the hosted checkout URL.
 * - `POST /api/webhooks/stripe` — provider webhook; needs the RAW body for
 *   signature verification, so it lives in an encapsulated context whose JSON
 *   parser keeps the payload as a string. Origin check already exempts
 *   `/api/webhooks/*` (§4).
 */
export async function registerPaymentRoutes(
  app: FastifyInstance,
  deps: PaymentRoutesDeps,
): Promise<void> {
  const { payments, auth } = deps;

  async function requireUserId(request: FastifyRequest): Promise<string> {
    const token = request.cookies[SESSION_COOKIE_NAME];
    const user = token ? await auth.getUserByToken(token) : null;
    if (!user) {
      throw new UseCaseError(ERROR_CODES.UNAUTHORIZED, 401);
    }
    return user.id;
  }

  app.post(
    "/api/auctions/:id/pay",
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const userId = await requireUserId(request);
      const { id } = request.params as z.infer<typeof idParamsSchema>;
      const redirect = await payments.pay(userId, id);
      return reply.send(redirect);
    },
  );

  await app.register((instance) => {
    instance.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => {
        done(null, body);
      },
    );

    instance.post("/api/webhooks/stripe", async (request, reply) => {
      const rawBody = typeof request.body === "string" ? request.body : "";
      const header = request.headers["stripe-signature"];
      const signature = Array.isArray(header) ? header[0] : header;
      const outcome = await payments.handleWebhook(rawBody, signature);
      if (outcome === "rejected") {
        return reply.code(400).send({ error: { code: ERROR_CODES.INVALID_SIGNATURE } });
      }
      return reply.code(200).send({ received: true, outcome });
    });
  });

  // Fake checkout (§3.2): stands in for the hosted provider page so the whole
  // pay flow works with PAYMENT_PROVIDER=fake (local dev, E2E, demos).
  // `?result=cancel` simulates an abandoned checkout; otherwise the payment is
  // settled through the same verified-event path as a real webhook.
  const fake = deps.fakeGateway;
  if (fake) {
    app.get(
      "/api/payments/fake/:sessionId",
      { schema: { params: fakeSessionParamsSchema, querystring: fakeSessionQuerySchema } },
      async (request, reply) => {
        const { sessionId } = request.params as z.infer<typeof fakeSessionParamsSchema>;
        const { result } = request.query as z.infer<typeof fakeSessionQuerySchema>;
        const session = fake.getCheckoutSession(sessionId);
        if (!session) {
          return reply.code(404).send({ error: { code: ERROR_CODES.NOT_FOUND } });
        }
        if (result === "cancel") {
          return reply.redirect(session.cancelUrl);
        }
        await payments.processVerifiedEvent({
          id: `fake_checkout_${sessionId}`,
          type: "checkout.session.completed",
          sessionId,
          paymentStatus: "paid",
          amountCop: session.amountCop,
          currency: "cop",
          metadata: { payment_id: session.paymentId, auction_id: session.auctionId },
        });
        return reply.redirect(session.successUrl);
      },
    );
  }
}
