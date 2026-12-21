import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import { agentAdministrationEditsSqlite } from "../agent-administration/sqlite";
import type { Member } from "../../identity";
import { credentialEditsSqlite } from "../credential-management/sqlite";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { serviceGuardedTransactionSqlite } from "../service-switch/guard";
import { callerRecheckSqlite } from "../people/sqlite";
import type { SqliteIssueActivity } from "../issue-activity/sqlite";
import type { ServiceAgentEdits, ServiceAgentStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteIssueActivity["db"]["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** The SQLite operations of an enrolment, in the caller's `BEGIN IMMEDIATE` transaction. */
function serviceAgentEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: SqliteIssueActivity["publishAccessChanged"],
  member: Member,
): ServiceAgentEdits {
  return {
    agents: agentAdministrationEditsSqlite(tx, accessChanged),
    credentials: credentialEditsSqlite(tx),
    recheck: callerRecheckSqlite(tx),
    assignees: {
      approvals: decisionApprovalReadsSqlite(tx, member),
      authorisation: sqliteInitiativeAuthorisation(tx),
    },
    project: (organisationId, projectId) =>
      tx
        .select({
          id: sqlite.projects.id,
          initiativeId: sqlite.projects.initiativeId,
          archivedAt: sqlite.projects.archivedAt,
        })
        .from(sqlite.projects)
        .where(
          and(
            eq(sqlite.projects.organisationId, canonical(organisationId)),
            eq(sqlite.projects.id, canonical(projectId)),
          ),
        )
        .pipe(
          Effect.map(
            ([row]) =>
              row && {
                id: row.id,
                initiativeId: row.initiativeId,
                archived: row.archivedAt !== null,
              },
          ),
        ),
    confine: (row) =>
      Effect.asVoid(
        tx.insert(sqlite.serviceAgents).values({
          organisationId: canonical(row.organisationId),
          userId: canonical(row.userId),
          projectId: canonical(row.projectId),
          assigneeId: canonical(row.assigneeId),
          createdById: canonical(row.createdById),
        }),
      ),
  };
}

export function serviceAgentStoreSqlite(activity: SqliteIssueActivity): ServiceAgentStore {
  return {
    transaction: (member, work) =>
      serviceGuardedTransactionSqlite(activity.db, (serviceSwitch, tx) =>
        work(serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member), serviceSwitch),
      ),
  };
}
