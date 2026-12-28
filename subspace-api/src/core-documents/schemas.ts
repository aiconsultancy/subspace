import { Schema, SchemaGetter } from "effect";
import { Version } from "../initiative-contract";
import { IssueSubscriptionState } from "../issue-contract";
import { TypeSummary } from "../project-documents/types";
import { Person } from "../projects";
import {
  DocumentContent,
  Line,
  PageQuery,
  pageOf,
  Paragraph,
  siblingPositionSchema,
  Timestamp,
  unixLines,
  Uuid,
} from "../validation";

export const DocumentTitle = Schema.Trim.pipe(Schema.decodeTo(Line(200)));
/** Text with one kind of line ending, whatever the client sent. */
export const DocumentText = Schema.String.pipe(
  Schema.decodeTo(DocumentContent, {
    decode: SchemaGetter.transform(unixLines),
    encode: SchemaGetter.passthrough(),
  }),
);
const Count = Schema.Int;
const NoItems = Schema.Array(Schema.Never);

const Home = Schema.Struct({
  kind: Schema.Literals(["project", "initiative"]),
  id: Uuid,
  name: Schema.String,
});
export const ReferenceKind = Schema.Literals(["project", "issue"]);
const ReferenceTarget = Schema.Struct({ kind: ReferenceKind, id: Uuid });
const Use = Schema.Struct({
  target: ReferenceTarget,
  label: Schema.String,
  archived: Schema.Boolean,
  project: Schema.NullOr(Schema.Struct({ id: Uuid, name: Schema.String })),
});
export const Uses = Schema.Struct({
  ...pageOf(Use).fields,
  totalCount: Count,
}).annotate({ identifier: "DocumentUses" });
const Summary = {
  id: Uuid,
  title: Line(200),
  version: Version,
  revisionNumber: Version,
  lastSavedAt: Timestamp,
  /** Null for a revision from before revisions recorded their author. */
  lastSavedBy: Schema.NullOr(Person),
  archivedAt: Schema.NullOr(Timestamp),
  documentType: Schema.NullOr(TypeSummary),
  /** Null for a document from before documents had homes, until someone moves it. */
  home: Schema.NullOr(Home),
  parentId: Schema.NullOr(Uuid),
  childCount: Count,
};
export const CoreDocument = Schema.Struct({
  ...Summary,
  orgId: Uuid,
  content: Schema.String,
  createdAt: Timestamp,
  createdBy: Person,
  archivedBy: Schema.NullOr(Person),
  path: Schema.Array(Schema.Struct({ id: Uuid, title: Line(200) })),
  mentions: NoItems,
  media: NoItems,
  /** Whether the caller follows the document. */
  subscription: IssueSubscriptionState,
}).annotate({ identifier: "CoreDocument" });
export const SavedDocument = Schema.Struct({
  document: CoreDocument,
  outcome: Schema.Literals(["created", "updated", "unchanged"]),
  mentionOutcome: Schema.Struct({ notified: NoItems, notNotified: NoItems }),
}).annotate({ identifier: "SavedDocument" });
const ListItem = Schema.Struct({ ...Summary, usedIn: Uses }).annotate({
  identifier: "DocumentListItem",
});
export const CoreDocumentList = Schema.Struct({ ...pageOf(ListItem).fields, totalCount: Count });
const SearchListItem = Schema.Struct({
  ...ListItem.fields,
  snippet: Schema.NullOr(Schema.String),
}).annotate({ identifier: "DocumentSearchListItem" });
export const CoreDocumentSearchList = Schema.Struct({
  ...pageOf(SearchListItem).fields,
  totalCount: Count,
});

const RevisionSummary = Schema.Struct({
  id: Uuid,
  number: Version,
  savedAt: Timestamp,
  savedBy: Schema.NullOr(Person),
  isCurrent: Schema.Boolean,
  restoredFromRevisionId: Schema.NullOr(Uuid),
  restoredFromRevisionNumber: Schema.NullOr(Version),
}).annotate({ identifier: "DocumentRevisionSummary" });
export const CoreRevisionList = pageOf(RevisionSummary);
export const CoreRevision = Schema.Struct({
  ...RevisionSummary.fields,
  title: Line(200),
  content: Schema.String,
  mentions: NoItems,
  media: NoItems,
  documentId: Uuid,
  documentVersion: Version,
  currentRevisionNumber: Version,
  isArchived: Schema.Boolean,
  olderRevisionId: Schema.NullOr(Uuid),
  newerRevisionId: Schema.NullOr(Uuid),
}).annotate({ identifier: "CoreDocumentRevision" });

