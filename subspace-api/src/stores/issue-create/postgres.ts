import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { localMedia } from "../../issue-media";
import { mentionPeople } from "../../mentions";
import { cycles, issueLabels, issues, labels, milestones, states, users } from "../../schema";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { invalidParentPostgres } from "../issue-parent/postgres";
import { issueRelationWritesPostgres } from "../issue-relation-writes/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { takeIssueNumberPostgres } from "../project-operations/postgres";
import { postgresTrackerRefreshStore } from "../tracker-refresh/postgres";
import type { IssueCreateStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL issue creation statements. The caller's transaction supplies the organisation lock
 * and the snapshot its reads see.
 */
export function issueCreatePostgres(db: Db, member: Member): IssueCreateStore {
  const org = member.organisationId;
  return {
    ...projectAccessPostgres(db),
    creation: (createdById, idempotencyKey) =>
      db
        .select({ id: issues.id, projectId: issues.projectId })
        .from(issues)
        .where(
          and(
            eq(issues.organisationId, org),
            eq(issues.createdById, createdById),
            eq(issues.idempotencyKey, idempotencyKey),
          ),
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
    requirePeople: (initiativeId, people) =>
      postgresInitiativeAuthorisation(db).requirePeople(member, initiativeId, people),
    state: (projectId, stateId) =>
      db
        .select()
        .from(states)
        .where(
          and(
            eq(states.organisationId, org),
            eq(states.projectId, projectId),
            eq(states.id, stateId),
          ),
        )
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
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.id, parentId), invalidParentPostgres(org, parentId, movingId)))
        .pipe(Effect.map((rows) => rows.length > 0)),
    activeLabels: (ids) =>
      db
        .select({ id: labels.id })
        .from(labels)
        .where(
          and(
            eq(labels.organisationId, org),
            eq(labels.state, "active"),
            inArray(labels.id, [...ids]),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    replaceLabels: (issueId, ids) =>
      Effect.gen(function* () {
        yield* db
          .delete(issueLabels)
          .where(and(eq(issueLabels.organisationId, org), eq(issueLabels.issueId, issueId)));
        if (ids.length)
          yield* db
            .insert(issueLabels)
            .values(ids.map((labelId) => ({ organisationId: org, issueId, labelId })));
      }),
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
    recordActivity: (actor, issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(actor, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    trackers: (actor) => postgresTrackerRefreshStore(db, actor),
  };
}
