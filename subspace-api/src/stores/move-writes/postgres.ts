import { allocateRankWith } from "../issue-page/ranks";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { lockInitiativeWrites } from "../../organisation-lock";
import { issueAliases, issues, projects } from "../../schema";
import { decisionWritesPostgres } from "../decision-writes/postgres";
import { supersedePendingApprovalsWith } from "../decision-writes/supersession";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity, hintIssuesPostgres } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { movePlanningPostgres } from "../move-planning/postgres";
import { postgresTrackerRefreshStore } from "../tracker-refresh/postgres";
import type { MoveWriteStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL move statements. The caller's transaction supplies the organisation lock and the
 * snapshot its reads see; every statement keeps the SQL the move always ran.
 */
export function moveWritesPostgres(db: Db, member: Member): MoveWriteStore {
  const org = member.organisationId;
  return {
    allocateRank: allocateRankWith(org, (query) => db.execute(query, "objects")),
    plan: movePlanningPostgres(db),
    fleet: fleetOwnershipPostgres(db),
    approvals: humanApprovalStorePostgres(db, member),
    trackers: postgresTrackerRefreshStore(db, member),
    lockOrganisation: () => lockInitiativeWrites(db, org).pipe(Effect.asVoid),
    issue: (reference) =>
      Effect.map(lookupIssuePostgres(db, org, reference), (row) =>
        row ? { id: row.id, parentId: row.parentId } : undefined,
      ),
    supersedePending: (projectId, issueIds) =>
      supersedePendingApprovalsWith(
        decisionWritesPostgres(db, member),
        member,
        projectId,
        issueIds,
      ).pipe(Effect.asVoid),
    addAliases: (aliases) =>
      db
        .insert(issueAliases)
        .values(aliases.map((alias) => ({ organisationId: org, ...alias })))
        .pipe(Effect.asVoid),
    moveIssue: (issueId, change) =>
      db
        .update(issues)
        .set({ ...change, updatedAt: sql`now()`, lastActivityAt: sql`now()` })
        .where(and(eq(issues.organisationId, org), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    recordMoved: (issueId, data) =>
      appendPostgresIssueActivity(
        db,
        issueActivityInput(member, issueId, "issue.moved", data),
      ).pipe(Effect.asVoid),
    hintIssues: (issueIds) => hintIssuesPostgres(db, member, issueIds),
    setNextIssueNumber: (projectId, nextIssueNumber) =>
      db
        .update(projects)
        .set({ nextIssueNumber })
        .where(and(eq(projects.organisationId, org), eq(projects.id, projectId)))
        .pipe(Effect.asVoid),
  };
}
