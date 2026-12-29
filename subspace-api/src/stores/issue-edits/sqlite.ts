import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { issueTextChanges } from "../../db/sqlite-issue-text";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { EditIssue, FleetOfferRequest } from "../../issue-contract";
import { notifyTrackerEvidence, type EvidenceProject } from "../../updates/project-evidence";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
  type IssueActivityPublisher,
} from "../issue-activity/sqlite";
import { issueCreateSqlite } from "../issue-create/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { issueDetailSqlite } from "../issue-detail/sqlite";
import type { IssueChange, IssueEditStore } from "./contract";
import { editIssueWith, setIssueArchivedWith } from "./policy";
import { fleetOfferWith } from "./fleet-offers";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite issue edit statements, inside the caller's BEGIN IMMEDIATE transaction. That
 * transaction holds the write lock, so no row lock is taken here. Activity goes through `append`,
 * which records the audit, inbox and live rows in that transaction.
 */
export function issueEditsSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
): IssueEditStore {
  const org = canonical(member.organisationId);
  const update = (issueId: string, change: IssueChange, expectedVersion?: number) => {
    const { title, summary, description, ...plain } = change;
    return tx
      .update(sqlite.issues)
      .set({
        ...plain,
        ...issueTextChanges({ title, summary, description }),
        updatedAt: sqlite.epochMilliseconds,
        lastActivityAt: sqlite.epochMilliseconds,
      })
      .where(
        and(
          eq(sqlite.issues.organisationId, org),
          eq(sqlite.issues.id, canonical(issueId)),
          expectedVersion === undefined ? undefined : eq(sqlite.issues.version, expectedVersion),
        ),
      );
  };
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
    trackers,
    fleet,
  } = issueCreateSqlite(tx, member, append);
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
    trackers,
    fleet,
    approvals: humanApprovalReadsSqlite(tx, member),
    issue: (reference) => lookupIssueSqlite(tx, org, reference),
    notifyTrackerEvidence: (tracker) =>
      notifyTrackerEvidence(
        (statement) => tx.all<EvidenceProject>(statement),
        publishAfterCommit,
        org,
        tracker,
      ),
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference, policy),
    writeFleetOffer: (issueId, fleetOffer) =>
      tx
        .update(sqlite.issues)
        .set({ fleetOffer })
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
    stateTypeOf: (stateId) =>
      tx
        .select({ type: sqlite.states.type })
        .from(sqlite.states)
        .where(and(eq(sqlite.states.organisationId, org), eq(sqlite.states.id, canonical(stateId))))
        .pipe(Effect.map(([row]) => row?.type)),
    trackerChildren: (trackerId) =>
      tx
        .select({
          issue: sqlite.issues,
          stateType: sqlite.states.type,
          approvalPolicy: {
            requireFrontendDesignApproval: sqlite.projects.requireFrontendDesignApproval,
            requiredHumanApprovalTypes: sqlite.projects.requiredHumanApprovalTypes,
          },
        })
        .from(sqlite.issues)
        .innerJoin(
          sqlite.projects,
          and(
            eq(sqlite.projects.organisationId, sqlite.issues.organisationId),
            eq(sqlite.projects.id, sqlite.issues.projectId),
          ),
        )
        .innerJoin(
          sqlite.states,
          and(
            eq(sqlite.states.organisationId, sqlite.issues.organisationId),
            eq(sqlite.states.id, sqlite.issues.stateId),
          ),
        )
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            eq(sqlite.issues.parentId, canonical(trackerId)),
            isNull(sqlite.issues.archivedAt),
          ),
        ),
    statesOfType: (projectId, type) =>
      tx
        .select({ id: sqlite.states.id })
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.projectId, canonical(projectId)),
            eq(sqlite.states.type, type),
          ),
        ),
    updateIssue: (issueId, change, expectedVersion) =>
      update(issueId, change, expectedVersion)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateLockedIssue: (issueId, change) => update(issueId, change).pipe(Effect.asVoid),
  };
}

/**
 * Edits an issue and returns its detail. The edit, its tracker children, the derived tracker
 * states, the activity and the detail share one BEGIN IMMEDIATE transaction. Published events go
 * out only after it commits.
 */
export function editIssueSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  payload: typeof EditIssue.Type,
  fleetOfferId?: string,
) {
  return activity.withIssueActivity((tx, append) =>
    Effect.gen(function* () {
      const id = yield* editIssueWith(
        issueEditsSqlite(tx, member, append, activity.publishAfterCommit),
        member,
        reference,
        payload,
        fleetOfferId,
      );
      return yield* issueDetailSqlite(tx, member, id);
    }),
  );
}

export function fleetOfferSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  request: typeof FleetOfferRequest.Type,
) {
  return activity.withIssueActivity((tx, append) =>
    fleetOfferWith(
      issueEditsSqlite(tx, member, append, activity.publishAfterCommit),
      member,
      reference,
      request,
    ),
  );
}

/** Archives or unarchives an issue and returns its detail, in one BEGIN IMMEDIATE transaction. */
export function setIssueArchivedSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  archive: boolean,
  version?: number,
) {
  return activity.withIssueActivity((tx, append) =>
    Effect.gen(function* () {
      const id = yield* setIssueArchivedWith(
        issueEditsSqlite(tx, member, append, activity.publishAfterCommit),
        member,
        reference,
        archive,
        version,
      );
      return yield* issueDetailSqlite(tx, member, id);
    }),
  );
}
