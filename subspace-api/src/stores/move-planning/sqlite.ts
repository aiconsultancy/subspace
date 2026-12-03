import { and, asc, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { MoveIssueRow, MovePlanReads, MoveProjectRow } from "./contract";
import { type MoveQuery, planMoveWith } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

// The lookup returns the PostgreSQL row type, so the mapper names only the fields the plan reads.
type IssueRecord = Pick<
  typeof sqlite.issues.$inferSelect,
  | "id"
  | "projectId"
  | "identifier"
  | "version"
  | "type"
  | "stateId"
  | "cycleId"
  | "milestoneId"
  | "estimate"
  | "parentId"
  | "readyForAgents"
  | "archivedAt"
>;

const issueRow = (row: IssueRecord): MoveIssueRow => ({
  id: row.id,
  projectId: row.projectId,
  identifier: row.identifier,
  version: row.version,
  type: row.type,
  stateId: row.stateId,
  cycleId: row.cycleId,
  milestoneId: row.milestoneId,
  estimate: row.estimate,
  parentId: row.parentId,
  readyForAgents: row.readyForAgents,
  archived: row.archivedAt !== null,
});

const projectRow = (row: typeof sqlite.projects.$inferSelect): MoveProjectRow => ({
  id: row.id,
  key: row.key,
  name: row.name,
  version: row.version,
  initiativeId: row.initiativeId,
  archived: row.archivedAt !== null,
  nextIssueNumber: row.nextIssueNumber,
  estimateScale: row.estimateScale,
  requireFrontendDesignApproval: row.requireFrontendDesignApproval,
  requiredHumanApprovalTypes: row.requiredHumanApprovalTypes,
});

/**
 * The move plan's reads inside one SQLite transaction. The caller's transaction supplies the
 * isolation: a deferred read snapshot for a preview, or the BEGIN IMMEDIATE write lock for the
 * write, which already holds every row the plan reads. The reads therefore take no further lock.
 */
export function movePlanningSqlite(tx: SqliteTransaction): MovePlanReads {
  return {
    ...projectAccessSqlite(tx),
    issue: (organisationId, reference) =>
      Effect.map(lookupIssueSqlite(tx, canonical(organisationId), reference), (row) =>
        row ? issueRow(row) : undefined,
      ),
    lockProjects: () => Effect.void,
    project: (organisationId, reference, policy) =>
      Effect.map(lookupProjectSqlite(tx, canonical(organisationId), reference, policy), (found) =>
        found ? projectRow(found.project) : undefined,
      ),
    issues: (organisationId) =>
      tx
        .select()
        .from(sqlite.issues)
        .where(eq(sqlite.issues.organisationId, canonical(organisationId)))
        .orderBy(asc(sqlite.issues.identifier), asc(sqlite.issues.id))
        .pipe(Effect.map((rows) => rows.map(issueRow))),
    states: (organisationId, projectIds) =>
      tx
        .select({
          id: sqlite.states.id,
          projectId: sqlite.states.projectId,
          name: sqlite.states.name,
          type: sqlite.states.type,
        })
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, canonical(organisationId)),
            inArray(sqlite.states.projectId, projectIds.map(canonical)),
          ),
        )
        .orderBy(asc(sqlite.states.position), asc(sqlite.states.id)),
  };
}

/** The plan inside the caller's write transaction, which must have begun with BEGIN IMMEDIATE. */
export function planMoveSqlite(
  tx: SqliteTransaction,
  member: Member,
  reference: string,
  input: MoveQuery,
) {
  return planMoveWith(movePlanningSqlite(tx), member, reference, input, true);
}

/** The preview in a read-only snapshot, which takes no write lock. */
export function previewMoveSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  input: MoveQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => planMoveWith(movePlanningSqlite(tx), member, reference, input, false)),
  );
}
