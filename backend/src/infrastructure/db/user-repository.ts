import { asc, eq } from "drizzle-orm";
import type { UserRepository } from "../../application/auth.js";
import type { DbInstance } from "./client.js";
import { users } from "./schema.js";

export function createUserRepository(db: DbInstance): UserRepository {
  return {
    async findByEmail(email) {
      const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
      return rows[0] ?? null;
    },

    async findById(id) {
      const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
      return rows[0] ?? null;
    },

    async aliasExists(alias) {
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.alias, alias))
        .limit(1);
      return rows.length > 0;
    },

    async create(input) {
      const rows = await db
        .insert(users)
        .values({
          name: input.name,
          alias: input.alias,
          email: input.email,
          passwordHash: input.passwordHash,
          isDemo: input.isDemo,
        })
        .returning();
      const row = rows[0];
      if (!row) throw new Error("user insert returned no row");
      return row;
    },

    async findDemoUser() {
      const rows = await db
        .select()
        .from(users)
        .where(eq(users.isDemo, true))
        .orderBy(asc(users.createdAt))
        .limit(1);
      return rows[0] ?? null;
    },
  };
}
