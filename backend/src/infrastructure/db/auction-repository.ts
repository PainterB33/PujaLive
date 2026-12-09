import { and, count, desc, eq, ilike, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AuctionRepository, AuctionRecord } from "../../application/auctions.js";
import type { DbInstance } from "./client.js";
import { auctions, users } from "./schema.js";

const winnerUsers = alias(users, "winner_users");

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

const auctionWithSellerAndWinner = {
  ...auctionWithSeller,
  winnerAlias: winnerUsers.alias,
};

function toRecord(row: {
  auction: typeof auctions.$inferSelect;
  sellerAlias: string;
  winnerAlias?: string | null;
}): AuctionRecord {
  return {
    ...row.auction,
    status: row.auction.status as AuctionRecord["status"],
    sellerAlias: row.sellerAlias,
    winnerAlias: row.winnerAlias ?? null,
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
        .where(eq(auctions.id, id))
        .limit(1);
      return rows[0] ? toRecord(rows[0]) : null;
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
        rows: rows.map(toRecord),
        total: totalRows[0]?.value ?? 0,
      };
    },
  };
}
