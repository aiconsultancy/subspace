import { and, eq, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { validateApprovalApprovers } from "../../approval-approvers";
import { validateHumanApprovalTypes } from "../../document-approval-policy";
import { requireScopedAdmin } from "../../initiative-policy";
import { writeReviewRequirements } from "../../model-review-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { readProject, readProjectForWrite } from "../../projects";
import { initiatives, issues, projects, states, users } from "../../schema";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { reconcileHumanApprovalReadinessWith } from "../human-approvals/policy";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { projectScope } from "../project-lookup/query";
import { takeIssueNumberPostgres } from "../project-operations/postgres";
import type { ProjectWriteStore } from "./contract";

/** The PostgreSQL project statements. The caller's transaction supplies the locks and snapshot. */
export function projectWritesPostgres(db: EffectPgDatabase): ProjectWriteStore {
  return {
    readProject: (member, reference) => readProject(db, member, reference),
    requireProjectWrite: (member, reference) => readProjectForWrite(db, member, reference),
    activeLead: (organisationId, leadId) =>
      db
        .select()
        .from(users)
        .where(
          and(
            eq(users.id, leadId),
            isNull(users.agentRank),
            eq(users.organisationId, organisationId),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    isActiveLead: (organisationId, leadId) =>
      db
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.id, leadId),
            isNull(users.agentRank),
            eq(users.active, true),
          ),
        )
        .pipe(Effect.map(([row]) => Boolean(row))),
    initiative: (organisationId, id) =>
      db
        .select()
        .from(initiatives)
        .where(and(eq(initiatives.organisationId, organisationId), eq(initiatives.id, id)))
        .pipe(Effect.map(([row]) => row)),
    lockIssues: (organisationId) => lockInitiativeWrites(db, organisationId).pipe(Effect.asVoid),
    requireScopedAdmin: (member) => requireScopedAdmin(db, member),
    validateHumanApprovalTypes: (member, input, previous) =>
      validateHumanApprovalTypes(db, member, input, previous),
    validateApprovalApprovers: (member, initiativeId, input, enabled) =>
      validateApprovalApprovers(db, member, initiativeId, input, enabled),
    insertProject: (fields) =>
      db
        .insert(projects)
        .values(fields)
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insertStates: (rows) =>
      db
        .insert(states)
        .values([...rows])
        .pipe(Effect.asVoid),
    takeIssueNumber: (organisationId, projectId) =>
      takeIssueNumberPostgres(db, organisationId, projectId),
    insertTracker: (fields) =>
      db
        .insert(issues)
        .values(fields)
        .returning({ id: issues.id })
        .pipe(Effect.map(([row]) => row)),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
    writeReviewRequirements: (member, projectId, version, input) =>
      writeReviewRequirements(db, member, projectId, version, input),
    updateProject: (organisationId, projectId, version, changes) =>
      db
        .update(projects)
        .set({ ...changes, updatedAt: sql`now()`, version: version + 1 })
        .where(
          and(
            eq(projects.organisationId, organisationId),
            eq(projects.id, projectId),
            eq(projects.version, version),
          ),
        )
        .returning()
        .pipe(Effect.map(([row]) => row)),
    assignProject: (organisationId, projectId, version, initiativeId) =>
      db
        .update(projects)
        .set({ initiativeId, updatedAt: sql`now()`, version: version + 1 })
        .where(
          and(projectScope(projects, organisationId, projectId), eq(projects.version, version)),
        )
        .returning()
        .pipe(Effect.map(([row]) => row)),
    reconcileReadiness: (member, project) =>
      reconcileHumanApprovalReadinessWith(humanApprovalStorePostgres(db, member), project),
  };
}
