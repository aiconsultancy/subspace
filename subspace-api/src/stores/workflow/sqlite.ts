import { and, eq, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import { workflowStateNameChanges, workflowStateNameValues } from "../../db/sqlite-issue-text";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordAuditSqlite } from "../audit/sqlite";
import { requireHumanApprovalsWith } from "../human-approvals/policy";
import { humanApprovalStoreSqlite } from "../human-approvals/sqlite";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { decodeSqliteProject, lookupProjectSqlite } from "../project-lookup/sqlite";
import { refreshTrackerStates } from "../tracker-refresh/policy";
import { sqliteTrackerRefreshStore } from "../tracker-refresh/sqlite";
import type { EstimateScale, WorkflowReads, WorkflowStore } from "./contract";
import {
  changeEstimateScaleWith,
  type DeleteStateInput,
  deleteStateWith,
  type EstimateScaleInput,
  previewEstimatesWith,
  type ReplaceWorkflowInput,
  replaceWorkflowWith,
} from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const stateScope = (organisationId: string, projectId: string) =>
  and(
    eq(sqlite.states.organisationId, canonical(organisationId)),
    eq(sqlite.states.projectId, canonical(projectId)),
  );

const stateRow = (organisationId: string, projectId: string, id: string) =>
  and(stateScope(organisationId, projectId), eq(sqlite.states.id, canonical(id)));

const projectRow = (organisationId: string, projectId: string) =>
  and(
    eq(sqlite.projects.organisationId, canonical(organisationId)),
    eq(sqlite.projects.id, canonical(projectId)),
  );

const issueScope = (organisationId: string, projectId: string) =>
  and(
    eq(sqlite.issues.organisationId, canonical(organisationId)),
    eq(sqlite.issues.projectId, canonical(projectId)),
  );

const issueRow = (organisationId: string, projectId: string, issueId: string) =>
  and(issueScope(organisationId, projectId), eq(sqlite.issues.id, canonical(issueId)));

/** The written project, with its cycle settings decoded as the PostgreSQL row carries them. */
function firstProject(rows: readonly (typeof sqlite.projects.$inferSelect)[]) {
  const [row] = rows;
  return row ? decodeSqliteProject(row) : Effect.succeed(undefined);
}

/** The workflow reads, inside the caller's transaction or read snapshot. */
export function workflowReadsSqlite(tx: SqliteIssueTransaction): WorkflowReads {
  return {
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference, policy),
    stateRows: (organisationId, projectId, order) => {
      const rows = tx.select().from(sqlite.states).where(stateScope(organisationId, projectId));
      return order === "position" ? rows.orderBy(sqlite.states.position) : rows;
    },
    issuesInState: (organisationId, projectId, stateId) =>
      tx
        .select()
        .from(sqlite.issues)
        .where(
          and(issueScope(organisationId, projectId), eq(sqlite.issues.stateId, canonical(stateId))),
        ),
    trackerIds: (organisationId, projectId) =>
      tx
        .select({ id: sqlite.issues.id })
        .from(sqlite.issues)
        .where(and(issueScope(organisationId, projectId), eq(sqlite.issues.type, "tracker")))
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    estimatedIssues: (organisationId, projectId) =>
      tx
        .select({ id: sqlite.issues.id, estimate: sqlite.issues.estimate })
        .from(sqlite.issues)
        .where(and(issueScope(organisationId, projectId), isNotNull(sqlite.issues.estimate))),
  };
}

/**
 * The workflow writes and their activity, inside one SQLite write transaction. SQLite's BEGIN
 * IMMEDIATE already holds the organisation's write lock, so `lockIssues` takes nothing further.
 * Activity goes through `append`, which records the audit, inbox and live rows in that transaction
 * and publishes after it commits.
 */
export function workflowSqlite(tx: SqliteIssueTransaction, append: AppendActivity): WorkflowStore {
  return {
    ...workflowReadsSqlite(tx),
    lockIssues: () => Effect.void,
    insertState: (organisationId, projectId, row) =>
      tx
        .insert(sqlite.states)
        .values({
          ...row,
          ...workflowStateNameValues(row),
          id: canonical(row.id),
          organisationId: canonical(organisationId),
          projectId: canonical(projectId),
        })
        .pipe(Effect.asVoid),
    updateState: (organisationId, projectId, id, change) =>
      tx
        .update(sqlite.states)
        .set({ ...change, ...workflowStateNameChanges(change) })
        .where(stateRow(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    vacateStatePositions: (organisationId, projectId) =>
      tx
        .update(sqlite.states)
        .set({ position: sql`-${sqlite.states.position} - 1` })
        .where(stateScope(organisationId, projectId))
        .pipe(Effect.asVoid),
    removeState: (organisationId, projectId, id) =>
      tx
        .delete(sqlite.states)
        .where(stateRow(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    updateProject: (organisationId, projectId, change) =>
      tx
        .update(sqlite.projects)
        .set({
          ...change,
          defaultStateId:
            change.defaultStateId === undefined ? undefined : canonical(change.defaultStateId),
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(projectRow(organisationId, projectId))
        .returning()
        .pipe(Effect.flatMap(firstProject)),
    changeIssueState: (organisationId, projectId, issueId, change) =>
      tx
        .update(sqlite.issues)
        .set({
          ...change,
          stateId: canonical(change.stateId),
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(issueRow(organisationId, projectId, issueId))
        .pipe(Effect.asVoid),
    setIssueEstimate: (organisationId, projectId, issueId, estimate) =>
      tx
        .update(sqlite.issues)
        .set({
          estimate,
          version: sql`${sqlite.issues.version} + 1`,
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(issueRow(organisationId, projectId, issueId))
        .pipe(Effect.asVoid),
    refreshTrackers: (member, ids) =>
      refreshTrackerStates(sqliteTrackerRefreshStore(tx, member, append), ids),
    requireApprovals: (member, issue, project) =>
      requireHumanApprovalsWith(humanApprovalStoreSqlite(tx, member, append), issue, project),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditSqlite(tx, member, fields),
  };
}

export function previewEstimatesSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  scale: EstimateScale,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => previewEstimatesWith(workflowReadsSqlite(tx), member, reference, scale)),
  );
}

export function replaceWorkflowSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  input: ReplaceWorkflowInput,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    replaceWorkflowWith(workflowSqlite(tx, append), member, reference, input),
  );
}

export function deleteStateSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  stateId: string,
  input: DeleteStateInput,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    deleteStateWith(workflowSqlite(tx, append), member, reference, stateId, input),
  );
}

export function changeEstimateScaleSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  input: EstimateScaleInput,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    changeEstimateScaleWith(workflowSqlite(tx, append), member, reference, input),
  );
}
