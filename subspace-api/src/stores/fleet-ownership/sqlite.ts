import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { initiatives, projects, users } from "../../db/sqlite-schema";
import { sqliteRows } from "../fleet-reads/queries";
import { type FleetLink, fleetLinks } from "../initiative-fleets";
import type { FleetOwnershipReads } from "./contract";
import { ownershipRowScope } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/**
 * The ownership reads inside the caller's BEGIN IMMEDIATE transaction. That lock is taken before the
 * first read and held until commit, so a decision and the write it guards see one committed state,
 * as PostgreSQL's share locks give them. The reads open no transaction or connection of their own.
 */
export function fleetOwnershipSqlite(tx: SqliteTransaction): FleetOwnershipReads {
  return {
    agent: (organisationId, id) =>
      tx
        .select({ agentRank: users.agentRank, fleetId: users.agentFleetId })
        .from(users)
        .where(ownershipRowScope(users, organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    project: (organisationId, id) =>
      tx
        .select({ initiativeId: projects.initiativeId })
        .from(projects)
        .where(ownershipRowScope(projects, organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({ parentId: initiatives.parentId, fleetId: initiatives.fleetId })
          .from(initiatives)
          .where(ownershipRowScope(initiatives, organisationId, id));
        if (!row) return undefined;
        const links = yield* sqliteRows(tx)<FleetLink>(fleetLinks(organisationId, id));
        return links.length ? { ...row, fleetIds: links.map((link) => link.fleetId) } : row;
      }),
  };
}
