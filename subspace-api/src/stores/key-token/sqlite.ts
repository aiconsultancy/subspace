import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as schema from "../../db/sqlite-schema";
import { claimTokenSqlite } from "../token-replay/sqlite";
import type { KeyTokenStore } from "./store";
import { activityJoin, credentialQuery } from "../sign-in-queries";

/** Whether the credential's last use is over a minute old, by the database clock. */
export const stampDue =
  sql`(${schema.agentCredentials.lastUsedAt} is null or ${schema.agentCredentials.lastUsedAt} < ${schema.epochMilliseconds} - ${60 * 1000})`.mapWith(
    Boolean,
  );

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
          stampDue,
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
        yield* db
          .update(schema.agentCredentials)
          .set({ lastUsedAt: schema.epochMilliseconds })
          .where(and(eq(schema.agentCredentials.id, credentialId), stampDue));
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
