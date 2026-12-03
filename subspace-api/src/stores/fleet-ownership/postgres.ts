import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { initiatives, projects, users } from "../../schema";
import type { FleetOwnershipReads } from "./contract";

/** The ownership reads, each taking a share lock on its row until the transaction ends. */
export function fleetOwnershipPostgres(db: EffectPgDatabase): FleetOwnershipReads {
  return {
    agent: (organisationId, id) =>
      db
        .select({ agentRank: users.agentRank, fleetId: users.agentFleetId })
        .from(users)
        .where(and(eq(users.organisationId, organisationId), eq(users.id, id)))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    project: (organisationId, id) =>
      db
        .select({ initiativeId: projects.initiativeId })
        .from(projects)
        .where(and(eq(projects.organisationId, organisationId), eq(projects.id, id)))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      db
        .select({ parentId: initiatives.parentId, fleetId: initiatives.fleetId })
        .from(initiatives)
        .where(and(eq(initiatives.organisationId, organisationId), eq(initiatives.id, id)))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
  };
}
