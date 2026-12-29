/** Document limits and types from the API contract. */
import type {
  components,
  operations,
  paths,
} from "@/lib/api/generated/schema.d.ts";

/** The API counts UTF-16 code units in the Markdown source, as String.length does. */
export const documentContentLimit = 200_000;

/** The most levels a tree of pages can have. */
export const maxDocumentLevels = 5;

/** The API links or unlinks at most this many documents at once. */
export const documentLinkLimit = 50;

type Json<Operation extends keyof operations> = operations[Operation] extends {
  readonly responses: {
    readonly 200: {
      readonly content: { readonly "application/json": infer Body };
    };
  };
}
  ? Body
  : never;

/** What either tab of the documents catalogue asks for. */
export type CataloguePageQuery = NonNullable<
  operations["documents.projectIssues"]["parameters"]["query"]
>;

/** One project or initiative document in a list, without its text. */
export type DocumentListItem = components["schemas"]["DocumentListItem"];

/** One found by a search, with the text around the match when that is in its text. */
export type DocumentSearchItem =
  components["schemas"]["DocumentSearchListItem"];

/** The project or initiative that decides who can read and edit a document. */
export type DocumentHome = DocumentListItem["home"];

export type DocumentListQuery = NonNullable<
  operations["coreDocuments.list"]["parameters"]["query"]
>;

/** What `POST /documents` takes. */
export type NewDocument =
  operations["coreDocuments.create"]["requestBody"]["content"]["application/json"];

/** One template in a list, without its text. */
export type DocumentTemplateSummary =
  components["schemas"]["DocumentTemplateSummary"];

/** `GET /document-templates/{templateId}`, with its Markdown. */
export type DocumentTemplate = components["schemas"]["DocumentTemplate"];

/** A place in a list: before or after another document, or at one of its ends. */
export type DocumentPosition = components["schemas"]["DocumentPosition"];

/** What `POST /document-templates` takes. */
export type NewTemplate =
  operations["coreDocuments.createTemplate"]["requestBody"]["content"]["application/json"];

/** What `PUT /document-templates/{templateId}` takes: all of its text. */
export type SaveTemplate =
  operations["coreDocuments.editTemplate"]["requestBody"]["content"]["application/json"];

/** What `PUT /documents/{reference}/parent` takes. */
export type DocumentMove =
  operations["coreDocuments.setParent"]["requestBody"]["content"]["application/json"];

/** What becomes of a page's child pages when it is archived. */
export type ArchivedChildren = NonNullable<
  NonNullable<
    operations["documents.archive"]["parameters"]["query"]
  >["children"]
>;

/** The project or issue whose linked documents are read or changed. */
export type LinkTarget =
  operations["coreDocuments.references"]["parameters"]["path"];

export type LinkChange =
  operations["coreDocuments.addReferences"]["requestBody"]["content"]["application/json"];

/** One project or issue that links to a document. */
export type DocumentUse =
  components["schemas"]["DocumentUses"]["items"][number];

/** The parts of a project's list rows the app shows. */
export type ProjectDocumentSummary = Pick<
  DocumentListItem,
  | "id"
  | "title"
  | "documentType"
  | "revisionNumber"
  | "archivedAt"
  | "home"
  | "parentId"
>;

/** `GET /documents/{id}` for a project document, with its Markdown. */
export type ProjectDocument = components["schemas"]["CoreDocument"];

/**
 * Where a document is read: an issue's at its own address, any other in the
 * project named, or on its own when that is null.
 */
export type DocumentPlace =
  | { readonly kind: "issue"; readonly document: IssueDocument }
  | {
      readonly kind: "shared";
      readonly document: ProjectDocument;
      readonly projectId: string | null;
    };

/** One issue document in a project catalogue page. */
export type ProjectIssueDocumentSummary =
  Json<"documents.projectIssues">["items"][number];

/** `GET /documents/{reference}`: an issue document at its latest revision. */
export type IssueDocument = Exclude<
  Json<"documents.document">,
  { readonly lastSavedAt: string }
>;

/** One entry of `GET /documents/{reference}/revisions`, for an issue document. */
export type DocumentRevision = Exclude<
  Json<"documents.revisions">["items"][number],
  { readonly savedAt: string }
>;

/** `GET /documents/{reference}/revisions/{number}`, with its Markdown. */
export type DocumentRevisionDetail = Exclude<
  Json<"documents.revision">,
  { readonly savedAt: string }
>;

/** `GET /documents/{reference}/review-status`. */
export type DocumentReviewStatus = Json<"reviews.documentStatus">;

/** One required review of a revision. */
export type ReviewRequirement = DocumentReviewStatus["requirements"][number];

/** Approval for a selected revision under current project settings. */
export type RevisionApprovalStatus = Json<"documents.revisionApprovalStatus">;

/** `GET /issues/{reference}/human-approval-status`. */
export type HumanApprovalStatus = Json<"issues.humanApprovalStatus">;

export type HumanApprovalItem = HumanApprovalStatus["items"][number];

/** `GET /issues/{reference}`: the parts of the document's issue the page shows. */
export type DocumentIssue = Pick<
  Json<"issues.issue">,
  "id" | "identifier" | "projectKey" | "title" | "state"
>;

/** One entry of `GET /documents/{id}/revisions`, for a project document. */
export type ProjectRevision = components["schemas"]["DocumentRevisionSummary"];

/** `GET /documents/{id}/revisions/{number}`, with its Markdown. */
export type ProjectRevisionDetail =
  components["schemas"]["CoreDocumentRevision"];

export type RevisionApprovalEvidence =
  Json<"documents.revisionApprovalEvidence">["items"][number];

export type DraftTarget =
  operations["documentDrafts.readDraft"]["parameters"]["path"];

export type DraftState = Json<"documentDrafts.readDraft">;

export type SaveDraft =
  operations["documentDrafts.saveDraft"]["requestBody"]["content"]["application/json"];

export type DraftWrite =
  | { readonly action: "save"; readonly body: SaveDraft }
  | {
      readonly action: "publish" | "discard";
      readonly body: operations["documentDrafts.publishDraft"]["requestBody"]["content"]["application/json"];
    };

export type ReviewState = components["schemas"]["DocumentReviewState"];

export type ReviewDraft = NonNullable<ReviewState["draft"]>;

export type ReviewPolicy = ReviewState["policy"];

type JsonBody<
  Operation extends {
    requestBody: { content: { "application/json": unknown } };
  },
> = Operation["requestBody"]["content"]["application/json"];

export type SetReviewPolicy = JsonBody<
  paths["/api/v1/document-review-policies/{homeKind}/{homeId}"]["put"]
>;

export type SaveReviewDraft = JsonBody<
  paths["/api/v1/documents/{reference}/drafts"]["post"]
>;

export type RequestReview = JsonBody<
  paths["/api/v1/documents/{reference}/review-requests"]["post"]
>;

export type DecideReview = JsonBody<
  paths["/api/v1/documents/{reference}/review-requests/verdicts"]["post"]
>;
