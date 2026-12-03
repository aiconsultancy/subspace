import { eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { enrolmentTokens } from "../../schema";
import type { EnrolmentAuthStore } from "./contract";

/** The PostgreSQL grant read: a plain select by ID, with no lock. */
export function enrolmentAuthStorePostgres(db: EffectPgDatabase): EnrolmentAuthStore {
  return {
    findGrant: (tokenId) =>
      Effect.map(
        db.select().from(enrolmentTokens).where(eq(enrolmentTokens.id, tokenId)),
        ([row]) => row,
      ),
  };
}
