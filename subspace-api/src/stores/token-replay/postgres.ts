import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { agentTokenIds } from "../../schema";
import { claimTokenWith, type TokenClaim } from "./claim";

/** Records a token ID for its credential at most once. A failed write is an error, not a replay. */
export function claimTokenPostgres(db: Pick<EffectPgDatabase, "execute">, claim: TokenClaim) {
  return claimTokenWith((statement) => db.execute(statement, "objects"), agentTokenIds, claim);
}
