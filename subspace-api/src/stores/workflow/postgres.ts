import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockInitiativeWrites } from "../../organisation-lock";
import { issues, projects, states } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { requireHumanApprovalsWith } from "../human-approvals/policy";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { refreshTrackerStates } from "../tracker-refresh/policy";
import { postgresTrackerRefreshStore } from "../tracker-refresh/postgres";
import type { WorkflowStore } from "./contract";
import { postgresScopes } from "./scopes";

const { stateScope, stateRow, projectRow, issueScope, issueRow } = postgresScopes;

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
    lockIssues: (organisationId) => lockInitiativeWrites(db, organisationId).pipe(Effect.asVoid),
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
