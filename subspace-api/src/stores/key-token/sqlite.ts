import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as schema from "../../db/sqlite-schema";
import { claimTokenSqlite } from "../token-replay/sqlite";
import type { KeyTokenStore } from "./store";

/**
 * The same key token operations as the PostgreSQL store, with the same strict boundaries: a
 * credential is touched when its last use is over a minute old, and a record is pruned once it
 * expired over five minutes ago.
 */
export function keyTokenStoreSqlite(db: SqliteDatabase): KeyTokenStore {
  return {
    findCredentials: (fingerprint) =>
      Effect.gen(function* () {
        return yield* db
          .select({
            credential: schema.agentCredentials,
            member: schema.users,
            provider: schema.organisations.provider,
            fleet: schema.fleets.slug,
            ship: schema.ships.name,
          })
          .from(schema.agentCredentials)
          .innerJoin(
            schema.users,
            and(
              eq(schema.users.organisationId, schema.agentCredentials.organisationId),
              eq(schema.users.id, schema.agentCredentials.userId),
            ),
          )
          .innerJoin(
            schema.organisations,
            eq(schema.organisations.id, schema.agentCredentials.organisationId),
          )
          .leftJoin(schema.fleets, eq(schema.fleets.id, schema.users.agentFleetId))
          .leftJoin(schema.ships, eq(schema.ships.id, schema.users.agentShipId))
          .where(
            and(
              eq(schema.agentCredentials.fingerprint, fingerprint),
              isNull(schema.agentCredentials.revokedAt),
            ),
          )
          .limit(2);
      }),
    claim: (claim) => claimTokenSqlite(db, claim),
    touch: (credentialId) =>
      Effect.gen(function* () {
        yield* db
          .update(schema.agentCredentials)
          .set({ lastUsedAt: schema.epochMilliseconds })
          .where(
            and(
              eq(schema.agentCredentials.id, credentialId),
              sql`(${schema.agentCredentials.lastUsedAt} is null or ${schema.agentCredentials.lastUsedAt} < ${schema.epochMilliseconds} - ${60 * 1000})`,
            ),
          );
      }),
    prune: () =>
      Effect.gen(function* () {
        yield* db
          .delete(schema.agentTokenIds)
          .where(
            sql`${schema.agentTokenIds.expiresAt} < ${schema.epochMilliseconds} - ${5 * 60 * 1000}`,
          );
      }),
  };
}
