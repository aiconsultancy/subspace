import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import type { Member } from "../../identity";
import { projects, serviceAgents } from "../../schema";
import { agentAdministrationEditsPostgres } from "../agent-administration/postgres";
import { credentialEditsPostgres } from "../credential-management/postgres";
import { decisionApprovalReadsPostgres } from "../decision-access/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { serviceSwitchOnPostgres } from "../service-switch/postgres";
import { callerRecheckPostgres } from "../people/postgres";
import type { ServiceAgentEdits, ServiceAgentStore } from "./contract";

export function serviceAgentEditsPostgres(tx: EffectPgDatabase, member: Member): ServiceAgentEdits {
  return {
    agents: agentAdministrationEditsPostgres(tx),
    credentials: credentialEditsPostgres(tx),
    recheck: callerRecheckPostgres(tx),
    serviceSwitchOn: () => serviceSwitchOnPostgres(tx),
    assignees: {
      approvals: decisionApprovalReadsPostgres(tx, member),
      authorisation: postgresInitiativeAuthorisation(tx),
    },
    project: (organisationId, projectId) =>
      Effect.map(
        tx
          .select({
            id: projects.id,
            initiativeId: projects.initiativeId,
            archivedAt: projects.archivedAt,
          })
          .from(projects)
          .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
          .for("share"),
        ([row]) =>
          row && { id: row.id, initiativeId: row.initiativeId, archived: row.archivedAt !== null },
      ),
    confine: (row) => Effect.asVoid(tx.insert(serviceAgents).values(row)),
  };
}

export function serviceAgentStorePostgres(db: EffectPgDatabase): ServiceAgentStore {
  return {
    transaction: (member, work) =>
      // The switch before the organisation, the order `disable` takes them (service-switch/policy.ts).
      db.transaction((tx) =>
        serviceSwitchOnPostgres(tx).pipe(
          Effect.andThen(lockOrganisation(tx, member.organisationId)),
          Effect.andThen(work(serviceAgentEditsPostgres(tx, member))),
        ),
      ),
  };
}
