import { and, eq, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { agentCredentials, agentTokenIds, fleets, organisations, ships, users } from "../../schema";
import { claimTokenPostgres } from "../token-replay/postgres";
import type { KeyTokenStore } from "./store";

/** The key token queries and database clock PostgreSQL has always used, behind the store operations. */
export function keyTokenStorePostgres(db: EffectPgDatabase): KeyTokenStore {
  return {
    findCredentials: (fingerprint) =>
      Effect.gen(function* () {
        return yield* db
          .select({
            credential: agentCredentials,
            member: users,
            provider: organisations.provider,
            fleet: fleets.slug,
            ship: ships.name,
          })
          .from(agentCredentials)
          .innerJoin(
            users,
            and(
              eq(users.organisationId, agentCredentials.organisationId),
              eq(users.id, agentCredentials.userId),
            ),
          )
          .innerJoin(organisations, eq(organisations.id, agentCredentials.organisationId))
          .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
          .leftJoin(ships, eq(ships.id, users.agentShipId))
          .where(
            and(eq(agentCredentials.fingerprint, fingerprint), isNull(agentCredentials.revokedAt)),
          )
          .limit(2);
      }),
    claim: (claim) => claimTokenPostgres(db, claim),
    touch: (credentialId) =>
      Effect.gen(function* () {
        yield* db
          .update(agentCredentials)
          .set({ lastUsedAt: sql`now()` })
          .where(
            and(
              eq(agentCredentials.id, credentialId),
              sql`(${agentCredentials.lastUsedAt} is null or ${agentCredentials.lastUsedAt} < now() - interval '1 minute')`,
            ),
          );
      }),
    prune: () =>
      Effect.gen(function* () {
        yield* db
          .delete(agentTokenIds)
          .where(sql`${agentTokenIds.expiresAt} < now() - interval '5 minutes'`);
      }),
  };
}
