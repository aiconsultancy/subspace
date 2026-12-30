import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { agentEditsSqlite } from "../agent-catalogue/sqlite";
import { insertEnrolmentTokenSqlite } from "../enrolment-tokens/sqlite";
import { readFleetShips, sqliteRows } from "../fleet-reads/queries";
import { provisionFleetAccessSqlite } from "../fleet-access";
import { fleetWritesSqlite } from "../fleet-writes/sqlite";
import { type SqliteIssueActivity } from "../issue-activity/sqlite";
import { ensureOrganisationSqlite, ensureOwnerSqlite } from "../owner-bootstrap/sqlite";
import { checkProjectsWith, reconcileInitiativeWith } from "../provisioning-placement/policy";
import { provisioningPlacementSqlite } from "../provisioning-placement/sqlite";
import type { FleetProvisionInput, FleetProvisioningEdits } from "./contract";
import { provisionFleetWith, validateRoster } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The fleet provisioning operations inside the caller's BEGIN IMMEDIATE transaction. Every write
 * runs on `tx` itself, so the organisation, owner, fleet, roster, initiative, repository and grant
 * rows commit or roll back together, and no nested transaction opens.
 */
export function fleetProvisioningEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): FleetProvisioningEdits {
  const fleets = fleetWritesSqlite(tx, accessChanged);
  const placement = provisioningPlacementSqlite(tx, accessChanged);
  return {
    organisation: (externalId) => ensureOrganisationSqlite(tx, externalId),
    owner: (organisationId, request) => ensureOwnerSqlite(tx, organisationId, request),
    findFleet: (organisationId, slug) => fleets.findFleet(organisationId, slug, true),
    fleetWrites: (work) => work(fleets),
    access: (owner, fleetId, created, spec, stargateOrigin) =>
      provisionFleetAccessSqlite(tx, accessChanged, owner, fleetId, created, spec, stargateOrigin),
    ships: (organisationId, fleetId) =>
      readFleetShips(sqliteRows(tx), canonical(organisationId), fleetId),
    agents: agentEditsSqlite(tx),
    fleetOfficers: (organisationId, fleetId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.agentFleetId, canonical(fleetId)),
            inArray(sqlite.users.agentRank, ["rearAdmiral", "captain"]),
            eq(sqlite.users.active, true),
          ),
        ),
    initiative: (owner, fleet, spec) => reconcileInitiativeWith(placement, owner, fleet, spec),
    projects: (organisationId, repositories) =>
      checkProjectsWith(placement, organisationId, repositories),
    grant: (input) => insertEnrolmentTokenSqlite(tx, input),
    audit: placement.audit,
  };
}

/** Provisions a fleet on a migrated SQLite database, in one BEGIN IMMEDIATE transaction. */
export function provisionFleetSqlite(
  activity: SqliteIssueActivity,
  spec: FleetProvisionInput,
  reserved: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    yield* validateRoster(spec);
    return yield* activity.db.transaction((tx) =>
      provisionFleetWith(
        fleetProvisioningEditsSqlite(tx, (org) => activity.publishAccessChanged(org)),
        spec,
        reserved,
      ),
    );
  });
}
