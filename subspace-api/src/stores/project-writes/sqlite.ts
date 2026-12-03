import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { validateApprovalApproversSqlite } from "../../approval-approvers";
import type { SqliteDatabase } from "../../db/sqlite";
import { workflowStateNameValues } from "../../db/sqlite-issue-text";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import {
  readProjectForWriteSqlite,
  readProjectSqlite,
  type ProjectAssignment,
  type ProjectInput,
} from "../../projects";
import { reconcileHumanApprovalReadinessWith } from "../human-approvals/policy";
import { humanApprovalStoreSqlite } from "../human-approvals/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import {
  type IssueActivityPublisher,
  publishAccessChangedSqlite,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import { decodeSqliteProject } from "../project-lookup/sqlite";
import {
  validateHumanApprovalTypesSqlite,
  writeReviewRequirementsSqlite,
} from "../review-settings/sqlite";
import type { ProjectChanges, ProjectWriteStore } from "./contract";
import { assignProjectWith, createProjectWith, editProjectWith, type ProjectEdit } from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The project writes, inside the caller's write transaction. SQLite's BEGIN IMMEDIATE already holds
 * the organisation's write lock for the whole transaction, so `lockIssues` takes nothing further.
 */
export function projectWritesSqlite(
  tx: SqliteIssueTransaction,
  append: AppendActivity,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): ProjectWriteStore {
  const activeLeadScope = (organisationId: string, leadId: string) =>
    and(
      eq(sqlite.users.id, canonical(leadId)),
      isNull(sqlite.users.agentRank),
      eq(sqlite.users.organisationId, canonical(organisationId)),
      eq(sqlite.users.active, true),
    );
  const updateProject: ProjectWriteStore["updateProject"] = (
    organisationId,
    projectId,
    version,
    changes,
  ) =>
    tx
      .update(sqlite.projects)
      .set({
        ...projectChangesSqlite(changes),
        updatedAt: sqlite.epochMilliseconds,
        version: version + 1,
      })
      .where(
        and(
          eq(sqlite.projects.organisationId, canonical(organisationId)),
          eq(sqlite.projects.id, canonical(projectId)),
          eq(sqlite.projects.version, version),
        ),
      )
      .returning()
      .pipe(
        Effect.flatMap(firstProject),
        Effect.tap((saved) =>
          saved && (changes.initiativeId !== undefined || changes.archivedAt !== undefined)
            ? accessChanged(saved.organisationId)
            : Effect.void,
        ),
      );
  return {
    readProject: (member, reference) => readProjectSqlite(tx, member, reference),
    requireProjectWrite: (member, reference) => readProjectForWriteSqlite(tx, member, reference),
    activeLead: (organisationId, leadId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(activeLeadScope(organisationId, leadId))
        .pipe(Effect.map(([row]) => row)),
    isActiveLead: (organisationId, leadId) =>
      tx
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(activeLeadScope(organisationId, leadId))
        .pipe(Effect.map(([row]) => Boolean(row))),
    initiative: (organisationId, id) =>
      tx
        .select()
        .from(sqlite.initiatives)
        .where(
          and(
            eq(sqlite.initiatives.organisationId, canonical(organisationId)),
            eq(sqlite.initiatives.id, canonical(id)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    lockIssues: () => Effect.void,
    requireScopedAdmin: (member) => sqliteInitiativeAuthorisation(tx).requireAdmin(member),
    validateHumanApprovalTypes: (member, input, previous) =>
      validateHumanApprovalTypesSqlite(tx, member, input, previous),
    validateApprovalApprovers: (member, initiativeId, input, enabled) =>
      validateApprovalApproversSqlite(tx, member, initiativeId, input, enabled),
    insertProject: (fields) =>
      tx
        .insert(sqlite.projects)
        .values({
          ...fields,
          organisationId: canonical(fields.organisationId),
          leadId: canonical(fields.leadId),
          createdByUserId: canonical(fields.createdByUserId),
          defaultStateId: canonical(fields.defaultStateId),
          initiativeId:
            fields.initiativeId == null ? fields.initiativeId : canonical(fields.initiativeId),
        })
        .onConflictDoNothing()
        .returning()
        .pipe(
          Effect.flatMap(firstProject),
          Effect.tap((saved) => (saved ? accessChanged(saved.organisationId) : Effect.void)),
        ),
    insertStates: (rows) =>
      tx
        .insert(sqlite.states)
        .values(
          rows.map((row) => ({
            ...row,
            ...workflowStateNameValues(row),
            id: row.id === undefined ? undefined : canonical(row.id),
            organisationId: canonical(row.organisationId),
            projectId: canonical(row.projectId),
          })),
        )
        .pipe(Effect.asVoid),
    writeReviewRequirements: (member, projectId, version, input) =>
      writeReviewRequirementsSqlite(tx, member, projectId, version, input),
    updateProject,
    assignProject: (organisationId, projectId, version, initiativeId) =>
      updateProject(organisationId, projectId, version, { initiativeId }),
    reconcileReadiness: (member, project) =>
      reconcileHumanApprovalReadinessWith(humanApprovalStoreSqlite(tx, member, append), project),
  };
}

/** The written project, with its cycle settings decoded as the PostgreSQL row carries them. */
function firstProject(rows: readonly (typeof sqlite.projects.$inferSelect)[]) {
  const [row] = rows;
  return row ? decodeSqliteProject(row) : Effect.succeed(undefined);
}

function projectChangesSqlite(changes: ProjectChanges): ProjectChanges {
  return {
    ...changes,
    leadId: changes.leadId === undefined ? undefined : canonical(changes.leadId),
    initiativeId:
      changes.initiativeId == null ? changes.initiativeId : canonical(changes.initiativeId),
    archivedByUserId:
      changes.archivedByUserId == null
        ? changes.archivedByUserId
        : canonical(changes.archivedByUserId),
  };
}

function withProjectWritesSqlite<A, E, R>(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  work: (store: ProjectWriteStore) => Effect.Effect<A, E, R>,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    work(projectWritesSqlite(tx, append, (org) => publishAccessChangedSqlite(db, publish, org))),
  );
}

export function createProjectSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  payload: typeof ProjectInput.Type,
) {
  return withProjectWritesSqlite(db, publish, (store) => createProjectWith(store, member, payload));
}

export function assignProjectSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  payload: typeof ProjectAssignment.Type,
) {
  return withProjectWritesSqlite(db, publish, (store) =>
    assignProjectWith(store, member, reference, payload),
  );
}

export function editProjectSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  data: ProjectEdit,
) {
  return withProjectWritesSqlite(db, publish, (store) =>
    editProjectWith(store, member, reference, data),
  );
}
