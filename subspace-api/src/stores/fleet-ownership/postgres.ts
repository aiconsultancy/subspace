import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { initiatives, projects, users } from "../../schema";
import { postgresRows } from "../fleet-reads/queries";
import { type FleetLink, fleetLinks } from "../initiative-fleets";
import type { FleetOwnershipReads } from "./contract";
import { ownershipRowScope } from "./query";

/** The ownership reads, each taking a share lock on its row until the transaction ends. */
export function fleetOwnershipPostgres(db: EffectPgDatabase): FleetOwnershipReads {
  return {
    agent: (organisationId, id) =>
      db
        .select({ agentRank: users.agentRank, fleetId: users.agentFleetId })
        .from(users)
        .where(ownershipRowScope(users, organisationId, id))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    project: (organisationId, id) =>
      db
        .select({ initiativeId: projects.initiativeId })
        .from(projects)
        .where(ownershipRowScope(projects, organisationId, id))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ parentId: initiatives.parentId, fleetId: initiatives.fleetId })
          .from(initiatives)
          .where(ownershipRowScope(initiatives, organisationId, id))
          .for("share");
        if (!row) return undefined;
        const links = yield* postgresRows(db)<FleetLink>(fleetLinks(organisationId, id));
        return links.length ? { ...row, fleetIds: links.map((link) => link.fleetId) } : row;
      }),
  };
}
