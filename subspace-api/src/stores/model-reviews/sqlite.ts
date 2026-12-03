import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { ReviewRequirementsInput } from "../../model-review-policy";
import { documentReadStoreSqlite } from "../document-reads/sqlite";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import {
  type SqliteIssueTransaction,
  touchIssueSqlite,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import {
  readReviewRequirementsSqlite,
  writeReviewRequirementsSqlite,
} from "../review-settings/sqlite";
import type { IssueReviewStore, ModelReviewReads, ProjectReviewStore } from "./contract";
import { reviewQueries } from "./queries";
import {
  documentReviewStatusWith,
  getRequirementsWith,
  issueReviewStatusWith,
  listReviewsWith,
  type IssueReviewStatusQuery,
  type ReviewListQuery,
  type ReviewRecord,
  recordReviewWith,
  setRequirementsWith,
} from "./policy";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** The SQLite review reads for one member's organisation, inside the caller's transaction or snapshot. */
export function modelReviewReadsSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
): ModelReviewReads {
  const org = canonical(member.organisationId);
  const query = reviewQueries(sqlite, org);
  return {
    documents: documentReadStoreSqlite(tx, member),
    issue: (reference) =>
      Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
        lookupReadableIssueSqlite(tx, member, policy, reference),
      ),
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference, policy),
    requirements: (projectId) => readReviewRequirementsSqlite(tx, org, projectId),
    reviews: (issueId, filter) =>
      tx
        .select({ row: sqlite.issueReviews, author: sqlite.users })
        .from(sqlite.issueReviews)
        .innerJoin(sqlite.users, query.authorJoin)
        .where(query.filter(issueId, filter)),
    approvedReviews: (issueId, kind, evidence) =>
      tx
        .select()
        .from(sqlite.issueReviews)
        .where(query.approved(issueId, kind, evidence))
        .orderBy(sqlite.issueReviews.createdAt, sqlite.issueReviews.id),
  };
}

/**
 * The SQLite project requirement writes. BEGIN IMMEDIATE holds the organisation's write lock for the
 * whole transaction, so the issue lock takes nothing further.
 */
export function projectReviewStoreSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
): ProjectReviewStore {
  const org = canonical(member.organisationId);
  return {
    ...modelReviewReadsSqlite(tx, member),
    lockIssues: () => Effect.void,
    advanceProjectVersion: (projectId, expected, next) =>
      tx
        .update(sqlite.projects)
        .set({ version: next, updatedAt: sqlite.epochMilliseconds })
        .where(
          and(
            eq(sqlite.projects.organisationId, org),
            eq(sqlite.projects.id, canonical(projectId)),
            eq(sqlite.projects.version, expected),
          ),
        )
        .returning({ id: sqlite.projects.id })
        .pipe(Effect.map((rows) => rows.length > 0)),
    writeRequirements: (projectId, version, input) =>
      writeReviewRequirementsSqlite(tx, member, projectId, version, input),
  };
}

/** The SQLite review writes. Activity goes through `append`, which publishes after the commit. */
export function issueReviewStoreSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
): IssueReviewStore {
  const org = canonical(member.organisationId);
  return {
    ...modelReviewReadsSqlite(tx, member),
    lockIssues: () => Effect.void,
    insertReview: (values) =>
      tx
        .insert(sqlite.issueReviews)
        .values({
          ...values,
          organisationId: canonical(values.organisationId),
          issueId: canonical(values.issueId),
          documentId: values.documentId == null ? values.documentId : canonical(values.documentId),
          recordedById: canonical(values.recordedById),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) => touchIssueSqlite(tx, org, issueId),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
  };
}

export function getRequirementsSqlite(db: SqliteDatabase, member: Member, reference: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      getRequirementsWith(modelReviewReadsSqlite(tx, member), member, reference),
    ),
  );
}

export function setRequirementsSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  input: { readonly version: number; readonly kinds: typeof ReviewRequirementsInput.Type },
) {
  return db.transaction((tx) =>
    setRequirementsWith(projectReviewStoreSqlite(tx, member), member, reference, input),
  );
}

export function listReviewsSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: ReviewListQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      listReviewsWith(modelReviewReadsSqlite(tx, member), member, reference, query),
    ),
  );
}

export function recordReviewSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input: ReviewRecord,
) {
  return activity.withIssueActivity((tx, append) =>
    recordReviewWith(issueReviewStoreSqlite(tx, member, append), member, reference, input),
  );
}

export function issueReviewStatusSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: IssueReviewStatusQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      issueReviewStatusWith(modelReviewReadsSqlite(tx, member), reference, query),
    ),
  );
}

export function documentReviewStatusSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  requested?: number,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      documentReviewStatusWith(modelReviewReadsSqlite(tx, member), reference, requested),
    ),
  );
}
