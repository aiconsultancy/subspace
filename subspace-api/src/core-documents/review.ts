import { Schema } from "effect";
import { Version } from "../initiative-contract";
import { Paragraph, passageContextLength, Uuid } from "../validation";
import { DocumentText, DocumentTitle } from "./schemas";

const Seen = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 }));
const Mode = Schema.Literals(["off", "home-managers", "named"]);
const ReviewerIds = Schema.Array(Uuid).check(Schema.isMaxLength(100));

export const SetReviewPolicy = Schema.Struct({
  version: Seen,
  mode: Mode,
  reviewerIds: Schema.optionalKey(ReviewerIds),
});

export const ReviewPolicy = Schema.Struct({
  version: Seen,
  mode: Mode,
  reviewerIds: ReviewerIds,
  canManage: Schema.Boolean,
}).annotate({ identifier: "DocumentReviewPolicy" });

const Quote = Paragraph(10_000).check(
  Schema.isPattern(/\S/u),
  Schema.makeFilter((value) => value.isWellFormed(), { expected: "whole characters" }),
);
const Context = Paragraph(passageContextLength);
const Passage = Schema.Struct({
  quote: Schema.String,
  before: Schema.String,
  after: Schema.String,
});

export const ReviewDraft = Schema.Struct({
  number: Version,
  baseVersion: Version,
  baseRevisionNumber: Version,
  authorId: Uuid,
  title: Schema.String,
  content: Schema.String,
  status: Schema.Literals(["draft", "in-review", "changes-requested", "approved"]),
  requesterId: Schema.NullOr(Uuid),
  reviewerId: Schema.NullOr(Uuid),
  feedback: Schema.NullOr(Schema.String),
  passage: Schema.NullOr(Passage),
  publishedRevisionNumber: Schema.NullOr(Version),
}).annotate({ identifier: "DocumentReviewDraft" });

export const ReviewState = Schema.Struct({
  policy: ReviewPolicy,
  draft: Schema.NullOr(ReviewDraft),
  canEdit: Schema.Boolean,
  canReview: Schema.Boolean,
}).annotate({ identifier: "DocumentReviewState" });

const Base = { version: Version, draftNumber: Seen };
const absent = Schema.optionalKey(Schema.Never);
export const SaveReviewDraft = Schema.Union([
  Schema.Struct({
    ...Base,
    title: DocumentTitle,
    content: DocumentText,
    restoreFromRevisionId: absent,
  }),
  Schema.Struct({ ...Base, restoreFromRevisionId: Uuid, title: absent, content: absent }),
]);
export const RequestReview = Schema.Struct({ draftNumber: Version });
export const DecideReview = Schema.Struct({
  ...RequestReview.fields,
  decision: Schema.Literals(["approve", "request-changes"]),
  feedback: Schema.optionalKey(Paragraph(10_000)),
  passage: Schema.optionalKey(
    Schema.Struct({
      quote: Quote,
      before: Schema.optionalKey(Context),
      after: Schema.optionalKey(Context),
    }),
  ),
});
