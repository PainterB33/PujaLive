import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    alias: text("alias").notNull().unique(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash"),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true, mode: "date" }),
    isDemo: boolean("is_demo").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [check("users_email_lowercase_check", sql`${table.email} = lower(${table.email})`)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("sessions_token_hash_unique").on(table.tokenHash),
    index("sessions_expires_at_idx").on(table.expiresAt),
    index("sessions_user_id_idx").on(table.userId),
  ],
);

export const auctions = pgTable(
  "auctions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sellerId: uuid("seller_id")
      .notNull()
      .references(() => users.id),
    title: text("title").notNull(),
    description: text("description").notNull(),
    category: text("category").notNull(),
    photoUrl: text("photo_url").notNull(),
    startingPrice: integer("starting_price").notNull(),
    minIncrement: integer("min_increment").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }).notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    closesAt: timestamp("closes_at", { withTimezone: true, mode: "date" }).notNull(),
    status: text("status").notNull().default("scheduled"),
    currentPrice: integer("current_price"),
    bidCount: integer("bid_count").notNull().default(0),
    leaderId: uuid("leader_id").references(() => users.id),
    winnerId: uuid("winner_id").references(() => users.id),
    isDemo: boolean("is_demo").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "auctions_status_check",
      sql`${table.status} in ('scheduled', 'live', 'ended', 'cancelled')`,
    ),
    check("auctions_starting_price_check", sql`${table.startingPrice} between 10000 and 20000000`),
    check("auctions_min_increment_check", sql`${table.minIncrement} between 1000 and 1000000`),
    check("auctions_duration_seconds_check", sql`${table.durationSeconds} between 120 and 604800`),
    check(
      "auctions_current_price_check",
      sql`${table.currentPrice} is null or ${table.currentPrice} between 10000 and 20000000`,
    ),
    check("auctions_bid_count_check", sql`${table.bidCount} >= 0`),
    check(
      "auctions_winner_requires_ended_check",
      sql`${table.winnerId} is null or ${table.status} = 'ended'`,
    ),
    index("auctions_status_starts_at_idx").on(table.status, table.startsAt),
    index("auctions_status_closes_at_idx").on(table.status, table.closesAt),
    index("auctions_category_idx").on(table.category),
    index("auctions_seller_id_idx").on(table.sellerId),
  ],
);

export const bids = pgTable(
  "bids",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    auctionId: uuid("auction_id")
      .notNull()
      .references(() => auctions.id),
    bidderId: uuid("bidder_id")
      .notNull()
      .references(() => users.id),
    amount: integer("amount").notNull(),
    seq: integer("seq").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("bids_auction_id_amount_unique").on(table.auctionId, table.amount),
    uniqueIndex("bids_auction_id_seq_unique").on(table.auctionId, table.seq),
    check("bids_amount_check", sql`${table.amount} between 10000 and 20000000`),
    check("bids_seq_check", sql`${table.seq} >= 1`),
    index("bids_auction_id_idx").on(table.auctionId),
    index("bids_bidder_id_idx").on(table.bidderId),
  ],
);

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    auctionId: uuid("auction_id")
      .notNull()
      .references(() => auctions.id),
    winnerId: uuid("winner_id")
      .notNull()
      .references(() => users.id),
    amount: integer("amount").notNull(),
    status: text("status").notNull().default("pending"),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref"),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("payments_auction_id_unique").on(table.auctionId),
    check("payments_status_check", sql`${table.status} in ('pending', 'paid', 'expired')`),
    check("payments_amount_check", sql`${table.amount} between 10000 and 20000000`),
    index("payments_winner_id_idx").on(table.winnerId),
    index("payments_status_due_at_idx").on(table.status, table.dueAt),
  ],
);

/** Webhook idempotency: each provider event is recorded exactly once (§5.4). */
export const paymentEvents = pgTable(
  "payment_events",
  {
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.provider, table.eventId] })],
);

/**
 * Auction registrations (RF-011..RF-013, §6): one row per user+auction.
 * `in_app_notified_at` / `email_sent_at` are set by the notice senders (F6);
 * `email_sent_at` is written only after a successful send (best effort).
 */
export const registrations = pgTable(
  "registrations",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    auctionId: uuid("auction_id")
      .notNull()
      .references(() => auctions.id, { onDelete: "cascade" }),
    inAppNotifiedAt: timestamp("in_app_notified_at", { withTimezone: true, mode: "date" }),
    emailSentAt: timestamp("email_sent_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.auctionId] }),
    index("registrations_auction_id_idx").on(table.auctionId),
  ],
);

/**
 * Email verification tokens (RF-013, §6): only the SHA-256 hash is stored.
 * A user may hold several outstanding tokens; each is single-use.
 */
export const emailVerifications = pgTable(
  "email_verifications",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [index("email_verifications_user_id_idx").on(table.userId)],
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type AuctionRow = typeof auctions.$inferSelect;
export type NewAuctionRow = typeof auctions.$inferInsert;
export type BidRow = typeof bids.$inferSelect;
export type NewBidRow = typeof bids.$inferInsert;
export type PaymentRow = typeof payments.$inferSelect;
export type NewPaymentRow = typeof payments.$inferInsert;
export type PaymentEventRow = typeof paymentEvents.$inferSelect;
export type NewPaymentEventRow = typeof paymentEvents.$inferInsert;
export type RegistrationRow = typeof registrations.$inferSelect;
export type NewRegistrationRow = typeof registrations.$inferInsert;
export type EmailVerificationRow = typeof emailVerifications.$inferSelect;
export type NewEmailVerificationRow = typeof emailVerifications.$inferInsert;
