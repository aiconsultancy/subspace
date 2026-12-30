import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import { onBackend } from "./db/selected";
import { type Member } from "./identity";
import {
  type ChannelChanges,
  type CreateInitiative,
  type InitiativeQuery,
  type InitiativeEdit,
} from "./initiative-contract";
import { initiativeFleets, initiatives } from "./schema";
import {
  assignFleetWith,
  createInitiativeWith,
  updateChannelsWith,
  updateInitiativeWith,
} from "./stores/initiative-writes/policy";
import { initiativeWritesPostgres } from "./stores/initiative-writes/postgres";
import { initiativeWritesSqlite } from "./stores/initiative-writes/sqlite";
import {
  listInitiativeProjectsPostgres,
  listInitiativesPostgres,
  memberInitiativesPostgres,
  readInitiativePostgres,
} from "./stores/initiative-reads/postgres";
import {
  listInitiativeProjectsSqlite,
  listInitiativesSqlite,
  memberInitiativesSqlite,
  readInitiativeSqlite,
} from "./stores/initiative-reads/sqlite";

type Db = (typeof Database)["Service"];
const maxAncestorDepth = 5;

export const memberInitiatives = (member: Member) =>
  onBackend({
    postgres: (db) => memberInitiativesPostgres(db, member),
    sqlite: ({ db }) => memberInitiativesSqlite(db, member),
  });

export const shellInitiatives = (member: Member) => {
  const query = { includeArchived: true, limit: 200 };
  return onBackend({
    postgres: (db) => listInitiativesPostgres(db, member, query, true),
    sqlite: ({ db }) => listInitiativesSqlite(db, member, query, true),
  }).pipe(
    Effect.map(({ items, memberIds, nextCursor }) =>
      memberIds && nextCursor === null ? { items, memberIds } : undefined,
    ),
  );
};

export const listInitiatives = (member: Member, query: typeof InitiativeQuery.Type) =>
  onBackend({
    postgres: (db) => listInitiativesPostgres(db, member, query),
    sqlite: ({ db }) => listInitiativesSqlite(db, member, query),
  });

export const getInitiative = (member: Member, id: string) =>
  onBackend({
    postgres: (db) => readInitiativePostgres(db, member, id),
    sqlite: ({ db }) => readInitiativeSqlite(db, member, id),
  });

export const listInitiativeProjects = (
  member: Member,
  id: string,
  query: { scope?: "all" | "direct"; limit?: number; cursor?: string },
) =>
  onBackend({
    postgres: (db) => listInitiativeProjectsPostgres(db, member, id, query),
    sqlite: ({ db }) => listInitiativeProjectsSqlite(db, member, id, query),
  });

export const createInitiative = (member: Member, payload: typeof CreateInitiative.Type) =>
  onBackend({
    postgres: (db) => createInitiativeWith(initiativeWritesPostgres(db), member, payload),
    sqlite: (activity) => createInitiativeWith(initiativeWritesSqlite(activity), member, payload),
  });

export const updateInitiative = (member: Member, id: string, payload: InitiativeEdit) =>
  onBackend({
    postgres: (db) => updateInitiativeWith(initiativeWritesPostgres(db), member, id, payload),
    sqlite: (activity) =>
      updateInitiativeWith(initiativeWritesSqlite(activity), member, id, payload),
  });

export const assignFleet = (
  member: Member,
  id: string,
  assignment: Parameters<typeof assignFleetWith>[3],
) =>
  onBackend({
    postgres: (db) =>
      assignFleetWith(initiativeWritesPostgres(db), member, id.toLowerCase(), assignment),
    sqlite: (activity) =>
      assignFleetWith(initiativeWritesSqlite(activity), member, id.toLowerCase(), assignment),
  });

export const updateChannels = (member: Member, id: string, payload: typeof ChannelChanges.Type) =>
  onBackend({
    postgres: (db) => updateChannelsWith(initiativeWritesPostgres(db), member, id, payload),
    sqlite: (activity) => updateChannelsWith(initiativeWritesSqlite(activity), member, id, payload),
  });

/** Read placement facts inside a write transaction holding the organisation lock. */
export function initiativePlacements(
  db: Db,
  organisationId: string,
  selector: { name: string } | { id: string } | { ids: readonly string[] } | { fleetId: string },
) {
  if ("ids" in selector && !selector.ids.length) {
    return Effect.succeed<
      { id: string; archived: boolean; fleetId: string | null; ancestorIds: string[] }[]
    >([]);
  }
  const match =
    "id" in selector
      ? eq(initiatives.id, selector.id)
      : "ids" in selector
        ? inArray(initiatives.id, [...selector.ids])
        : "fleetId" in selector
          ? sql`(${initiatives.fleetId} = ${selector.fleetId} or exists (
            select 1 from ${initiativeFleets}
            where ${initiativeFleets.organisationId} = ${initiatives.organisationId}
              and ${initiativeFleets.initiativeId} = ${initiatives.id}
              and ${initiativeFleets.fleetId} = ${selector.fleetId}
          ))`
          : eq(initiatives.name, selector.name);
  return db
    .execute<{ id: string; archived: boolean; fleetId: string | null; ancestorIds: string[] }>(sql`
    with recursive lineage(candidate_id, id, parent_id, fleet_id, archived, depth) as (
      select id, id, parent_id, fleet_id, archived, 0
      from ${initiatives}
      where ${and(eq(initiatives.organisationId, organisationId), match)}
      union all
      select child.candidate_id, parent.id, parent.parent_id, parent.fleet_id, parent.archived, child.depth + 1
      from lineage child
      join ${initiatives} parent on parent.id = child.parent_id and parent.organisation_id = ${organisationId}
    ) cycle id set cyclic using traversal
    select candidate_id as id,
      bool_or(archived) filter (where depth <= ${maxAncestorDepth}) as archived,
      array_agg(id order by depth) filter (where depth <= ${maxAncestorDepth}) as "ancestorIds",
      (array_agg(fleet_id order by depth) filter (where fleet_id is not null))[1] as "fleetId"
    from lineage where not cyclic group by candidate_id
  `)
    .pipe(Effect.map(({ rows }) => rows));
}
