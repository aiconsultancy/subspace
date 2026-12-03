import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { shipNameValues } from "../../db/sqlite-ship-name";
import { agentReadsSqlite, publishingAgentEditsSqlite } from "../agent-catalogue/sqlite";
import { recordAuditSqlite } from "../audit/sqlite";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import type { AgentAdministrationEdits, AgentAdministrationStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUIDs; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite administrator agent change, inside the caller's BEGIN IMMEDIATE transaction. That lock
 * is held for the whole change, so PostgreSQL's organisation row lock is not taken here.
 */
export function agentAdministrationEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): AgentAdministrationEdits {
  return {
    ...publishingAgentEditsSqlite(tx, accessChanged),
    reads: (organisationId) => agentReadsSqlite(tx, canonical(organisationId)),
    lockOrganisation: () => Effect.void,
    signupProvider: (organisationId) =>
      tx
        .select({ provider: sqlite.organisations.provider })
        .from(sqlite.organisations)
        .where(eq(sqlite.organisations.id, canonical(organisationId)))
        .pipe(Effect.map(([row]) => row?.provider)),
    lockFleet: (organisationId, reference) =>
      tx
        .select()
        .from(sqlite.fleets)
        .where(
          and(
            eq(sqlite.fleets.organisationId, canonical(organisationId)),
            "id" in reference
              ? eq(sqlite.fleets.id, canonical(reference.id))
              : eq(sqlite.fleets.slug, reference.slug),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    lockShip: (fleetId, shipId) =>
      tx
        .select()
        .from(sqlite.ships)
        .where(
          and(eq(sqlite.ships.fleetId, canonical(fleetId)), eq(sqlite.ships.id, canonical(shipId))),
        )
        .pipe(Effect.map(([row]) => row)),
    lockShipNamed: (fleetId, name) =>
      tx
        .select()
        .from(sqlite.ships)
        .where(
          and(
            eq(sqlite.ships.fleetId, canonical(fleetId)),
            eq(sqlite.ships.nameKey, shipNameValues({ name }).nameKey),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    insertShip: (organisationId, fleetId, name) =>
      Effect.asVoid(
        tx
          .insert(sqlite.ships)
          .values({
            ...shipNameValues({ name }),
            organisationId: canonical(organisationId),
            fleetId: canonical(fleetId),
          })
          .onConflictDoNothing({ target: [sqlite.ships.fleetId, sqlite.ships.nameKey] }),
      ),
    agentById: (organisationId, id) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            isNotNull(sqlite.users.agentRank),
            eq(sqlite.users.id, canonical(id)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    revokeCredentials: (organisationId, agentId, revokedById) =>
      tx
        .update(sqlite.agentCredentials)
        .set({ revokedAt: new Date(), revokedById: canonical(revokedById) })
        .where(
          and(
            eq(sqlite.agentCredentials.organisationId, canonical(organisationId)),
            eq(sqlite.agentCredentials.userId, canonical(agentId)),
            isNull(sqlite.agentCredentials.revokedAt),
          ),
        )
        .returning({
          id: sqlite.agentCredentials.id,
          fingerprint: sqlite.agentCredentials.fingerprint,
        }),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
  };
}

export function agentAdministrationSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
): AgentAdministrationStore {
  const accessChanged = (organisationId: string) =>
    publishAccessChangedSqlite(db, publish, organisationId);
  return {
    transaction: (work) =>
      db.transaction((tx) => work(agentAdministrationEditsSqlite(tx, accessChanged))),
  };
}
