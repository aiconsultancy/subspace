import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { issues, projects, states } from "../../schema";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { issueCreatePostgres } from "../issue-create/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { IssueChange, IssueEditStore } from "./contract";
import { notifyTrackerEvidence, type EvidenceProject } from "../../updates/project-evidence";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL issue edit statements. The caller's transaction supplies the organisation lock and
 * the snapshot its reads see.
 */
export function issueEditsPostgres(db: Db, member: Member): IssueEditStore {
  const org = member.organisationId;
  const update = (issueId: string, change: IssueChange, expectedVersion?: number) =>
    db
      .update(issues)
      .set({ ...change, updatedAt: sql`now()`, lastActivityAt: sql`now()` })
      .where(
        and(
          eq(issues.organisationId, org),
          eq(issues.id, issueId),
          expectedVersion === undefined ? undefined : eq(issues.version, expectedVersion),
        ),
      );
  const {
    allocateRank,
    activeUsers,
    requirePeople,
    state,
    milestoneExists,
    cycle,
    blockedParent,
    activeLabels,
    replaceLabels,
    media,
    relations,
    mentionPeople,
    addWorker,
    recordActivity,
    hintIssues,
    trackers,
    fleet,
  } = issueCreatePostgres(db, member);
  return {
    allocateRank,
    activeUsers,
    requirePeople,
    state,
    milestoneExists,
    cycle,
    blockedParent,
    activeLabels,
    replaceLabels,
    media,
    relations,
    mentionPeople,
    addWorker,
    recordActivity,
    hintIssues,
    trackers,
    fleet,
    approvals: humanApprovalStorePostgres(db, member),
    issue: (reference) => lookupIssuePostgres(db, org, reference),
    notifyTrackerEvidence: (tracker) =>
      notifyTrackerEvidence(
        (statement) => db.execute<EvidenceProject>(statement, "objects"),
        (payload) =>
          db.execute(sql`select pg_notify('subspace_issues', ${payload})`).pipe(Effect.asVoid),
        org,
        tracker,
      ),
    ...projectAccessPostgres(db),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    writeFleetOffer: (issueId, fleetOffer) =>
      db
        .update(issues)
        .set({ fleetOffer })
        .where(and(eq(issues.organisationId, org), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    stateTypeOf: (stateId) =>
      db
        .select({ type: states.type })
        .from(states)
        .where(and(eq(states.organisationId, org), eq(states.id, stateId)))
        .pipe(Effect.map(([row]) => row?.type)),
    trackerChildren: (trackerId) =>
      db
        .select({
          issue: issues,
          stateType: states.type,
          approvalPolicy: {
            requireFrontendDesignApproval: projects.requireFrontendDesignApproval,
            requiredHumanApprovalTypes: projects.requiredHumanApprovalTypes,
          },
        })
        .from(issues)
        .innerJoin(
          projects,
          and(
            eq(projects.organisationId, issues.organisationId),
            eq(projects.id, issues.projectId),
          ),
        )
        .innerJoin(
          states,
          and(eq(states.organisationId, issues.organisationId), eq(states.id, issues.stateId)),
        )
        .where(
          and(
            eq(issues.organisationId, org),
            eq(issues.parentId, trackerId),
            isNull(issues.archivedAt),
          ),
        ),
    statesOfType: (projectId, type) =>
      db
        .select({ id: states.id })
        .from(states)
        .where(
          and(
            eq(states.organisationId, org),
            eq(states.projectId, projectId),
            eq(states.type, type),
          ),
        ),
    updateIssue: (issueId, change, expectedVersion) =>
      update(issueId, change, expectedVersion)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateLockedIssue: (issueId, change) => update(issueId, change).pipe(Effect.asVoid),
  };
}
