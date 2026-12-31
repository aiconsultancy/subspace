import { asc } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { InitiativeQuery } from "../../initiative-contract";
import { loadInitiativePolicy } from "../../initiative-policy";
import * as schema from "../../schema";
import {
  fleets,
  initiativeMemberships,
  initiativeStakeholders,
  initiatives,
  users,
} from "../../schema";
import { loadFleetReads, postgresRows } from "../fleet-reads/queries";
import { fleetReadDtos } from "../fleet-reads/reads";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { listProjectRowsPostgres } from "../project-operations/postgres";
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

type PgReader = Pick<EffectPgDatabase, "select" | "execute">;

const repeatableRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const reads = initiativeReadQueries(schema);

/** Every initiative of the organisation with its owner, fleet and contacts, in name order. */
export function loadInitiativeRowsPostgres(db: PgReader, organisationId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select(reads.fields)
      .from(initiatives)
      .innerJoin(users, reads.ownerJoin(organisationId))
      .leftJoin(fleets, reads.fleetJoin(organisationId))
      .where(reads.rows(organisationId))
      .orderBy(asc(initiatives.name), asc(initiatives.id));
    const contacts = yield* db
      .select()
      .from(initiativeStakeholders)
      .where(reads.contacts(organisationId))
      .orderBy(asc(initiativeStakeholders.name), asc(initiativeStakeholders.id));
    const fleetDtos = fleetReadDtos(
      yield* loadFleetReads(postgresRows(db), organisationId, distinctFleets(rows)),
    );
    const links = yield* postgresRows(db)<FleetLink>(fleetLinks(organisationId));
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

function initiativeReadsPostgres(db: EffectPgDatabase): InitiativeReads {
  return {
    memberInitiativeIds: (organisationId, userId) =>
      db
        .select({ id: initiativeMemberships.initiativeId })
        .from(initiativeMemberships)
        .where(reads.membership(organisationId, userId))
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    rows: (organisationId) => loadInitiativeRowsPostgres(db, organisationId),
    projects: (organisationId) => listProjectRowsPostgres(db, organisationId),
    policy: (member, rows) => loadInitiativePolicy(db, member, rows),
  };
}

export function memberInitiativesPostgres(db: EffectPgDatabase, member: Member) {
  return db.transaction(
    (tx) => memberInitiativesWith(initiativeReadsPostgres(tx), member),
    repeatableRead,
  );
}

export function listInitiativesPostgres(
  db: EffectPgDatabase,
  member: Member,
  query: typeof InitiativeQuery.Type,
  includeMembership = false,
) {
  return db.transaction(
    (tx) => listInitiativesWith(initiativeReadsPostgres(tx), member, query, includeMembership),
    repeatableRead,
  );
}

export function shellProfilePostgres(db: EffectPgDatabase, member: Member) {
  return db.transaction(
    (tx) =>
      shellProfileWith(initiativeReadsPostgres(tx), postgresInitiativeAuthorisation(tx), member),
    repeatableRead,
  );
}

export function readInitiativePostgres(db: EffectPgDatabase, member: Member, id: string) {
  return db.transaction(
    (tx) => readInitiativeWith(initiativeReadsPostgres(tx), member, id.toLowerCase()),
    repeatableRead,
  );
}

/** The detail read inside a caller's transaction, which already holds its snapshot or lock. */
export function readInitiativeInPostgres(tx: EffectPgDatabase, member: Member, id: string) {
  return readInitiativeWith(initiativeReadsPostgres(tx), member, id.toLowerCase());
}

export function listInitiativeProjectsPostgres(
  db: EffectPgDatabase,
  member: Member,
  id: string,
  query: { scope?: "all" | "direct"; limit?: number; cursor?: string },
) {
  return db.transaction(
    (tx) => listInitiativeProjectsWith(initiativeReadsPostgres(tx), member, id, query),
    repeatableRead,
  );
}
