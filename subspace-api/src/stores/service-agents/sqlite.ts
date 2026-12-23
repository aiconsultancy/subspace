import { enrolLocked, prepareEnrolment, restoreLocked } from "./policy";
import { initialServiceCredential } from "../credential-management/policy";
import { requireServiceWrite, guardedServiceWriteSqlite } from "../service-switch/guard";
import { credentialEditsSqlite, serviceReissueSqlite } from "../credential-management/sqlite";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import { agentAdministrationEditsSqlite } from "../agent-administration/sqlite";
import type { Member } from "../../identity";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { callerRecheckSqlite } from "../people/sqlite";
import type { SqliteIssueActivity } from "../issue-activity/sqlite";
import type { ServiceAgentEdits, ServiceAgentStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteIssueActivity["db"]["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** The SQLite assignee operations, in the caller's `BEGIN IMMEDIATE` transaction. */
function serviceAgentEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: SqliteIssueActivity["publishAccessChanged"],
  member: Member,
): ServiceAgentEdits {
  return {
    agents: agentAdministrationEditsSqlite(tx, accessChanged),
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
    setAssignee: (organisationId, userId, assigneeId) =>
      Effect.asVoid(
        tx
          .update(sqlite.serviceAgents)
          .set({ assigneeId: canonical(assigneeId) })
          .where(
            and(
              eq(sqlite.serviceAgents.organisationId, canonical(organisationId)),
              eq(sqlite.serviceAgents.userId, canonical(userId)),
            ),
          ),
      ),
  };
}

export function serviceAgentStoreSqlite(activity: SqliteIssueActivity): ServiceAgentStore {
  return {
    restoreServiceAgent: (member, payload) =>
      guardedServiceWriteSqlite(activity.db, member.organisationId, (tx, lease) =>
        restoreLocked(
          {
            ...serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member),
            reissue: serviceReissueSqlite(tx, lease),
          },
          member,
          payload,
        ),
      ),
    enrolServiceAgent: (member, input) =>
      Effect.flatMap(prepareEnrolment(member, input), (payload) =>
        guardedServiceWriteSqlite(activity.db, member.organisationId, (tx, lease) =>
          enrolLocked(
            {
              ...serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member),
              confineAndIssue: (row, certificate, label, actor) =>
                Effect.gen(function* () {
                  yield* requireServiceWrite(tx, row.organisationId, lease);
                  yield* tx.insert(sqlite.serviceAgents).values({
                    organisationId: canonical(row.organisationId),
                    userId: canonical(row.userId),
                    projectId: canonical(row.projectId),
                    assigneeId: canonical(row.assigneeId),
                    createdById: canonical(row.createdById),
                  });
                  return yield* initialServiceCredential(tx, lease, credentialEditsSqlite)(
                    row.userId,
                    certificate,
                    label,
                    actor,
                  );
                }),
            },
            member,
            payload,
          ),
        ),
      ),
    transaction: (member, work) =>
      activity.db.transaction((tx) =>
        work(serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member)),
      ),
  };
}
