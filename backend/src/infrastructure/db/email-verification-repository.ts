import { and, eq, gt, isNull } from "drizzle-orm";
import type { EmailVerificationRepository } from "../../application/verification.js";
import type { DbInstance } from "./client.js";
import { emailVerifications, users } from "./schema.js";

export function createEmailVerificationRepository(db: DbInstance): EmailVerificationRepository {
  return {
    async create(input) {
      await db.insert(emailVerifications).values({
        tokenHash: input.tokenHash,
        userId: input.userId,
        expiresAt: input.expiresAt,
      });
    },

    async findValid(tokenHash, now) {
      const rows = await db
        .select({ userId: emailVerifications.userId })
        .from(emailVerifications)
        .where(
          and(eq(emailVerifications.tokenHash, tokenHash), gt(emailVerifications.expiresAt, now)),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    async delete(tokenHash) {
      await db.delete(emailVerifications).where(eq(emailVerifications.tokenHash, tokenHash));
    },

    async markUserVerified(userId, at) {
      const rows = await db
        .update(users)
        .set({ emailVerifiedAt: at })
        .where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)))
        .returning({ id: users.id });
      return rows.length > 0;
    },
  };
}
