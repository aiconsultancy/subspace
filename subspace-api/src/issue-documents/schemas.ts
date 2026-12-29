import { Schema } from "effect";
import { DocumentText, DocumentTitle } from "../core-documents/schemas";
import { Version } from "../initiative-contract";
import { Model, Reasoning } from "../model-review-policy";
import { Person } from "../projects";
import { reviewVerdicts } from "../schema";
import {
  Line,
  NullableString,
  PageQuery,
  pageOf,
  Paragraph,
  Ref,
  Timestamp,
  Uuid,
} from "../validation";
import { SystemTypeId } from "./types";

const NoItems = Schema.Array(Schema.Never);
const Summary = Schema.Struct({
  id: Uuid,
  issueId: Uuid,
  /** The document's key, such as `NAV-DOC-4`. */
  reference: Ref,
  title: Line(200),
  /** Rises with every change, archiving included. */
  version: Version,
  systemTypeId: Uuid,
  systemTypeKey: Schema.String,
  systemTypeName: Schema.String,
  /** The organisation's document type, for a general document that has one. */
  customSubtypeId: Schema.NullOr(Uuid),
  customSubtypeKey: NullableString,
  customSubtypeName: NullableString,
  /** Free text, which names no document type. */
  subtype: NullableString,
  revisionId: Uuid,
  revisionNumber: Version,
  lastSavedBy: Person,
  lastSavedAt: Timestamp,
  createdAt: Timestamp,
  archived: Schema.Boolean,
}).annotate({ identifier: "IssueDocumentSummary" });
export const IssueDocument = Schema.Struct({
  ...Summary.fields,
  body: Schema.String,
  media: NoItems,
}).annotate({ identifier: "IssueDocument" });
export const SavedIssueDocument = Schema.Struct({
  document: IssueDocument,
  outcome: Schema.Literals(["created", "updated", "unchanged"]),
}).annotate({ identifier: "SavedIssueDocument" });
export const IssueDocumentList = pageOf(Summary);

const RevisionSummary = Schema.Struct({
  id: Uuid,
  issueId: Uuid,
  documentId: Uuid,
  number: Version,
  title: Line(200),
  note: NullableString,
  savedBy: Person,
  savedAt: Timestamp,
}).annotate({ identifier: "IssueDocumentRevisionSummary" });
export const IssueDocumentRevisionList = pageOf(RevisionSummary);
export const IssueDocumentRevision = Schema.Struct({
  ...RevisionSummary.fields,
  body: Schema.String,
  media: NoItems,
  currentDocumentVersion: Version,
  currentRevisionId: Uuid,
  currentRevisionNumber: Version,
}).annotate({ identifier: "IssueDocumentRevision" });

const Review = Schema.Struct({
  id: Uuid,
  revisionId: Uuid,
  revisionNumber: Version,
  verdict: Schema.Literals(reviewVerdicts),
  declaredModel: Model,
  reasoning: Schema.NullOr(Reasoning),
  note: NullableString,
  submittedBy: Person,
  submittedAt: Timestamp,
}).annotate({ identifier: "IssueDocumentReview" });
export const IssueDocumentReviewList = Schema.Struct({
  ...pageOf(Review).fields,
  totalCount: Schema.Int,
});

export const IssueDocumentQuery = Schema.Struct({
  ...PageQuery,
  q: Schema.optional(Schema.Trim.pipe(Schema.decodeTo(Paragraph(200)))),
  includeArchived: Schema.optional(Schema.Boolean),
  systemTypeId: Schema.optional(SystemTypeId),
  customSubtypeId: Schema.optional(Uuid),
});
export const IssueDocumentReviewQuery = Schema.Struct({
  ...PageQuery,
  revisionId: Schema.optional(Uuid),
});

const note = Schema.optionalKey(Schema.NullOr(Paragraph(2000)));
const customSubtypeId = Schema.optionalKey(Schema.NullOr(Uuid));
export const NewIssueDocument = Schema.Struct({
  title: DocumentTitle,
  body: DocumentText,
  systemTypeId: SystemTypeId,
  customSubtypeId,
  subtype: Schema.optionalKey(Schema.NullOr(Line(120))),
  note,
});
/** One change at a time: the text with its note, the type, or whether the document is archived. */
export const UpdateIssueDocument = Schema.Struct({
  version: Version,
  title: Schema.optionalKey(DocumentTitle),
  body: Schema.optionalKey(DocumentText),
  note,
  systemTypeId: Schema.optionalKey(SystemTypeId),
  customSubtypeId,
  archived: Schema.optionalKey(Schema.Boolean),
});
