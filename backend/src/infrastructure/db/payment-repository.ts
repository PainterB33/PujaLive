import { and, eq } from "drizzle-orm";
import type {
  AuctionPayment,
  PaymentRecord,
  PaymentRecordStatus,
  PaymentRepository,
  PaymentTx,
} from "../../application/payments.js";
import type { DbInstance } from "./client.js";
import { auctions, paymentEvents, payments } from "./schema.js";

type PaymentRow = typeof payments.$inferSelect;

function toRecord(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    auctionId: row.auctionId,
    winnerId: row.winnerId,
    amount: row.amount,
    status: row.status as PaymentRecordStatus,
    provider: row.provider,
    providerRef: row.providerRef,
    dueAt: row.dueAt,
  };
}

/**
 * Postgres adapter for payments (§5.4, §6). Reads join `auctions` for the
 * product name shown at checkout; every write is guarded by the current
 * status so repeated calls are no-ops.
 */
export function createPaymentRepository(db: DbInstance): PaymentRepository {
  return {
    async getByAuctionId(auctionId): Promise<AuctionPayment | null> {
      const rows = await db
        .select({ payment: payments, auctionTitle: auctions.title })
        .from(payments)
        .innerJoin(auctions, eq(auctions.id, payments.auctionId))
        .where(eq(payments.auctionId, auctionId))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return { ...toRecord(row.payment), auctionTitle: row.auctionTitle };
    },

    withPaymentTx(fn) {
      return db.transaction(async (tx) => {
        const handle: PaymentTx = {
          async getPaymentById(id) {
            const rows = await tx.select().from(payments).where(eq(payments.id, id)).limit(1);
            const row = rows[0];
            return row ? toRecord(row) : null;
          },

          async recordEvent(provider, eventId) {
            const rows = await tx
              .insert(paymentEvents)
              .values({ provider, eventId })
              .onConflictDoNothing()
              .returning({ eventId: paymentEvents.eventId });
            return rows.length > 0;
          },

          async markPaid(paymentId, providerRef) {
            await tx
              .update(payments)
              .set({
                status: "paid",
                ...(providerRef ? { providerRef } : {}),
                updatedAt: new Date(),
              })
              .where(and(eq(payments.id, paymentId), eq(payments.status, "pending")));
          },
        };
        return fn(handle);
      });
    },

    async attachCheckoutSession(paymentId, sessionId, now) {
      await db
        .update(payments)
        .set({ providerRef: sessionId, updatedAt: now })
        .where(and(eq(payments.id, paymentId), eq(payments.status, "pending")));
    },

    async expirePayment(paymentId, now) {
      await db
        .update(payments)
        .set({ status: "expired", updatedAt: now })
        .where(and(eq(payments.id, paymentId), eq(payments.status, "pending")));
    },
  };
}
