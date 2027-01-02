import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import {
  CodeReviews,
  Model,
  Reasoning,
  ReviewRequirement as Requirement,
  ReviewRequirements as Kinds,
  ReviewRequirementsInput,
} from "./model-review-policy";
import { ReviewKind } from "./documents";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { Person } from "./projects";
import { reviewVerdicts } from "./schema";
import type { ModelReviewReads, ProjectReviewStore } from "./stores/model-reviews/contract";
import {
  issueReviewStorePostgres,
  modelReviewReadsPostgres,
  projectReviewStorePostgres,
} from "./stores/model-reviews/postgres";
import {
  documentReviewStatusWith,
  getCodeReviewsWith,
  getRequirementsWith,
  issueReviewStatusWith,
  listReviewsWith,
  recordReviewWith,
  setCodeReviewsWith,
  setRequirementsWith,
} from "./stores/model-reviews/policy";
import {
  modelReviewReadsSqlite,
  projectReviewStoreSqlite,
  recordReviewSqlite,
} from "./stores/model-reviews/sqlite";
import {
  Line,
  NullableString,
  PageQuery,
  pageOf,
  Paragraph,
  Ref,
  Timestamp,
  Uuid,
} from "./validation";

const Verdict = Schema.Literals(reviewVerdicts);
export const RequirementsInput = Schema.Struct({
  version: Version,
  kinds: ReviewRequirementsInput,
});
export const CodeReviewsInput = Schema.Struct({ version: Version, reviews: CodeReviews });
const ProjectCodeReviews = Schema.Struct({
  project: Ref,
  version: Version,
  reviews: CodeReviews,
});
const ProjectRequirements = Schema.Struct({ project: Ref, version: Version, kinds: Kinds });
const target = {
  kind: Schema.optional(ReviewKind),
  revision: Schema.optional(Line(120)),
  document: Schema.optional(Ref),
  documentRevision: Schema.optional(Version),
};
export const ListReviewQuery = Schema.Struct({ ...PageQuery, ...target });
export const RecordReview = Schema.Struct({
  ...target,
  model: Model,
  reasoning: Schema.optional(Schema.NullOr(Reasoning)),
  verdict: Verdict,
  subject: Schema.optional(Line(200)),
  notes: Schema.optional(Schema.NullOr(Paragraph(10_000))),
});
export const IssueReviewStatus = Schema.Struct({
  kind: ReviewKind,
  subject: Line(200),
  revision: Line(120),
});
const ReviewStatus = Schema.Struct({
  kind: ReviewKind,
  revision: Schema.String,
  requirements: Schema.Array(
    Schema.Struct({
      ...Requirement.fields,
      status: Schema.Literals(["met", "missing"]),
      reviewId: Schema.NullOr(Uuid),
    }),
  ),
  allMet: Schema.Boolean,
  documentId: Schema.NullOr(Uuid),
  documentRevision: Schema.NullOr(Version),
  subject: NullableString,
});
const Review = Schema.Struct({
  id: Uuid,
  kind: ReviewKind,
  model: Model,
  reasoning: Schema.NullOr(Reasoning),
  verdict: Verdict,
  subject: NullableString,
  revision: NullableString,
  documentId: Schema.NullOr(Uuid),
  documentRevision: Schema.NullOr(Version),
  notes: NullableString,
  recordedBy: Person,
  createdAt: Timestamp,
});

/** Runs the review reads of one caller. */
export function withReviewReads<A, E, R>(
  member: Member,
  use: (store: ModelReviewReads) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) => use(modelReviewReadsPostgres(db, member)),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(db.transaction((tx) => use(modelReviewReadsSqlite(tx, member)))),
  });
}

export function getRequirements(member: Member, reference: string) {
  return withReviewReads(member, (store) => getRequirementsWith(store, member, reference));
}

/** Changes one project's review settings in a transaction. */
function withReviewSettings<A, E>(
  member: Member,
  change: (store: ProjectReviewStore) => Effect.Effect<A, E>,
) {
  return onBackend({
    postgres: (db) => db.transaction((tx) => change(projectReviewStorePostgres(tx, member))),
    sqlite: ({ db }) => db.transaction((tx) => change(projectReviewStoreSqlite(tx, member))),
  });
}

export function setRequirements(
  member: Member,
  reference: string,
  input: typeof RequirementsInput.Type,
) {
  return withReviewSettings(member, (store) =>
    setRequirementsWith(store, member, reference, input),
  );
}

export function getCodeReviews(member: Member, reference: string) {
  return withReviewReads(member, (store) => getCodeReviewsWith(store, member, reference));
}

export function setCodeReviews(
  member: Member,
  reference: string,
  input: typeof CodeReviewsInput.Type,
) {
  return withReviewSettings(member, (store) => setCodeReviewsWith(store, member, reference, input));
}

export function listReviews(member: Member, reference: string, query: typeof ListReviewQuery.Type) {
  return withReviewReads(member, (store) => listReviewsWith(store, member, reference, query));
}

export function recordReview(member: Member, reference: string, input: typeof RecordReview.Type) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        recordReviewWith(issueReviewStorePostgres(tx, member), member, reference, input),
      ),
    sqlite: (activity) => recordReviewSqlite(activity, member, reference, input),
  });
}

export function issueReviewStatus(
  member: Member,
  reference: string,
  query: typeof IssueReviewStatus.Type,
) {
  return withReviewReads(member, (store) => issueReviewStatusWith(store, reference, query));
}

export function documentReviewStatus(member: Member, reference: string, requested?: number) {
  return withReviewReads(member, (store) => documentReviewStatusWith(store, reference, requested));
}

const params = { reference: Ref };
export const reviewGroup = HttpApiGroup.make("reviews")
  .add(
    HttpApiEndpoint.get("requirements", "/projects/:reference/review-requirements", {
      params,
      success: ProjectRequirements,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setRequirements", "/projects/:reference/review-requirements", {
      params,
      payload: RequirementsInput,
      success: ProjectRequirements,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("codeReviews", "/projects/:reference/code-reviews", {
      params,
      success: ProjectCodeReviews,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setCodeReviews", "/projects/:reference/code-reviews", {
      params,
      payload: CodeReviewsInput,
      success: ProjectCodeReviews,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("reviews", "/issues/:reference/reviews", {
      params,
      query: ListReviewQuery,
      success: pageOf(Review),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("review", "/issues/:reference/reviews", {
      params,
      payload: RecordReview,
      success: Review.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("issueStatus", "/issues/:reference/review-status", {
      params,
      query: IssueReviewStatus,
      success: ReviewStatus,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("documentStatus", "/documents/:reference/review-status", {
      params,
      query: { revision: Schema.optional(Version) },
      success: ReviewStatus,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const reviewHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof reviewGroup>,
) =>
  handlers
    .handle("requirements", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => getRequirements(member, params.reference)),
      ),
    )
    .handle("setRequirements", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setRequirements(member, params.reference, payload),
        ),
      ),
    )
    .handle("codeReviews", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getCodeReviews(member, params.reference))),
    )
    .handle("setCodeReviews", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          setCodeReviews(member, params.reference, payload),
        ),
      ),
    )
    .handle("reviews", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listReviews(member, params.reference, query)),
      ),
    )
    .handle("review", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => recordReview(member, params.reference, payload)),
      ),
    )
    .handle("issueStatus", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          issueReviewStatus(member, params.reference, query),
        ),
      ),
    )
    .handle("documentStatus", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          documentReviewStatus(member, params.reference, query.revision),
        ),
      ),
    );
