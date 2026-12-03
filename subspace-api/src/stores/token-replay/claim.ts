/** A token ID presented by a credential, and the instant after which its record may be removed. */
export interface TokenClaim {
  readonly credentialId: string;
  readonly jti: string;
  readonly expiresAt: Date;
}

/** Whether the token ID was newly recorded for the credential, or was already present. */
export type TokenClaimOutcome = "accepted" | "replayed";

type ClaimTable = typeof postgres.agentTokenIds | typeof sqlite.agentTokenIds;

/** A single atomic claim. Bind through the native columns, especially the expiry timestamp. */
export function claimTokenWith<E>(
  run: (statement: SQL) => Effect.Effect<readonly unknown[], E>,
  table: ClaimTable,
  claim: TokenClaim,
) {
  const { credentialId, jti, expiresAt } = table;
  return run(sql`
    insert into ${table} (${sql.identifier(credentialId.name)}, ${sql.identifier(jti.name)}, ${sql.identifier(expiresAt.name)})
    values (${sql.param(claim.credentialId, credentialId)}, ${sql.param(claim.jti, jti)}, ${sql.param(claim.expiresAt, expiresAt)})
    on conflict do nothing
    returning 1
  `).pipe(Effect.map((rows): TokenClaimOutcome => (rows.length ? "accepted" : "replayed")));
}
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
