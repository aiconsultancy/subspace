import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { agentReadsSqlite, publishingAgentEditsSqlite } from "../agent-catalogue/sqlite";
import { recordAuditSqlite } from "../audit/sqlite";
import { type SqliteIssueActivity } from "../issue-activity/sqlite";
import { placeShipSqlite } from "../ship-placement/sqlite";
import { credentialReadsSqlite } from "../credential-management/sqlite";
import {
  type ServiceSwitch,
  serviceGuardedTransactionSqlite,
  serviceIdentitiesDisabled,
} from "../service-switch/guard";
import { markServiceReactivationSqlite } from "../service-switch/sqlite";
import type { AgentAdministrationEdits, AgentAdministrationStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/**
 * The SQLite administrator agent change, inside the caller's BEGIN IMMEDIATE transaction. That lock
 * is held for the whole change, so PostgreSQL's organisation row lock is not taken here.
 */
export function agentAdministrationEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
  serviceSwitch?: ServiceSwitch,
): AgentAdministrationEdits {
  return {
    ...publishingAgentEditsSqlite(tx, accessChanged),
    reads: (organisationId) => agentReadsSqlite(tx, organisationId),
    isServiceAgent: credentialReadsSqlite(tx).isServiceAgent,
    markServiceReactivation: (agentId) =>
      Effect.andThen(
        serviceSwitch?.require() ?? Effect.fail(serviceIdentitiesDisabled()),
        markServiceReactivationSqlite(tx, agentId),
      ),
    signupProvider: (organisationId) =>
      tx
        .select({ provider: sqlite.organisations.provider })
        .from(sqlite.organisations)
        .where(eq(sqlite.organisations.id, organisationId))
        .pipe(Effect.map(([row]) => row?.provider)),
    lockFleet: (organisationId, reference) =>
      tx
        .select()
        .from(sqlite.fleets)
        .where(
          and(
            eq(sqlite.fleets.organisationId, organisationId),
            "id" in reference
              ? eq(sqlite.fleets.id, reference.id)
              : eq(sqlite.fleets.slug, reference.slug),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    lockShip: (fleetId, shipId) =>
      tx
        .select()
        .from(sqlite.ships)
        .where(and(eq(sqlite.ships.fleetId, fleetId), eq(sqlite.ships.id, shipId)))
        .pipe(Effect.map(([row]) => row)),
    placeShip: placeShipSqlite(tx),
    agentById: (organisationId, id) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            isNotNull(sqlite.users.agentRank),
            eq(sqlite.users.id, id),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    revokeCredentials: (organisationId, agentId, revokedById) =>
      tx
        .update(sqlite.agentCredentials)
        .set({ revokedAt: new Date(), revokedById })
        .where(
          and(
            eq(sqlite.agentCredentials.organisationId, organisationId),
            eq(sqlite.agentCredentials.userId, agentId),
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

export function agentAdministrationSqlite(activity: SqliteIssueActivity): AgentAdministrationStore {
  const accessChanged = activity.publishAccessChanged;
  return {
    isServiceAgent: credentialReadsSqlite(activity.db).isServiceAgent,
    transaction: (_organisationId, work) =>
      activity.db.transaction((tx) => work(agentAdministrationEditsSqlite(tx, accessChanged))),
    reactivation: (_organisationId, work) =>
      serviceGuardedTransactionSqlite(activity.db, (serviceSwitch, tx) =>
        work(agentAdministrationEditsSqlite(tx, accessChanged, serviceSwitch)),
      ),
  };
}
