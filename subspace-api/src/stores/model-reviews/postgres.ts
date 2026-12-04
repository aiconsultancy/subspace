import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { readReviewRequirements, writeReviewRequirements } from "../../model-review-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { issueReviews, projects, users } from "../../schema";
import { documentReadStorePostgres } from "../document-reads/postgres";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import { appendPostgresIssueActivity, touchIssuePostgres } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { projectVersionCas } from "../project-version-cas/query";
import type { IssueReviewStore, ModelReviewReads, ProjectReviewStore } from "./contract";
import { reviewQueries } from "./queries";

type Db = (typeof Database)["Service"];

const versionCas = projectVersionCas(projects, sql`now()`);

/** The PostgreSQL review reads for one member's organisation, on a handle or the caller's transaction. */
export function modelReviewReadsPostgres(db: Db, member: Member): ModelReviewReads {
  const org = member.organisationId;
  const query = reviewQueries({ issueReviews, users }, org);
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
        .innerJoin(users, query.authorJoin)
        .where(query.filter(issueId, filter)),
    approvedReviews: (issueId, kind, evidence) =>
      db
        .select()
        .from(issueReviews)
        .where(query.approved(issueId, kind, evidence))
        .orderBy(issueReviews.createdAt, issueReviews.id),
  };
}

/** The PostgreSQL project requirement writes. The caller's transaction supplies the locks and snapshot. */
export function projectReviewStorePostgres(db: Db, member: Member): ProjectReviewStore {
  return {
    ...modelReviewReadsPostgres(db, member),
    lockIssues: () => lockInitiativeWrites(db, member.organisationId).pipe(Effect.asVoid),
    advanceProjectVersion: (projectId, expected, next) =>
      db
        .execute<{ version: number }>(
          versionCas(member.organisationId, projectId, expected, next),
          "objects",
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    writeRequirements: (projectId, version, input) =>
      writeReviewRequirements(db, member, projectId, version, input),
  };
}

/** The PostgreSQL review writes. The caller's transaction supplies the locks and snapshot. */
export function issueReviewStorePostgres(db: Db, member: Member): IssueReviewStore {
  return {
    ...modelReviewReadsPostgres(db, member),
    lockIssues: () => lockInitiativeWrites(db, member.organisationId).pipe(Effect.asVoid),
    insertReview: (values) =>
      db
        .insert(issueReviews)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) => touchIssuePostgres(db, member.organisationId, issueId),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
  };
}
