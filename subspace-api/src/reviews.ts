import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import {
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
import {
  type DocumentReviewsRequest,
  listDocumentReviewsWith,
} from "./stores/model-reviews/document-reviews";
import {
  issueReviewStorePostgres,
  modelReviewReadsPostgres,
  projectReviewStorePostgres,
} from "./stores/model-reviews/postgres";
import {
  documentReviewStatusWith,
  getRequirementsWith,
  issueReviewStatusWith,
  listReviewsWith,
  recordReviewWith,
  setRequirementsWith,
} from "./stores/model-reviews/policy";
import {
  documentReviewStatusSqlite,
  getRequirementsSqlite,
  issueReviewStatusSqlite,
  listDocumentReviewsSqlite,
  listReviewsSqlite,
  recordReviewSqlite,
  setRequirementsSqlite,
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

export function getRequirements(member: Member, reference: string) {
  return onBackend({
    postgres: (db) => getRequirementsWith(modelReviewReadsPostgres(db, member), member, reference),
    sqlite: ({ db }) => getRequirementsSqlite(db, member, reference),
  });
}

export function setRequirements(
  member: Member,
  reference: string,
  input: typeof RequirementsInput.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        setRequirementsWith(projectReviewStorePostgres(tx, member), member, reference, input),
      ),
    sqlite: ({ db }) => setRequirementsSqlite(db, member, reference, input),
  });
}

export function listReviews(member: Member, reference: string, query: typeof ListReviewQuery.Type) {
  return onBackend({
    postgres: (db) =>
      listReviewsWith(modelReviewReadsPostgres(db, member), member, reference, query),
    sqlite: ({ db }) => listReviewsSqlite(db, member, reference, query),
  });
}

export function listDocumentReviews(member: Member, ...request: DocumentReviewsRequest) {
  return onBackend({
    postgres: (db) =>
      listDocumentReviewsWith(modelReviewReadsPostgres(db, member), member, ...request),
    sqlite: ({ db }) => listDocumentReviewsSqlite(db, member, ...request),
  });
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
  return onBackend({
    postgres: (db) => issueReviewStatusWith(modelReviewReadsPostgres(db, member), reference, query),
    sqlite: ({ db }) => issueReviewStatusSqlite(db, member, reference, query),
  });
}

export function documentReviewStatus(member: Member, reference: string, requested?: number) {
  return onBackend({
    postgres: (db) =>
      documentReviewStatusWith(modelReviewReadsPostgres(db, member), reference, requested),
    sqlite: ({ db }) => documentReviewStatusSqlite(db, member, reference, requested),
  });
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
