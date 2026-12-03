import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { agentTokenIds } from "../../db/sqlite-schema";
import type { TokenClaim, TokenClaimOutcome } from "./claim";

/** Records a token ID for its credential at most once. A failed write is an error, not a replay. */
export function claimTokenSqlite(db: SqliteDatabase, claim: TokenClaim) {
  return Effect.gen(function* () {
    const [fresh] = yield* db
      .insert(agentTokenIds)
      .values({
        credentialId: claim.credentialId,
        jti: claim.jti,
        expiresAt: claim.expiresAt,
      })
      .onConflictDoNothing()
      .returning({ jti: agentTokenIds.jti });
    const outcome: TokenClaimOutcome = fresh ? "accepted" : "replayed";
    return outcome;
  });
}
