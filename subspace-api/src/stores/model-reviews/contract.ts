import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { ReviewRequirementsInput, StoredReviewRequirements } from "../../model-review-policy";
import type { problem } from "../../problems";
import type { issueReviews, issues, users } from "../../schema";
import type { DocumentReadStore, ReviewKindValue } from "../document-reads/contract";
import type { IssueActivity } from "../issue-activity/activity";
import type { ProjectReads } from "../project-access/contract";

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;

export type ReviewRow = typeof issueReviews.$inferSelect;
export type ReviewInsert = typeof issueReviews.$inferInsert;
export type ReviewIssue = typeof issues.$inferSelect;
export type ReviewAuthor = typeof users.$inferSelect;
export type ReviewWithAuthor = { readonly row: ReviewRow; readonly author: ReviewAuthor };

/** The optional filters on a list of an issue's reviews. An unset filter matches every review. */
export type ReviewFilter = {
  readonly kind?: ReviewKindValue | undefined;
  readonly revision?: string | undefined;
  readonly documentId?: string | undefined;
  readonly documentRevision?: number | undefined;
};

/**
 * The target a requirement's review must name. A document target matches reviews of that document
 * revision. An external target matches reviews that name no document, by subject and revision.
 */
export type ReviewEvidence =
  | { readonly target: "document"; readonly documentId: string; readonly documentRevision: number }
  | { readonly target: "external"; readonly subject: string | null; readonly revision: string };

/** The reads a review operation makes, in the caller's transaction or read snapshot. */
export type ModelReviewReads = ProjectReads & {
  readonly documents: DocumentReadStore;
  readonly issue: (
    reference: string,
  ) => Query<ReviewIssue | undefined, ReturnType<typeof problem<404>>>;
  readonly requirements: (projectId: string) => Query<StoredReviewRequirements>;
  readonly reviews: (issueId: string, filter: ReviewFilter) => Query<ReviewWithAuthor[]>;
  readonly approvedReviews: (
    issueId: string,
    kind: ReviewKindValue,
    evidence: ReviewEvidence,
  ) => Query<ReviewRow[]>;
};

/** The reads and writes that set a project's review requirements, in one write transaction. */
export type ProjectReviewStore = ModelReviewReads & {
  /** Locks the organisation's issue writes for the rest of the transaction. */
  readonly lockIssues: () => Query<void>;
  /** Sets the version to `next`, only while the stored version is `expected`. */
  readonly advanceProjectVersion: (
    projectId: string,
    expected: number,
    next: number,
  ) => Query<boolean>;
  readonly writeRequirements: (
    projectId: string,
    version: number,
    input: typeof ReviewRequirementsInput.Type,
  ) => Query<StoredReviewRequirements>;
};

/** The reads and writes that record a review, in one write transaction. */
export type IssueReviewStore = ModelReviewReads & {
  readonly lockIssues: () => Query<void>;
  readonly insertReview: (values: ReviewInsert) => Query<ReviewRow | undefined>;
  readonly touchIssue: (issueId: string) => Query<void>;
  readonly recordActivity: (activity: IssueActivity) => Query<void>;
};
