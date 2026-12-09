CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE TABLE "auctions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seller_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"category" text NOT NULL,
	"photo_url" text NOT NULL,
	"starting_price" integer NOT NULL,
	"min_increment" integer NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"duration_seconds" integer NOT NULL,
	"closes_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"current_price" integer,
	"bid_count" integer DEFAULT 0 NOT NULL,
	"leader_id" uuid,
	"winner_id" uuid,
	"is_demo" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auctions_status_check" CHECK ("auctions"."status" in ('scheduled', 'live', 'ended', 'cancelled')),
	CONSTRAINT "auctions_starting_price_check" CHECK ("auctions"."starting_price" between 10000 and 20000000),
	CONSTRAINT "auctions_min_increment_check" CHECK ("auctions"."min_increment" between 1000 and 1000000),
	CONSTRAINT "auctions_duration_seconds_check" CHECK ("auctions"."duration_seconds" between 120 and 604800),
	CONSTRAINT "auctions_current_price_check" CHECK ("auctions"."current_price" is null or "auctions"."current_price" between 10000 and 20000000),
	CONSTRAINT "auctions_bid_count_check" CHECK ("auctions"."bid_count" >= 0),
	CONSTRAINT "auctions_winner_requires_ended_check" CHECK ("auctions"."winner_id" is null or "auctions"."status" = 'ended')
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_seller_id_users_id_fk" FOREIGN KEY ("seller_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_leader_id_users_id_fk" FOREIGN KEY ("leader_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auctions" ADD CONSTRAINT "auctions_winner_id_users_id_fk" FOREIGN KEY ("winner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auctions_status_starts_at_idx" ON "auctions" USING btree ("status","starts_at");--> statement-breakpoint
CREATE INDEX "auctions_status_closes_at_idx" ON "auctions" USING btree ("status","closes_at");--> statement-breakpoint
CREATE INDEX "auctions_category_idx" ON "auctions" USING btree ("category");--> statement-breakpoint
CREATE INDEX "auctions_seller_id_idx" ON "auctions" USING btree ("seller_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_unique" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_expires_at_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auctions_title_trgm_idx" ON "auctions" USING gin ("title" gin_trgm_ops);