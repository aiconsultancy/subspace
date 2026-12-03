import { and, asc, eq, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativeQuery } from "../../initiative-contract";
import { fleetReadDtos } from "../fleet-reads/reads";
import { loadFleetReadsSqlite } from "../fleet-reads/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { decodeSqliteProject } from "../project-lookup/sqlite";
import {
  distinctFleets,
  type InitiativeProjectRow,
  type InitiativeReads,
  joinInitiativeRows,
  listInitiativeProjectsWith,
  listInitiativesWith,
  memberInitiativesWith,
  readInitiativeWith,
} from "./reads";

type SqliteReader = Pick<SqliteDatabase, "select">;
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// The pinned PostgreSQL image orders these names bytewise. Do not change PostgreSQL's own collation.
const byName = (column: SQLWrapper) => sql`${column} collate binary`;

/** Every initiative of the organisation with its owner, fleet and contacts. */
export function loadInitiativeRowsSqlite(db: SqliteReader, organisationId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select({
        initiative: sqlite.initiatives,
        ownerName: sqlite.users.displayName,
        ownerAvailable: sqlite.users.active,
        fleet: sqlite.fleets,
      })
      .from(sqlite.initiatives)
      .innerJoin(
        sqlite.users,
        and(
          eq(sqlite.users.id, sqlite.initiatives.ownerId),
          eq(sqlite.users.organisationId, organisationId),
        ),
      )
      .leftJoin(
        sqlite.fleets,
        and(
          eq(sqlite.fleets.id, sqlite.initiatives.fleetId),
          eq(sqlite.fleets.organisationId, organisationId),
        ),
      )
      .where(eq(sqlite.initiatives.organisationId, organisationId))
      .orderBy(byName(sqlite.initiatives.name), asc(sqlite.initiatives.id));
    const contacts = yield* db
      .select()
      .from(sqlite.initiativeStakeholders)
      .where(eq(sqlite.initiativeStakeholders.organisationId, organisationId))
      .orderBy(byName(sqlite.initiativeStakeholders.name), asc(sqlite.initiativeStakeholders.id));
    const fleetDtos = fleetReadDtos(
      yield* loadFleetReadsSqlite(db, organisationId, distinctFleets(rows)),
    );
    return joinInitiativeRows(rows, contacts, fleetDtos);
  });
}

/** Every project of the organisation with its lead, decoded from the SQLite schema. */
function loadInitiativeProjectsSqlite(db: SqliteReader, organisationId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select({ project: sqlite.projects, lead: sqlite.users })
      .from(sqlite.projects)
      .innerJoin(
        sqlite.users,
        and(
          eq(sqlite.projects.leadId, sqlite.users.id),
          eq(sqlite.projects.organisationId, sqlite.users.organisationId),
        ),
      )
      .where(eq(sqlite.projects.organisationId, organisationId));
    return yield* Effect.forEach(rows, ({ project, lead }) =>
      Effect.map(decodeSqliteProject(project), (decoded): InitiativeProjectRow => ({
        project: decoded,
        lead,
      })),
    );
  });
}

function initiativeReadsSqlite(db: SqliteTransaction): InitiativeReads {
  return {
    memberInitiativeIds: (organisationId, userId) =>
      db
        .select({ id: sqlite.initiativeMemberships.initiativeId })
        .from(sqlite.initiativeMemberships)
        .where(
          and(
            eq(sqlite.initiativeMemberships.organisationId, organisationId),
            eq(sqlite.initiativeMemberships.userId, userId),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    rows: (organisationId) => loadInitiativeRowsSqlite(db, organisationId),
    projects: (organisationId) => loadInitiativeProjectsSqlite(db, organisationId),
    policy: (member, rows) => sqliteInitiativeAuthorisation(db).load(member, rows),
  };
}

/** Each read runs in one deferred snapshot, so every query sees the same committed state. */
const snapshot = <A, E>(db: SqliteDatabase, work: (tx: SqliteTransaction) => Effect.Effect<A, E>) =>
  sqliteReadSnapshot(db.transaction(work));

export function memberInitiativesSqlite(db: SqliteDatabase, member: Member) {
  return snapshot(db, (tx) => memberInitiativesWith(initiativeReadsSqlite(tx), member));
}

export function listInitiativesSqlite(
  db: SqliteDatabase,
  member: Member,
  query: typeof InitiativeQuery.Type,
) {
  return snapshot(db, (tx) => listInitiativesWith(initiativeReadsSqlite(tx), member, query));
}

export function readInitiativeSqlite(db: SqliteDatabase, member: Member, id: string) {
  return snapshot(db, (tx) =>
    readInitiativeWith(initiativeReadsSqlite(tx), member, id.toLowerCase()),
  );
}

/** The detail read inside a caller's BEGIN IMMEDIATE transaction, which already holds the lock. */
export function readInitiativeInSqlite(tx: SqliteTransaction, member: Member, id: string) {
  return readInitiativeWith(initiativeReadsSqlite(tx), member, id.toLowerCase());
}

export function listInitiativeProjectsSqlite(
  db: SqliteDatabase,
  member: Member,
  id: string,
  query: { scope?: "all" | "direct"; limit?: number; cursor?: string },
) {
  return snapshot(db, (tx) =>
    listInitiativeProjectsWith(initiativeReadsSqlite(tx), member, id, query),
  );
}
