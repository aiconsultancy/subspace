import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { agentCredentials, organisations, users } from "../../db/sqlite-schema";
import { keyTokenStoreSqlite } from "../key-token/sqlite";
import type { IrcSignInStore } from "./contract";

export function ircSignInStoreSqlite(db: SqliteDatabase): IrcSignInStore {
  return {
    certificates: (org, fingerprint) =>
      db
        .select({
          credentialId: agentCredentials.id,
          scopes: agentCredentials.scopes,
          userId: users.id,
          agentRank: users.agentRank,
          active: users.active,
          username: users.username,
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
        .where(
          and(
            eq(agentCredentials.fingerprint, fingerprint),
            isNull(agentCredentials.revokedAt),
            eq(organisations.provider, org.provider),
            eq(organisations.externalId, org.externalOrganisation),
          ),
        )
        .limit(2),
    account: (userId) =>
      db
        .select({
          organisationId: users.organisationId,
          active: users.active,
          username: users.username,
          provider: organisations.provider,
          externalId: organisations.externalId,
        })
        .from(users)
        .innerJoin(organisations, eq(organisations.id, users.organisationId))
        .where(eq(users.id, userId))
        .pipe(Effect.map(([row]) => row)),
    activeScopes: (organisationId, userId, credentialId) =>
      db
        .select({ scopes: agentCredentials.scopes })
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.userId, userId),
            eq(agentCredentials.id, credentialId),
            isNull(agentCredentials.revokedAt),
          ),
        )
        .pipe(Effect.map(([row]) => row?.scopes)),
    touch: keyTokenStoreSqlite(db).touch,
  };
}
