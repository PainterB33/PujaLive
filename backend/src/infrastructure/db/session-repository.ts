import { and, eq, gt } from "drizzle-orm";
import type { SessionRepository } from "../../application/auth.js";
import type { DbInstance } from "./client.js";
import { sessions, users } from "./schema.js";

export function createSessionRepository(db: DbInstance): SessionRepository {
  return {
    async create(input) {
      await db.insert(sessions).values({
        userId: input.userId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
      });
    },

    async findUserByTokenHash(tokenHash, now) {
      const rows = await db
        .select({
          id: users.id,
          name: users.name,
          alias: users.alias,
          email: users.email,
          isDemo: users.isDemo,
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.userId, users.id))
        .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
        .limit(1);
      return rows[0] ?? null;
    },

    async deleteByTokenHash(tokenHash) {
      await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
    },
  };
}
