import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { agentEditsSqlite } from "../agent-catalogue/sqlite";
import { insertEnrolmentTokenSqlite } from "../enrolment-tokens/sqlite";
import { readFleetShipsSqlite } from "../fleet-reads/sqlite";
import { fleetWritesSqlite } from "../fleet-writes/sqlite";
import { publishAccessChangedSqlite, type IssueActivityPublisher } from "../issue-activity/sqlite";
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
  const fleets = fleetWritesSqlite(tx);
  const placement = provisioningPlacementSqlite(tx, accessChanged);
  return {
    organisation: (externalId) => ensureOrganisationSqlite(tx, externalId),
    owner: (organisationId, request) => ensureOwnerSqlite(tx, organisationId, request),
    findFleet: (organisationId, slug) => fleets.findFleet(organisationId, slug, true),
    fleetWrites: (work) => work(fleets),
    ships: (organisationId, fleetId) =>
      readFleetShipsSqlite(tx, canonical(organisationId), fleetId),
    agents: agentEditsSqlite(tx),
    initiative: (owner, fleet, spec) => reconcileInitiativeWith(placement, owner, fleet, spec),
    projects: (organisationId, repositories) =>
      checkProjectsWith(placement, organisationId, repositories),
    grant: (input) => insertEnrolmentTokenSqlite(tx, input),
    audit: (organisationId, fields) =>
      tx
        .insert(sqlite.auditLogs)
        .values({
          ...fields,
          organisationId: canonical(organisationId),
          actorType: "integration",
          actorId: null,
          actorDisplayName: "Fleet provisioning",
          source: "cli",
        })
        .pipe(Effect.asVoid),
  };
}

/** Provisions a fleet on a migrated SQLite database, in one BEGIN IMMEDIATE transaction. */
export function provisionFleetSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  spec: FleetProvisionInput,
  reserved: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    yield* validateRoster(spec);
    return yield* db.transaction((tx) =>
      provisionFleetWith(
        fleetProvisioningEditsSqlite(tx, (org) => publishAccessChangedSqlite(db, publish, org)),
        spec,
        reserved,
      ),
    );
  });
}
