import type { SqliteDatabase } from "../../db/sqlite";
import { agentTokenIds } from "../../db/sqlite-schema";
import { claimTokenWith, type TokenClaim } from "./claim";

/** Records a token ID for its credential at most once. A failed write is an error, not a replay. */
export function claimTokenSqlite(db: Pick<SqliteDatabase, "all">, claim: TokenClaim) {
  return claimTokenWith((statement) => db.all(statement), agentTokenIds, claim);
}
