import { and, asc, count, eq, gt, lte, ne, sql } from "drizzle-orm";
import type { RegistrationRepository } from "../../application/registrations.js";
import type { DbInstance } from "./client.js";
import { auctions, payments, registrations, users } from "./schema.js";
import {
  auctionWithSellerAndWinner,
  leaderUsers,
  toAuctionRecord,
  winnerUsers,
} from "./auction-repository.js";

export function createRegistrationRepository(db: DbInstance): RegistrationRepository {
  return {
    async register(userId, auctionId) {
      // ON CONFLICT DO NOTHING keeps re-registration idempotent (RF-011).
      await db
        .insert(registrations)
        .values({ userId, auctionId })
        .onConflictDoNothing({ target: [registrations.userId, registrations.auctionId] });
    },

    async unregister(userId, auctionId) {
      const rows = await db
        .delete(registrations)
        .where(and(eq(registrations.userId, userId), eq(registrations.auctionId, auctionId)))
        .returning({ userId: registrations.userId });
      return rows.length > 0;
    },

    async listForUser(userId, { page, pageSize, now }) {
      const where = eq(registrations.userId, userId);
      const [rows, totalRows] = await Promise.all([
        db
          .select(auctionWithSellerAndWinner)
          .from(registrations)
          .innerJoin(auctions, eq(registrations.auctionId, auctions.id))
          .innerJoin(users, eq(auctions.sellerId, users.id))
          .leftJoin(winnerUsers, eq(auctions.winnerId, winnerUsers.id))
          .leftJoin(leaderUsers, eq(auctions.leaderId, leaderUsers.id))
          .leftJoin(payments, eq(payments.auctionId, auctions.id))
          .where(where)
          // Soonest start first; ended/cancelled lots sink to the bottom.
          .orderBy(
            sql`case when ${auctions.status} in ('ended', 'cancelled') or ${auctions.closesAt} <= ${now} then 1 else 0 end`,
            asc(auctions.startsAt),
          )
          .limit(pageSize)
          .offset((page - 1) * pageSize),
        db.select({ value: count() }).from(registrations).where(where),
      ]);
      return { rows: rows.map(toAuctionRecord), total: totalRows[0]?.value ?? 0 };
    },

    async listUpcomingForUser(userId, { now, until }) {
      const rows = await db
        .select(auctionWithSellerAndWinner)
        .from(registrations)
        .innerJoin(auctions, eq(registrations.auctionId, auctions.id))
        .innerJoin(users, eq(auctions.sellerId, users.id))
        .leftJoin(winnerUsers, eq(auctions.winnerId, winnerUsers.id))
        .leftJoin(leaderUsers, eq(auctions.leaderId, leaderUsers.id))
        .leftJoin(payments, eq(payments.auctionId, auctions.id))
        .where(
          and(
            eq(registrations.userId, userId),
            gt(auctions.startsAt, now),
            lte(auctions.startsAt, until),
            ne(auctions.status, "cancelled"),
          ),
        )
        .orderBy(asc(auctions.startsAt));
      return rows.map(toAuctionRecord);
    },

    async isRegistered(userId, auctionId) {
      const rows = await db
        .select({ userId: registrations.userId })
        .from(registrations)
        .where(and(eq(registrations.userId, userId), eq(registrations.auctionId, auctionId)))
        .limit(1);
      return rows.length > 0;
    },
  };
}
