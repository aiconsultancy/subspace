import { asc, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativeQuery } from "../../initiative-contract";
import { loadFleetReads, sqliteRows } from "../fleet-reads/queries";
import { fleetReadDtos } from "../fleet-reads/reads";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { listProjectRowsSqlite } from "../project-operations/sqlite";
import { type FleetLink, fleetLinks, withFleetLinks } from "../initiative-fleets";
import { initiativeReadQueries } from "./query";
import {
  distinctFleets,
  type InitiativeReads,
  joinInitiativeRows,
  listInitiativeProjectsWith,
  listInitiativesWith,
  memberInitiativesWith,
  readInitiativeWith,
  shellProfileWith,
} from "./reads";

type SqliteReader = Pick<SqliteDatabase, "select" | "all">;
type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// The pinned PostgreSQL image orders these names bytewise. Do not change PostgreSQL's own collation.
const byName = (column: SQLWrapper) => sql`${column} collate binary`;
const reads = initiativeReadQueries(sqlite);

/** Every initiative of the organisation with its owner, fleet and contacts. */
export function loadInitiativeRowsSqlite(db: SqliteReader, organisationId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select(reads.fields)
      .from(sqlite.initiatives)
      .innerJoin(sqlite.users, reads.ownerJoin(organisationId))
      .leftJoin(sqlite.fleets, reads.fleetJoin(organisationId))
      .where(reads.rows(organisationId))
      .orderBy(byName(sqlite.initiatives.name), asc(sqlite.initiatives.id));
    const contacts = yield* db
      .select()
      .from(sqlite.initiativeStakeholders)
      .where(reads.contacts(organisationId))
      .orderBy(byName(sqlite.initiativeStakeholders.name), asc(sqlite.initiativeStakeholders.id));
    const fleetDtos = fleetReadDtos(
      yield* loadFleetReads(sqliteRows(db), organisationId, distinctFleets(rows)),
    );
    const links = yield* sqliteRows(db)<FleetLink>(fleetLinks(organisationId));
    const initiativesWithFleets = withFleetLinks(
      rows.map(({ initiative }) => initiative),
      links,
    );
    return joinInitiativeRows(
      rows.map((row, index) => ({ ...row, initiative: initiativesWithFleets[index]! })),
      contacts,
      fleetDtos,
    );
  });
}

function initiativeReadsSqlite(db: SqliteTransaction): InitiativeReads {
  return {
    memberInitiativeIds: (organisationId, userId) =>
      db
        .select({ id: sqlite.initiativeMemberships.initiativeId })
        .from(sqlite.initiativeMemberships)
        .where(reads.membership(organisationId, userId))
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    rows: (organisationId) => loadInitiativeRowsSqlite(db, organisationId),
    projects: (organisationId) => listProjectRowsSqlite(db, organisationId),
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
  includeMembership = false,
) {
  return snapshot(db, (tx) =>
    listInitiativesWith(initiativeReadsSqlite(tx), member, query, includeMembership),
  );
}

export function shellProfileSqlite(db: SqliteDatabase, member: Member) {
  return snapshot(db, (tx) =>
    shellProfileWith(initiativeReadsSqlite(tx), sqliteInitiativeAuthorisation(tx), member),
  );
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
