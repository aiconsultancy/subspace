import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { withExtendedStatementTimeout } from "../../db";
import {
  agentCredentials,
  agentTokenIds,
  fleets,
  organisations,
  serviceAgents,
  serviceIdentitySwitch,
  ships,
  users,
} from "../../schema";
import * as schema from "../../schema";
import { claimTokenPostgres } from "../token-replay/postgres";
import type { KeyTokenStore } from "./store";
import { activityJoin, credentialQuery } from "../sign-in-queries";

/** Whether the credential's last use is over a minute old, by the database clock. */
export const stampDue = sql<boolean>`(${agentCredentials.lastUsedAt} is null or ${agentCredentials.lastUsedAt} < now() - interval '1 minute')`;

/** The key token queries and database clock PostgreSQL has always used, behind the store operations. */
export function keyTokenStorePostgres(db: EffectPgDatabase): KeyTokenStore {
  const query = credentialQuery(schema);
  return {
    findCredentials: (fingerprint) =>
      db
        .select({
          ...query.fields,
          activityAt: schema.memberActivity.lastActiveAt,
          stampDue,
        })
        .from(agentCredentials)
        .innerJoin(users, query.memberJoin)
        .leftJoin(schema.memberActivity, activityJoin(schema))
        .innerJoin(organisations, query.organisationJoin)
        .leftJoin(fleets, query.fleetJoin)
        .leftJoin(ships, query.shipJoin)
        .leftJoin(serviceAgents, query.serviceJoin)
        .leftJoin(serviceIdentitySwitch, query.switchJoin)
        .where(query.where(fingerprint))
        .limit(2),
    findRevokedCredentials: (fingerprint) =>
      db
        .select(query.fields)
        .from(agentCredentials)
        .innerJoin(users, query.memberJoin)
        .innerJoin(organisations, query.organisationJoin)
        .leftJoin(fleets, query.fleetJoin)
        .leftJoin(ships, query.shipJoin)
        .leftJoin(serviceAgents, query.serviceJoin)
        .leftJoin(serviceIdentitySwitch, query.switchJoin)
        .where(query.revoked(fingerprint))
        .limit(2),
    claim: (claim) => claimTokenPostgres(db, claim),
    touch: (credentialId) =>
      Effect.gen(function* () {
        yield* db
          .update(agentCredentials)
          .set({ lastUsedAt: sql`now()` })
          .where(
            eq(
              agentCredentials.id,
              db
                .select({ id: agentCredentials.id })
                .from(agentCredentials)
                .where(and(eq(agentCredentials.id, credentialId), stampDue))
                .for("no key update", { skipLocked: true }),
            ),
          );
      }),
    prune: () =>
      withExtendedStatementTimeout(db, (tx) =>
        tx
          .delete(agentTokenIds)
          .where(sql`${agentTokenIds.expiresAt} < now() - interval '5 minutes'`)
          .pipe(Effect.asVoid),
      ),
  };
}
