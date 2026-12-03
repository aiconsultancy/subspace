import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { agentCredentials, fleets, users } from "../../db/sqlite-schema";
import type { ManagementReads } from "./reads";

export function managementReadsSqlite(db: Pick<SqliteDatabase, "select">): ManagementReads {
  return {
    fleetExists: (organisationId, fleetId) =>
      db
        .select({ id: fleets.id })
        .from(fleets)
        .where(
          and(
            eq(fleets.id, fleetId.toLowerCase()),
            eq(fleets.organisationId, organisationId.toLowerCase()),
          ),
        )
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
          and(
            eq(fleets.id, fleetId.toLowerCase()),
            eq(fleets.organisationId, users.organisationId),
          ),
        )
        .where(
          and(
            eq(agentCredentials.id, deviceId.toLowerCase()),
            isNull(agentCredentials.revokedAt),
            isNull(users.agentRank),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  };
}
