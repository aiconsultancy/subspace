import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { lockOrganisation } from "../../organisation-lock";
import { agentCredentials, fleets, organisations, serviceAgents, ships, users } from "../../schema";
import {
  agentEditsPostgres,
  agentReadsPostgres,
  agentScopePostgres,
} from "../agent-catalogue/postgres";
import { recordAuditPostgres } from "../audit/postgres";
import { placeShipPostgres } from "../ship-placement/postgres";
import type { AgentAdministrationEdits, AgentAdministrationStore } from "./contract";

type Db = (typeof Database)["Service"];

/** The PostgreSQL operations of an administrator agent change, on the transaction the caller holds. */
export function agentAdministrationEditsPostgres(tx: Db): AgentAdministrationEdits {
  return {
    ...agentEditsPostgres(tx),
    reads: (organisationId) => agentReadsPostgres(tx, organisationId),
    service: (organisationId, agentId) =>
      tx
        .select({ deactivatedAt: serviceAgents.deactivatedAt })
        .from(serviceAgents)
        .where(
          and(eq(serviceAgents.organisationId, organisationId), eq(serviceAgents.userId, agentId)),
        )
        .pipe(Effect.map(([row]) => row)),
    setServiceDeactivated: (organisationId, agentId, at) =>
      Effect.asVoid(
        tx
          .update(serviceAgents)
          .set({ deactivatedAt: at })
          .where(
            and(
              eq(serviceAgents.organisationId, organisationId),
              eq(serviceAgents.userId, agentId),
            ),
          ),
      ),
    lockOrganisation: (organisationId) => Effect.asVoid(lockOrganisation(tx, organisationId)),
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
    transaction: (work) => db.transaction((tx) => work(agentAdministrationEditsPostgres(tx))),
  };
}
