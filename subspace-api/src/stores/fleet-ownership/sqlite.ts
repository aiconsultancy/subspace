import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { initiatives, projects, users } from "../../db/sqlite-schema";
import type { FleetOwnershipReads } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUIDs; PostgreSQL compares them without regard to case.
const canonical = (id: string) => id.toLowerCase();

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
        .where(
          and(eq(users.organisationId, canonical(organisationId)), eq(users.id, canonical(id))),
        )
        .pipe(Effect.map(([row]) => row)),
    project: (organisationId, id) =>
      tx
        .select({ initiativeId: projects.initiativeId })
        .from(projects)
        .where(
          and(
            eq(projects.organisationId, canonical(organisationId)),
            eq(projects.id, canonical(id)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      tx
        .select({ parentId: initiatives.parentId, fleetId: initiatives.fleetId })
        .from(initiatives)
        .where(
          and(
            eq(initiatives.organisationId, canonical(organisationId)),
            eq(initiatives.id, canonical(id)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  };
}
