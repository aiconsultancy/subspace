import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { issues, organisations, projects, states } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { requireHumanApprovalsWith } from "../human-approvals/policy";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { refreshTrackerStates } from "../tracker-refresh/policy";
import { postgresTrackerRefreshStore } from "../tracker-refresh/postgres";
import type { WorkflowStore } from "./contract";

const stateScope = (organisationId: string, projectId: string) =>
  and(eq(states.organisationId, organisationId), eq(states.projectId, projectId));

const stateRow = (organisationId: string, projectId: string, id: string) =>
  and(stateScope(organisationId, projectId), eq(states.id, id));

const projectRow = (organisationId: string, projectId: string) =>
  and(eq(projects.organisationId, organisationId), eq(projects.id, projectId));

const issueScope = (organisationId: string, projectId: string) =>
  and(eq(issues.organisationId, organisationId), eq(issues.projectId, projectId));

const issueRow = (organisationId: string, projectId: string, issueId: string) =>
  and(issueScope(organisationId, projectId), eq(issues.id, issueId));

/** The PostgreSQL workflow statements. The caller's transaction supplies the locks and snapshot. */
export function workflowPostgres(db: EffectPgDatabase): WorkflowStore {
  return {
    ...projectAccessPostgres(db),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    stateRows: (organisationId, projectId, order) => {
      const rows = db.select().from(states).where(stateScope(organisationId, projectId));
      return order === "position" ? rows.orderBy(states.position) : rows;
    },
    issuesInState: (organisationId, projectId, stateId) =>
      db
        .select()
        .from(issues)
        .where(and(issueScope(organisationId, projectId), eq(issues.stateId, stateId))),
    trackerIds: (organisationId, projectId) =>
      db
        .select({ id: issues.id })
        .from(issues)
        .where(and(issueScope(organisationId, projectId), eq(issues.type, "tracker")))
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    estimatedIssues: (organisationId, projectId) =>
      db
        .select({ id: issues.id, estimate: issues.estimate })
        .from(issues)
        .where(and(issueScope(organisationId, projectId), isNotNull(issues.estimate))),
    lockIssues: (organisationId) =>
      db
        .select({ id: organisations.id })
        .from(organisations)
        .where(eq(organisations.id, organisationId))
        .for("update")
        .pipe(Effect.asVoid),
    insertState: (organisationId, projectId, row) =>
      db
        .insert(states)
        .values({ ...row, organisationId, projectId })
        .pipe(Effect.asVoid),
    updateState: (organisationId, projectId, id, change) =>
      db
        .update(states)
        .set(change)
        .where(stateRow(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    vacateStatePositions: (organisationId, projectId) =>
      db
        .update(states)
        .set({ position: sql`-${states.position} - 1` })
        .where(stateScope(organisationId, projectId))
        .pipe(Effect.asVoid),
    removeState: (organisationId, projectId, id) =>
      db
        .delete(states)
        .where(stateRow(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    updateProject: (organisationId, projectId, change) =>
      db
        .update(projects)
        .set({ ...change, updatedAt: sql`now()` })
        .where(projectRow(organisationId, projectId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    changeIssueState: (organisationId, projectId, issueId, change) =>
      db
        .update(issues)
        .set({ ...change, updatedAt: sql`now()`, lastActivityAt: sql`now()` })
        .where(issueRow(organisationId, projectId, issueId))
        .pipe(Effect.asVoid),
    setIssueEstimate: (organisationId, projectId, issueId, estimate) =>
      db
        .update(issues)
        .set({
          estimate,
          version: sql`${issues.version} + 1`,
          updatedAt: sql`now()`,
          lastActivityAt: sql`now()`,
        })
        .where(issueRow(organisationId, projectId, issueId))
        .pipe(Effect.asVoid),
    refreshTrackers: (member, ids) =>
      refreshTrackerStates(postgresTrackerRefreshStore(db, member), ids),
    requireApprovals: (member, issue, project) =>
      requireHumanApprovalsWith(humanApprovalStorePostgres(db, member), issue, project),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditPostgres(db, member, fields),
  };
}
