import { and, eq, isNull } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { agentCredentials, serviceAgents, users } from "../../schema";
import type { CallerRecheck, PeopleLookup } from "./contract";

type Reader = Pick<EffectPgDatabase, "select">;

export function peopleLookupPostgres(db: Reader): PeopleLookup {
  return (organisationId, memberId) =>
    db
      .select()
      .from(users)
      .where(
        and(
          eq(users.organisationId, organisationId),
          eq(users.id, memberId),
          isNull(users.agentRank),
        ),
      )
      .pipe(Effect.map(([row]) => row));
}

/** Acquire the existing row locks after the caller has locked its organisation. */
export function callerRecheckPostgres(tx: Reader): CallerRecheck {
  return {
    membership: (organisationId, memberId) =>
      tx
        .select({ active: users.active, role: users.role, tokenRole: users.tokenRole })
        .from(users)
        .where(and(eq(users.organisationId, organisationId), eq(users.id, memberId)))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    credentialActive: (id) =>
      tx
        .select({ id: agentCredentials.id })
        .from(agentCredentials)
        .where(and(eq(agentCredentials.id, id), isNull(agentCredentials.revokedAt)))
        .for("share")
        .pipe(Effect.map(([row]) => Boolean(row))),
    serviceActive: (organisationId, memberId) =>
      tx
        .select({ id: serviceAgents.userId })
        .from(serviceAgents)
        .where(
          and(
            eq(serviceAgents.organisationId, organisationId),
            eq(serviceAgents.userId, memberId),
            isNull(serviceAgents.deactivatedAt),
            isNull(serviceAgents.suspendedAt),
          ),
        )
        .for("share")
        .pipe(Effect.map(([row]) => Boolean(row))),
  };
}
