import { restoreLocked } from "./policy";
import {
  initialServiceCredential,
  reissueServiceCredential,
} from "../credential-management/policy";
import { guardedServiceWrite } from "../service-switch/guard";
import { credentialEditsPostgres } from "../credential-management/postgres";
import { and, eq } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { organisationTransaction } from "../../organisation-lock";
import { projects, serviceAgents } from "../../schema";
import { agentAdministrationEditsPostgres } from "../agent-administration/postgres";
import { decisionApprovalReadsPostgres } from "../decision-access/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { callerRecheckPostgres } from "../people/postgres";
import type { ServiceAgentEdits, ServiceAgentStore } from "./contract";

export function serviceAgentEditsPostgres(tx: EffectPgDatabase, member: Member): ServiceAgentEdits {
  return {
    agents: agentAdministrationEditsPostgres(tx),
    recheck: callerRecheckPostgres(tx),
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
    setAssignee: (organisationId, userId, assigneeId) =>
      Effect.asVoid(
        tx
          .update(serviceAgents)
          .set({ assigneeId })
          .where(
            and(eq(serviceAgents.organisationId, organisationId), eq(serviceAgents.userId, userId)),
          ),
      ),
  };
}

export function serviceAgentStorePostgres(db: EffectPgDatabase): ServiceAgentStore {
  return {
    restore: (member, payload) =>
      guardedServiceWrite(db, member.organisationId, (tx, lease) =>
        restoreLocked(
          {
            ...serviceAgentEditsPostgres(tx, member),
            reissue: reissueServiceCredential(tx, lease, member, credentialEditsPostgres),
          },
          member,
          payload,
        ),
      ),
    enrol: (member, work) =>
      guardedServiceWrite(db, member.organisationId, (tx, lease) =>
        work({
          ...serviceAgentEditsPostgres(tx, member),
          confineAndIssue: initialServiceCredential(
            tx,
            lease,
            member,
            credentialEditsPostgres,
            (transaction, row) => transaction.insert(serviceAgents).values(row),
          ),
        }),
      ),
    transaction: (member, work) =>
      organisationTransaction(db, member.organisationId, (tx) =>
        work(serviceAgentEditsPostgres(tx, member)),
      ),
  };
}
