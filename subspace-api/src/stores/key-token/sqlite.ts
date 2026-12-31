import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as schema from "../../db/sqlite-schema";
import { claimTokenSqlite } from "../token-replay/sqlite";
import type { KeyTokenStore } from "./store";
import { activityJoin, credentialQuery } from "../sign-in-queries";

/**
 * The same key token operations as the PostgreSQL store, with the same strict boundaries: a
 * credential is touched when its last use is over a minute old, and a record is pruned once it
 * expired over five minutes ago.
 */
export function keyTokenStoreSqlite(db: SqliteDatabase): KeyTokenStore {
  const query = credentialQuery(schema);
  return {
    findCredentials: (fingerprint) =>
      db
        .select({
          ...query.fields,
          activityAt: schema.memberActivity.lastActiveAt,
          lastUsedAt: schema.agentCredentials.lastUsedAt,
        })
        .from(schema.agentCredentials)
        .innerJoin(schema.users, query.memberJoin)
        .leftJoin(schema.memberActivity, activityJoin(schema))
        .innerJoin(schema.organisations, query.organisationJoin)
        .leftJoin(schema.fleets, query.fleetJoin)
        .leftJoin(schema.ships, query.shipJoin)
        .leftJoin(schema.serviceAgents, query.serviceJoin)
        .leftJoin(schema.serviceIdentitySwitch, query.switchJoin)
        .where(query.where(fingerprint))
        .limit(2),
    findRevokedCredentials: (fingerprint) =>
      db
        .select(query.fields)
        .from(schema.agentCredentials)
        .innerJoin(schema.users, query.memberJoin)
        .innerJoin(schema.organisations, query.organisationJoin)
        .leftJoin(schema.fleets, query.fleetJoin)
        .leftJoin(schema.ships, query.shipJoin)
        .leftJoin(schema.serviceAgents, query.serviceJoin)
        .leftJoin(schema.serviceIdentitySwitch, query.switchJoin)
        .where(query.revoked(fingerprint))
        .limit(2),
    claim: (claim) => claimTokenSqlite(db, claim),
    touch: (credentialId) =>
      Effect.gen(function* () {
        // Check via a lock-free WAL read first so steady-state requests avoid taking the write lock.
        const [existing] = yield* db
          .select({ lastUsedAt: schema.agentCredentials.lastUsedAt })
          .from(schema.agentCredentials)
          .where(eq(schema.agentCredentials.id, credentialId))
          .limit(1);
        if (existing?.lastUsedAt && Date.now() - existing.lastUsedAt.getTime() < 60 * 1000) return;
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