const Sorted = {
  sort: Schema.optional(Schema.Literals(["updatedAt", "title"])),
  direction: Schema.optional(Schema.Literals(["asc", "desc"])),
};
export const CoreDocumentQuery = Schema.Struct({
  ...PageQuery,
  direction: Sorted.direction,
  sort: Schema.optional(Schema.Literals(["updatedAt", "title", "position"])),
  parentId: Schema.optional(Schema.Union([Uuid, Schema.Literal("none")])),
  q: Schema.optional(Schema.Trim.pipe(Schema.decodeTo(Line(200)))),
  updatedBy: Schema.optional(Uuid),
  includeArchived: Schema.optional(Schema.Boolean),
  homeKind: Schema.optional(Home.fields.kind),
  homeId: Schema.optional(Uuid),
});

const NewHome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), projectId: Uuid }),
  Schema.Struct({ kind: Schema.Literal("initiative"), initiativeId: Uuid }),
]);
const documentTypeId = Schema.optionalKey(Schema.NullOr(Uuid));
export const NewCoreDocument = Schema.Struct({
  title: DocumentTitle,
  content: Schema.optionalKey(Schema.NullOr(DocumentText)),
  documentTypeId,
  home: Schema.optionalKey(NewHome),
  parentId: Schema.optionalKey(Uuid),
  templateId: Schema.optionalKey(Uuid),
  /** The host to link to and its version. Only a project can also supply the home. */
  referenceContext: Schema.optionalKey(
    Schema.Struct({ target: ReferenceTarget, version: Version }),
  ),
});
/**
 * A full replacement of the title and text. A missing type keeps the current one; null clears it.
 * The version comes first, so that a body without one is refused for that (see fields.ts).
 */
export const SaveDocument = Schema.Struct({
  version: Version,
  title: DocumentTitle,
  content: DocumentText,
  documentTypeId,
});
export const RestoreRevision = Schema.Struct({ version: Version });
export const MoveDocument = Schema.Struct({ home: NewHome, version: Version });
export const DocumentPosition = siblingPositionSchema(Uuid).annotate({
  identifier: "DocumentPosition",
});
export const SetDocumentParent = Schema.Struct({
  version: Version,
  parentId: Schema.NullOr(Uuid),
  position: Schema.optionalKey(DocumentPosition),
});
export const SetFavourite = Schema.Struct({ position: Schema.optionalKey(DocumentPosition) });
export const ArchiveDocumentQuery = Schema.Struct({
  children: Schema.optional(Schema.Literals(["archive", "moveUp"])),
});

export const ReferenceQuery = Schema.Struct({
  ...PageQuery,
  ...Sorted,
  /** Searches titles and the current text, as in CoreDocumentQuery. It wins over `query`. */
  q: CoreDocumentQuery.fields.q,
  query: Schema.optional(Schema.Trim.pipe(Schema.decodeTo(Paragraph(200)))),
});
export const CandidateQuery = Schema.Struct({
  ...ReferenceQuery.fields,
  group: Schema.optional(Schema.Literals(["available", "attached"])),
});
const Host = { orgId: Uuid, target: ReferenceTarget, version: Version };
const referencePage = <T extends Schema.Constraint>(item: T) =>
  Schema.Struct({
    ...Host,
    canChangeReferences: Schema.Boolean,
    ...pageOf(item).fields,
    totalCount: Count,
  });
export const ReferencePage = referencePage(ListItem);
export const CandidatePage = referencePage(
  Schema.Struct({ ...ListItem.fields, alreadyAttached: Schema.Boolean }),
);
export const ReferenceChange = Schema.Struct({
  ...Host,
  outcome: Schema.Literals(["updated", "unchanged"]),
});
