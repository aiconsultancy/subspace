import { and, asc, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { InitiativeQuery } from "../../initiative-contract";
import { loadInitiativePolicy } from "../../initiative-policy";
import {
  fleets,
  initiativeMemberships,
  initiativeStakeholders,
  initiatives,
  projects,
  users,
} from "../../schema";
import { loadFleetReadsPostgres } from "../fleet-reads/postgres";
import { fleetReadDtos } from "../fleet-reads/reads";
import {
  distinctFleets,
  type InitiativeReads,
  joinInitiativeRows,
  listInitiativeProjectsWith,
  listInitiativesWith,
  memberInitiativesWith,
  readInitiativeWith,
} from "./reads";

type PgReader = Pick<EffectPgDatabase, "select">;

const repeatableRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

/** Every initiative of the organisation with its owner, fleet and contacts, in name order. */
export function loadInitiativeRowsPostgres(db: PgReader, organisationId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select({
        initiative: initiatives,
        ownerName: users.displayName,
        ownerAvailable: users.active,
        fleet: fleets,
      })
      .from(initiatives)
      .innerJoin(
        users,
        and(eq(users.id, initiatives.ownerId), eq(users.organisationId, organisationId)),
      )
      .leftJoin(
        fleets,
        and(eq(fleets.id, initiatives.fleetId), eq(fleets.organisationId, organisationId)),
      )
      .where(eq(initiatives.organisationId, organisationId))
      .orderBy(asc(initiatives.name), asc(initiatives.id));
    const contacts = yield* db
      .select()
      .from(initiativeStakeholders)
      .where(eq(initiativeStakeholders.organisationId, organisationId))
      .orderBy(asc(initiativeStakeholders.name), asc(initiativeStakeholders.id));
    const fleetDtos = fleetReadDtos(
      yield* loadFleetReadsPostgres(db, organisationId, distinctFleets(rows)),
    );
    return joinInitiativeRows(rows, contacts, fleetDtos);
  });
}

function initiativeReadsPostgres(db: EffectPgDatabase): InitiativeReads {
  return {
    memberInitiativeIds: (organisationId, userId) =>
      db
        .select({ id: initiativeMemberships.initiativeId })
        .from(initiativeMemberships)
        .where(
          and(
            eq(initiativeMemberships.organisationId, organisationId),
            eq(initiativeMemberships.userId, userId),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    rows: (organisationId) => loadInitiativeRowsPostgres(db, organisationId),
    projects: (organisationId) =>
      db
        .select({ project: projects, lead: users })
        .from(projects)
        .innerJoin(
          users,
          and(eq(projects.leadId, users.id), eq(projects.organisationId, users.organisationId)),
        )
        .where(eq(projects.organisationId, organisationId)),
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
) {
  return db.transaction(
    (tx) => listInitiativesWith(initiativeReadsPostgres(tx), member, query),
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
