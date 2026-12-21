import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import { agentAdministrationEditsSqlite } from "../agent-administration/sqlite";
import { credentialEditsSqlite } from "../credential-management/sqlite";
import type { SqliteIssueActivity } from "../issue-activity/sqlite";
import type { ServiceAgentEdits, ServiceAgentStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteIssueActivity["db"]["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** The SQLite operations of an enrolment, in the caller's `BEGIN IMMEDIATE` transaction. */
function serviceAgentEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: SqliteIssueActivity["publishAccessChanged"],
): ServiceAgentEdits {
  return {
    agents: agentAdministrationEditsSqlite(tx, accessChanged),
    credentials: credentialEditsSqlite(tx),
    project: (organisationId, projectId) =>
      tx
        .select({ id: sqlite.projects.id, archivedAt: sqlite.projects.archivedAt })
        .from(sqlite.projects)
        .where(
          and(
            eq(sqlite.projects.organisationId, canonical(organisationId)),
            eq(sqlite.projects.id, canonical(projectId)),
          ),
        )
        .pipe(Effect.map(([row]) => row && { id: row.id, archived: row.archivedAt !== null })),
    activePerson: (organisationId, userId) =>
      tx
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.id, canonical(userId)),
            eq(sqlite.users.active, true),
            isNull(sqlite.users.agentRank),
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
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
    transaction: (_organisationId, work) =>
      activity.db.transaction((tx) =>
        work(serviceAgentEditsSqlite(tx, activity.publishAccessChanged)),
      ),
  };
}
