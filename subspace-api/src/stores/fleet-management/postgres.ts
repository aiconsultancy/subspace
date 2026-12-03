import { and, eq, isNull } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { agentCredentials, fleets, users } from "../../schema";
import type { ManagementReads } from "./reads";
import { fleetIdScope } from "../fleet-lookup/query";

export function managementReadsPostgres(db: EffectPgDatabase): ManagementReads {
  return {
    fleetExists: (organisationId, fleetId) =>
      db
        .select({ id: fleets.id })
        .from(fleets)
        .where(fleetIdScope(fleets, organisationId, fleetId))
        .pipe(Effect.map(([row]) => row !== undefined)),
    pairedMember: (fleetId, deviceId) =>
      db
        .select({ role: users.role, tokenRole: users.tokenRole, agentRank: users.agentRank })
        .from(agentCredentials)
        .innerJoin(
          users,
          and(
            eq(users.id, agentCredentials.userId),
            eq(users.organisationId, agentCredentials.organisationId),
          ),
        )
        .innerJoin(
          fleets,
          and(eq(fleets.id, fleetId), eq(fleets.organisationId, users.organisationId)),
        )
        .where(
          and(
            eq(agentCredentials.id, deviceId),
            isNull(agentCredentials.revokedAt),
            isNull(users.agentRank),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  };
}
