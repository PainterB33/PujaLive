import { and, count, desc, eq, ilike, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type {
  AuctionRecord,
  AuctionRepository,
  RecentBidRecord,
} from "../../application/auctions.js";
import type { PaymentStatus } from "../../domain/payment.js";
import type { DbInstance } from "./client.js";
import { auctions, bids, payments, users } from "./schema.js";

export const winnerUsers = alias(users, "winner_users");
export const leaderUsers = alias(users, "leader_users");

/** Escape LIKE/ILIKE wildcards so user text is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** SQL mirror of domain effectiveStatus (§5.2) for status filtering. */
function effectiveStatusSql(now: Date): SQL {
  return sql`case
    when ${auctions.status} in ('cancelled', 'ended') then ${auctions.status}::text
    when ${auctions.startsAt} > ${now} then 'scheduled'
    when ${auctions.closesAt} > ${now} then 'live'
    else 'ended'
  end`;
}

const auctionWithSeller = {
  auction: auctions,
  sellerAlias: users.alias,
};

export const auctionWithSellerAndWinner = {
  ...auctionWithSeller,
  winnerAlias: winnerUsers.alias,
  leaderAlias: leaderUsers.alias,
  paymentStatus: payments.status,
  paymentAmount: payments.amount,
  paymentDueAt: payments.dueAt,
};

export function toAuctionRecord(row: {
  auction: typeof auctions.$inferSelect;
  sellerAlias: string;
  winnerAlias?: string | null;
  leaderAlias?: string | null;
  paymentStatus?: string | null;
  paymentAmount?: number | null;
  paymentDueAt?: Date | null;
}): AuctionRecord {
  return {
    ...row.auction,
    status: row.auction.status as AuctionRecord["status"],
    sellerAlias: row.sellerAlias,
    winnerAlias: row.winnerAlias ?? null,
    leaderAlias: row.leaderAlias ?? null,
    payment:
      row.paymentStatus != null && row.paymentAmount != null && row.paymentDueAt != null
        ? {
            status: row.paymentStatus as PaymentStatus,
            amount: row.paymentAmount,
            dueAt: row.paymentDueAt,
          }
        : null,
  };
}

export function createAuctionRepository(db: DbInstance): AuctionRepository {
  return {
    async create(input) {
      const rows = await db
        .insert(auctions)
        .values({
          sellerId: input.sellerId,
          title: input.title,
          description: input.description,
          category: input.category,
          photoUrl: input.photoUrl,
          startingPrice: input.startingPrice,
          minIncrement: input.minIncrement,
          startsAt: input.startsAt,
          durationSeconds: input.durationSeconds,
          closesAt: input.closesAt,
          status: input.status,
          isDemo: input.isDemo,
        })
        .returning({ id: auctions.id });
      const row = rows[0];
      if (!row) throw new Error("auction insert returned no row");
      return row;
    },

    async findById(id) {
      const rows = await db
        .select(auctionWithSellerAndWinner)
        .from(auctions)
        .innerJoin(users, eq(auctions.sellerId, users.id))
        .leftJoin(winnerUsers, eq(auctions.winnerId, winnerUsers.id))
        .leftJoin(leaderUsers, eq(auctions.leaderId, leaderUsers.id))
        .leftJoin(payments, eq(payments.auctionId, auctions.id))
        .where(eq(auctions.id, id))
        .limit(1);
      return rows[0] ? toAuctionRecord(rows[0]) : null;
    },

    async update(id, values) {
      const rows = await db
        .update(auctions)
        .set(values)
        .where(eq(auctions.id, id))
        .returning({ id: auctions.id });
      return rows[0] ?? null;
    },

    async list({ q, category, status, page, pageSize, now }) {
      const conditions: SQL[] = [];
      const trimmedQ = q?.trim();
      if (trimmedQ) {
        conditions.push(ilike(auctions.title, `%${escapeLike(trimmedQ)}%`));
      }
      if (category) {
        conditions.push(eq(auctions.category, category));
      }
      if (status) {
        conditions.push(sql`${effectiveStatusSql(now)} = ${status}`);
      }
      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const [rows, totalRows] = await Promise.all([
        db
          .select(auctionWithSeller)
          .from(auctions)
          .innerJoin(users, eq(auctions.sellerId, users.id))
          .where(where)
          .orderBy(desc(auctions.createdAt))
          .limit(pageSize)
          .offset((page - 1) * pageSize),
        db.select({ value: count() }).from(auctions).where(where),
      ]);

      return {
        rows: rows.map(toAuctionRecord),
        total: totalRows[0]?.value ?? 0,
      };
    },

    async listRecentBids(auctionId, limit): Promise<RecentBidRecord[]> {
      const rows = await db
        .select({
          id: bids.id,
          bidderAlias: users.alias,
          amount: bids.amount,
          seq: bids.seq,
          acceptedAt: bids.acceptedAt,
        })
        .from(bids)
        .innerJoin(users, eq(bids.bidderId, users.id))
        .where(eq(bids.auctionId, auctionId))
        .orderBy(desc(bids.seq))
        .limit(limit);
      return rows;
    },
  };
}
