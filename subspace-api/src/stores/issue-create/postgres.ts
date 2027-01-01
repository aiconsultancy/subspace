import { allocateRankWith } from "../issue-page/ranks";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { localMedia } from "../../issue-media";
import { mentionPeople } from "../../mentions";
import {
  cycles,
  issueLabels,
  issues,
  issueWorkedBy,
  labels,
  milestones,
  states,
  users,
} from "../../schema";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity, hintIssuesPostgres } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { invalidParentPostgres } from "../issue-parent/postgres";
import { issueRelationWritesPostgres } from "../issue-relation-writes/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { takeIssueNumberPostgres } from "../project-operations/postgres";
import { postgresTrackerRefreshStore } from "../tracker-refresh/postgres";
import { postgresScopes } from "../workflow/scopes";
import type { IssueCreateStore } from "./contract";
import { issueCreationQuery } from "./creation-query";
import { issueLabelQueries } from "./label-queries";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL issue creation statements. The caller's transaction supplies the organisation lock
 * and the snapshot its reads see.
 */
export function issueCreatePostgres(db: Db, member: Member): IssueCreateStore {
  const org = member.organisationId;
  return {
    allocateRank: allocateRankWith(org, (query) => db.execute(query, "objects")),
    ...projectAccessPostgres(db),
    ...issueLabelQueries(
      <Row extends object>(query: SQL) => db.execute<Row>(query, "objects"),
      { labels, issueLabels },
      org,
    ),
    creation: (createdById, idempotencyKey) =>
      db
        .execute<{ id: string; projectId: string }>(
          issueCreationQuery(issues, org, createdById, idempotencyKey),
          "objects",
        )
        .pipe(Effect.map(([row]) => row)),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    fleet: fleetOwnershipPostgres(db),
    frontend: humanApprovalStorePostgres(db, member),
    activeUsers: (ids) =>
      db
        .select()
        .from(users)
        .where(
          and(eq(users.organisationId, org), eq(users.active, true), inArray(users.id, [...ids])),
        ),
    requirePeople: (project, people) =>
      postgresInitiativeAuthorisation(db).requirePeople(member, project, people),
    state: (projectId, stateId) =>
      db
        .select()
        .from(states)
        .where(postgresScopes.stateRow(org, projectId, stateId))
        .pipe(Effect.map(([row]) => row)),
    milestoneExists: (projectId, milestoneId) =>
      db
        .select({ id: milestones.id })
        .from(milestones)
        .where(
          and(
            eq(milestones.organisationId, org),
            eq(milestones.projectId, projectId),
            eq(milestones.id, milestoneId),
          ),
        )
        .pipe(Effect.map(([row]) => row !== undefined)),
    cycle: (projectId, cycleId) =>
      db
        .select({ state: cycles.state })
        .from(cycles)
        .where(
          and(
            eq(cycles.organisationId, org),
            eq(cycles.projectId, projectId),
            eq(cycles.id, cycleId),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    issue: (reference) => lookupIssuePostgres(db, org, reference),
    blockedParent: (parentId, movingId) =>
      db
        .execute(sql`select 1 where ${invalidParentPostgres(org, parentId, movingId)}`, "objects")
        .pipe(Effect.map((rows) => rows.length > 0)),
    takeIssueNumber: (projectId) => takeIssueNumberPostgres(db, org, projectId),
    insert: (values) =>
      db
        .insert(issues)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    media: (issueId, body) => localMedia(db, member, issueId, body, true),
    relations: issueRelationWritesPostgres(db, org),
    mentionPeople: (ids) => mentionPeople(db, member, [...ids]),
    addWorker: (issueId, userId) =>
      db
        .insert(issueWorkedBy)
        .values({ organisationId: org, issueId, userId: userId.toLowerCase(), reason: "assigned" })
        .onConflictDoNothing()
        .returning({ userId: issueWorkedBy.userId })
        .pipe(Effect.map((rows) => rows.length > 0)),
    recordActivity: (actor, issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(actor, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    hintIssues: (issueIds) => hintIssuesPostgres(db, member, issueIds),
    trackers: (actor) => postgresTrackerRefreshStore(db, actor),
  };
}
