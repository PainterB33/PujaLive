import { and, asc, eq, gt, isNotNull, isNull, lte, ne } from "drizzle-orm";
import type {
  AuctionNoticeRepository,
  EmailNoticeRecord,
} from "../../application/auction-notices.js";
import type { DbInstance } from "./client.js";
import { auctions, registrations, users } from "./schema.js";

/**
 * Pending start-notice emails (RF-013, RN-11): only verified, non-demo
 * registrants whose `email_sent_at` is still null. `email_sent_at` is written
 * exclusively after a successful send, so a crash can at worst re-send once.
 */
export function createAuctionNoticeRepository(db: DbInstance): AuctionNoticeRepository {
  return {
    async listPending({ now, until }): Promise<EmailNoticeRecord[]> {
      const rows = await db
        .select({
          userId: registrations.userId,
          auctionId: registrations.auctionId,
          email: users.email,
          auctionTitle: auctions.title,
          startsAt: auctions.startsAt,
        })
        .from(registrations)
        .innerJoin(auctions, eq(registrations.auctionId, auctions.id))
        .innerJoin(users, eq(registrations.userId, users.id))
        .where(
          and(
            isNull(registrations.emailSentAt),
            isNotNull(users.emailVerifiedAt),
            eq(users.isDemo, false),
            gt(auctions.startsAt, now),
            lte(auctions.startsAt, until),
            ne(auctions.status, "cancelled"),
          ),
        )
        .orderBy(asc(auctions.startsAt));
      return rows;
    },

    async markSent(userId, auctionId, at) {
      await db
        .update(registrations)
        .set({ emailSentAt: at })
        .where(and(eq(registrations.userId, userId), eq(registrations.auctionId, auctionId)));
    },
  };
}
