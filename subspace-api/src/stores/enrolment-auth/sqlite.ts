import { eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { enrolmentTokens } from "../../db/sqlite-schema";
import type { EnrolmentAuthStore } from "./contract";

/** The SQLite grant read: the same select by ID as PostgreSQL, with canonical lower-case IDs. */
export function enrolmentAuthStoreSqlite(db: SqliteDatabase): EnrolmentAuthStore {
  return {
    findGrant: (tokenId) =>
      Effect.map(
        db.select().from(enrolmentTokens).where(eq(enrolmentTokens.id, tokenId.toLowerCase())),
        ([row]) => row,
      ),
  };
}
