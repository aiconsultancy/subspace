import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { lockOrganisation } from "../../organisation-lock";
import { agentCredentials, fleets, organisations, ships, users } from "../../schema";
import {
  agentEditsPostgres,
  agentReadsPostgres,
  agentScopePostgres,
} from "../agent-catalogue/postgres";
import { recordAuditPostgres } from "../audit/postgres";
import { placeShipPostgres } from "../ship-placement/postgres";
import { credentialReadsPostgres } from "../credential-management/postgres";
import {
  type ServiceSwitch,
  serviceGuardedTransaction,
  serviceIdentitiesDisabled,
} from "../service-switch/guard";
import { markServiceReactivationPostgres } from "../service-switch/postgres";
import type { AgentAdministrationEdits, AgentAdministrationStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL operations of an administrator agent change, on the transaction the caller holds.
 * A service identity's reactivation is marked only with the switch a guarded transaction read on.
 */
export function agentAdministrationEditsPostgres(
  tx: Db,
  serviceSwitch?: ServiceSwitch,
): AgentAdministrationEdits {
  return {
    ...agentEditsPostgres(tx),
    reads: (organisationId) => agentReadsPostgres(tx, organisationId),
    isServiceAgent: credentialReadsPostgres(tx).isServiceAgent,
    markServiceReactivation: (agentId) =>
      Effect.andThen(
        serviceSwitch?.require() ?? Effect.fail(serviceIdentitiesDisabled()),
        markServiceReactivationPostgres(tx, agentId),
      ),
    signupProvider: (organisationId) =>
      tx
        .select({ provider: organisations.provider })
        .from(organisations)
        .where(eq(organisations.id, organisationId))
        .pipe(Effect.map(([row]) => row?.provider)),
    lockFleet: (organisationId, reference) =>
      tx
        .select()
        .from(fleets)
        .where(
          and(
            eq(fleets.organisationId, organisationId),
            "id" in reference ? eq(fleets.id, reference.id) : eq(fleets.slug, reference.slug),
          ),
        )
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    lockShip: (fleetId, shipId) =>
      tx
        .select()
        .from(ships)
        .where(and(eq(ships.fleetId, fleetId), eq(ships.id, shipId)))
        .for("share")
        .pipe(Effect.map(([row]) => row)),
    placeShip: placeShipPostgres(tx),
    agentById: (organisationId, id) =>
      tx
        .select()
        .from(users)
        .where(agentScopePostgres(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    revokeCredentials: (organisationId, agentId, revokedById) =>
      tx
        .update(agentCredentials)
        .set({ revokedAt: new Date(), revokedById })
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.userId, agentId),
            isNull(agentCredentials.revokedAt),
          ),
        )
        .returning({ id: agentCredentials.id, fingerprint: agentCredentials.fingerprint }),
    audit: (actor, fields) => Effect.asVoid(recordAuditPostgres(tx, actor, fields)),
  };
}

export function agentAdministrationPostgres(db: Db): AgentAdministrationStore {
  return {
    isServiceAgent: credentialReadsPostgres(db).isServiceAgent,
    transaction: (organisationId, work) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockOrganisation(tx, organisationId),
          work(agentAdministrationEditsPostgres(tx)),
        ),
      ),
    reactivation: (organisationId, work) =>
      serviceGuardedTransaction(db, organisationId, (serviceSwitch, tx) =>
        work(agentAdministrationEditsPostgres(tx, serviceSwitch)),
      ),
  };
}
