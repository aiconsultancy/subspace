import { restoreLocked } from "./policy";
import {
  initialServiceCredential,
  reissueServiceCredential,
} from "../credential-management/policy";
import { guardedServiceWriteSqlite } from "../service-switch/guard";
import { credentialEditsSqlite } from "../credential-management/sqlite";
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
    restore: (member, payload) =>
      guardedServiceWriteSqlite(activity.db, member.organisationId, (tx, lease) =>
        restoreLocked(
          {
            ...serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member),
            reissue: reissueServiceCredential(tx, lease, member, credentialEditsSqlite),
          },
          member,
          payload,
        ),
      ),
    enrol: (member, work) =>
      guardedServiceWriteSqlite(activity.db, member.organisationId, (tx, lease) =>
        work({
          ...serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member),
          confineAndIssue: initialServiceCredential(
            tx,
            lease,
            member,
            credentialEditsSqlite,
            (transaction, row) =>
              transaction.insert(sqlite.serviceAgents).values({
                organisationId: canonical(row.organisationId),
                userId: canonical(row.userId),
                projectId: canonical(row.projectId),
                assigneeId: canonical(row.assigneeId),
                createdById: canonical(row.createdById),
              }),
          ),
        }),
      ),
    transaction: (member, work) =>
      activity.db.transaction((tx) =>
        work(serviceAgentEditsSqlite(tx, activity.publishAccessChanged, member)),
      ),
  };
}
