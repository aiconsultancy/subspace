import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { agentTokenIds } from "../../schema";
import type { TokenClaim, TokenClaimOutcome } from "./claim";

/** Records a token ID for its credential at most once. A failed write is an error, not a replay. */
export function claimTokenPostgres(db: EffectPgDatabase, claim: TokenClaim) {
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
