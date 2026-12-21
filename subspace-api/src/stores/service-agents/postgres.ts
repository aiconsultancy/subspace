import { and, eq, isNull } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import { projects, serviceAgents, users } from "../../schema";
import { agentAdministrationEditsPostgres } from "../agent-administration/postgres";
import { credentialEditsPostgres } from "../credential-management/postgres";
import type { ServiceAgentEdits, ServiceAgentStore } from "./contract";

export function serviceAgentEditsPostgres(tx: EffectPgDatabase): ServiceAgentEdits {
  return {
    agents: agentAdministrationEditsPostgres(tx),
    credentials: credentialEditsPostgres(tx),
    project: (organisationId, projectId) =>
      Effect.map(
        tx
          .select({ id: projects.id, archivedAt: projects.archivedAt })
          .from(projects)
          .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
          .for("share"),
        ([row]) => row && { id: row.id, archived: row.archivedAt !== null },
      ),
    activePerson: (organisationId, userId) =>
      Effect.map(
        tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              eq(users.id, userId),
              eq(users.active, true),
              isNull(users.agentRank),
            ),
          ),
        (rows) => rows.length > 0,
      ),
    confine: (row) => Effect.asVoid(tx.insert(serviceAgents).values(row)),
  };
}

export function serviceAgentStorePostgres(db: EffectPgDatabase): ServiceAgentStore {
  return {
    transaction: (organisationId, work) =>
      db.transaction((tx) =>
        Effect.andThen(lockOrganisation(tx, organisationId), work(serviceAgentEditsPostgres(tx))),
      ),
  };
}
