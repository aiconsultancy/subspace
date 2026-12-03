import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { readsSqlite } from "../github-read-settings/sqlite";
import { initiativePlacementsSqlite } from "../initiative-placement/sqlite";
import { initiativeEditsSqlite } from "../initiative-writes/sqlite";
import type { ProvisioningPlacementStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The provisioning placement store inside the caller's BEGIN IMMEDIATE transaction. Each helper
 * runs on `tx` itself, so the initiative, ownership and repository checks see and change the same
 * rows as the rest of the provisioning transaction, and no second transaction opens.
 */
export function provisioningPlacementSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): ProvisioningPlacementStore {
  return {
    placements: (organisationId, selector) =>
      initiativePlacementsSqlite(tx, organisationId, selector),
    initiatives: {
      transaction: (work, organisationId) =>
        work(initiativeEditsSqlite(tx, accessChanged(organisationId))),
    },
    ownership: fleetOwnershipSqlite(tx),
    github: { reads: (work) => work(readsSqlite(tx)) },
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
