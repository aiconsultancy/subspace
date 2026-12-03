import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import * as sqlite from "../../db/sqlite-schema";
import { issueTextValues } from "../../db/sqlite-issue-text";
import type { Member } from "../../identity";
import type { NewIssue } from "../../issue-contract";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { issueDetailSqlite } from "../issue-detail/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { invalidParentSqlite } from "../issue-parent/sqlite";
import { localMediaSqlite } from "../issue-media/sqlite";
import { issueRelationWritesSqlite } from "../issue-relation-writes/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { takeIssueNumberSqlite } from "../project-operations/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { sqliteTrackerRefreshStore } from "../tracker-refresh/sqlite";
import { canonicalId, sqliteScopes } from "../workflow/scopes";
import type { IssueCreateStore } from "./contract";
import { createIssueWith } from "./policy";

const optionalCanonical = (id: string | null | undefined) =>
  id === null || id === undefined ? id : canonicalId(id);

/**
 * The SQLite issue creation statements, inside the caller's BEGIN IMMEDIATE transaction. That
 * transaction holds the write lock, so no row lock is taken here. Activity goes through `append`,
 * which records the audit, inbox and live rows in that transaction.
 */
export function issueCreateSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
): IssueCreateStore {
  const org = canonicalId(member.organisationId);
  return {
    ...projectAccessSqlite(tx),
    creation: (createdById, idempotencyKey) =>
      tx
        .select({ id: sqlite.issues.id, projectId: sqlite.issues.projectId })
        .from(sqlite.issues)
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            eq(sqlite.issues.createdById, canonicalId(createdById)),
            eq(sqlite.issues.idempotencyKey, idempotencyKey),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, canonicalId(organisationId), reference, policy),
    fleet: fleetOwnershipSqlite(tx),
    frontend: humanApprovalReadsSqlite(tx, member),
    activeUsers: (ids) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, org),
            eq(sqlite.users.active, true),
            inArray(sqlite.users.id, ids.map(canonicalId)),
          ),
        ),
    requirePeople: (initiativeId, people) =>
      sqliteInitiativeAuthorisation(tx).requirePeople(member, initiativeId, people),
    state: (projectId, stateId) =>
      tx
        .select()
        .from(sqlite.states)
        .where(sqliteScopes.stateRow(org, projectId, stateId))
        .pipe(Effect.map(([row]) => row)),
    milestoneExists: (projectId, milestoneId) =>
      tx
        .select({ id: sqlite.milestones.id })
        .from(sqlite.milestones)
        .where(
          and(
            eq(sqlite.milestones.organisationId, org),
            eq(sqlite.milestones.projectId, canonicalId(projectId)),
            eq(sqlite.milestones.id, canonicalId(milestoneId)),
          ),
        )
        .pipe(Effect.map(([row]) => row !== undefined)),
    cycle: (projectId, cycleId) =>
      tx
        .select({ state: sqlite.cycles.state })
        .from(sqlite.cycles)
        .where(
          and(
            eq(sqlite.cycles.organisationId, org),
            eq(sqlite.cycles.projectId, canonicalId(projectId)),
            eq(sqlite.cycles.id, canonicalId(cycleId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    issue: (reference) => lookupIssueSqlite(tx, org, reference),
    blockedParent: (parentId, movingId) =>
      tx
        .select({ id: sqlite.issues.id })
        .from(sqlite.issues)
        .where(
          and(
            eq(sqlite.issues.id, canonicalId(parentId)),
            invalidParentSqlite(org, parentId, movingId),
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    activeLabels: (ids) =>
      tx
        .select({ id: sqlite.labels.id })
        .from(sqlite.labels)
        .where(
          and(
            eq(sqlite.labels.organisationId, org),
            eq(sqlite.labels.state, "active"),
            inArray(sqlite.labels.id, ids.map(canonicalId)),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    replaceLabels: (issueId, ids) =>
      Effect.gen(function* () {
        yield* tx
          .delete(sqlite.issueLabels)
          .where(
            and(
              eq(sqlite.issueLabels.organisationId, org),
              eq(sqlite.issueLabels.issueId, canonicalId(issueId)),
            ),
          );
        if (ids.length)
          yield* tx.insert(sqlite.issueLabels).values(
            ids.map((labelId) => ({
              organisationId: org,
              issueId: canonicalId(issueId),
              labelId: canonicalId(labelId),
            })),
          );
      }),
    takeIssueNumber: (projectId) => takeIssueNumberSqlite(tx, org, projectId),
    insert: (values) =>
      tx
        .insert(sqlite.issues)
        .values({
          ...values,
          ...issueTextValues(values),
          organisationId: org,
          projectId: canonicalId(values.projectId),
          stateId: canonicalId(values.stateId),
          assigneeId: optionalCanonical(values.assigneeId),
          ownerId: optionalCanonical(values.ownerId),
          createdById: canonicalId(values.createdById),
          parentId: optionalCanonical(values.parentId),
          milestoneId: optionalCanonical(values.milestoneId),
          cycleId: optionalCanonical(values.cycleId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    media: (issueId, body) => localMediaSqlite(tx, member, issueId, body, true),
    relations: issueRelationWritesSqlite(tx, org),
    mentionPeople: (ids) => mentionPeopleSqlite(tx, org, ids),
    recordActivity: (actor, issueId, kind, data) =>
      append(issueActivityInput(actor, canonicalId(issueId), kind, data)).pipe(Effect.asVoid),
    trackers: (actor) => sqliteTrackerRefreshStore(tx, actor, append),
  };
}

/**
 * Creates an issue, or replays its idempotency key, in one BEGIN IMMEDIATE transaction. The
 * activity, audit, inbox and live payload are published only after that transaction commits, and
 * the returned detail is read on the same transaction.
 */
export function createIssueSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  payload: typeof NewIssue.Type,
  idempotencyKey?: string,
) {
  return activity.withIssueActivity((tx, append) =>
    Effect.gen(function* () {
      const id = yield* createIssueWith(
        issueCreateSqlite(tx, member, append),
        member,
        payload,
        idempotencyKey,
      );
      return yield* issueDetailSqlite(tx, member, id);
    }),
  );
}
