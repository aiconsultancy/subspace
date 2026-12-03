import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { readReviewRequirements, writeReviewRequirements } from "../../model-review-policy";
import { issueReviews, issues, organisations, projects, users } from "../../schema";
import { documentReadStorePostgres } from "../document-reads/postgres";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type {
  IssueReviewStore,
  ModelReviewReads,
  ProjectReviewStore,
  ReviewEvidence,
} from "./contract";

type Db = (typeof Database)["Service"];

const evidencePredicate = (evidence: ReviewEvidence) =>
  evidence.target === "document"
    ? and(
        eq(issueReviews.documentId, evidence.documentId),
        eq(issueReviews.documentRevision, evidence.documentRevision),
      )
    : and(
        isNull(issueReviews.documentId),
        eq(issueReviews.subject, evidence.subject!),
        eq(issueReviews.revision, evidence.revision),
      );

/** The PostgreSQL review reads for one member's organisation, on a handle or the caller's transaction. */
export function modelReviewReadsPostgres(db: Db, member: Member): ModelReviewReads {
  const org = member.organisationId;
  const reviewScope = (issueId: string) =>
    and(eq(issueReviews.organisationId, org), eq(issueReviews.issueId, issueId));
  return {
    documents: documentReadStorePostgres(db, member),
    issue: (reference) =>
      Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), (policy) =>
        lookupReadableIssuePostgres(db, member, policy, reference),
      ),
    ...projectAccessPostgres(db),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    requirements: (projectId) => readReviewRequirements(db, org, projectId),
    reviews: (issueId, filter) =>
      db
        .select({ row: issueReviews, author: users })
        .from(issueReviews)
        .innerJoin(
          users,
          and(eq(users.organisationId, org), eq(users.id, issueReviews.recordedById)),
        )
        .where(
          and(
            reviewScope(issueId),
            filter.kind ? eq(issueReviews.kind, filter.kind) : undefined,
            filter.revision ? eq(issueReviews.revision, filter.revision) : undefined,
            filter.documentId ? eq(issueReviews.documentId, filter.documentId) : undefined,
            filter.documentRevision === undefined
              ? undefined
              : eq(issueReviews.documentRevision, filter.documentRevision),
          ),
        ),
    approvedReviews: (issueId, kind, evidence) =>
      db
        .select()
        .from(issueReviews)
        .where(
          and(
            reviewScope(issueId),
            eq(issueReviews.kind, kind),
            eq(issueReviews.verdict, "approved"),
            evidencePredicate(evidence),
          ),
        )
        .orderBy(issueReviews.createdAt, issueReviews.id),
  };
}

const lockOrganisation = (db: Db, organisationId: string) =>
  db
    .select({ id: organisations.id })
    .from(organisations)
    .where(eq(organisations.id, organisationId))
    .for("update")
    .pipe(Effect.asVoid);

/** The PostgreSQL project requirement writes. The caller's transaction supplies the locks and snapshot. */
export function projectReviewStorePostgres(db: Db, member: Member): ProjectReviewStore {
  return {
    ...modelReviewReadsPostgres(db, member),
    lockIssues: () => lockOrganisation(db, member.organisationId),
    advanceProjectVersion: (projectId, expected, next) =>
      db
        .update(projects)
        .set({ version: next, updatedAt: sql`now()` })
        .where(
          and(
            eq(projects.organisationId, member.organisationId),
            eq(projects.id, projectId),
            eq(projects.version, expected),
          ),
        )
        .returning({ id: projects.id })
        .pipe(Effect.map((rows) => rows.length > 0)),
    writeRequirements: (projectId, version, input) =>
      writeReviewRequirements(db, member, projectId, version, input),
  };
}

/** The PostgreSQL review writes. The caller's transaction supplies the locks and snapshot. */
export function issueReviewStorePostgres(db: Db, member: Member): IssueReviewStore {
  return {
    ...modelReviewReadsPostgres(db, member),
    lockIssues: () => lockOrganisation(db, member.organisationId),
    insertReview: (values) =>
      db
        .insert(issueReviews)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) =>
      db
        .update(issues)
        .set({ lastActivityAt: sql`greatest(${issues.lastActivityAt}, now())` })
        .where(and(eq(issues.organisationId, member.organisationId), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
  };
}
