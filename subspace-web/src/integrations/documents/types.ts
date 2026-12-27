/** Document limits and types from the API contract. */
import type { operations } from "@/lib/api/generated/schema.d.ts";

/** The API counts UTF-16 code units in the Markdown source, as String.length does. */
export const documentContentLimit = 200_000;

type Json<Operation extends keyof operations> = operations[Operation] extends {
  readonly responses: {
    readonly 200: {
      readonly content: { readonly "application/json": infer Body };
    };
  };
}
  ? Body
  : never;

/** `GET /projects/{project}/documents`. */
export type ProjectDocumentPage = Json<"projectDocuments.list">;

export type CataloguePageQuery = NonNullable<
  operations["projectDocuments.list"]["parameters"]["query"]
>;

/** One project document in the list (no content). */
export type ProjectDocumentSummary = ProjectDocumentPage["items"][number];

/** `GET /projects/{project}/documents/{documentId}`, with its Markdown. */
export type ProjectDocument = Json<"projectDocuments.read">;

/** One issue document in a project catalogue page. */
export type ProjectIssueDocumentSummary =
  Json<"documents.projectIssues">["items"][number];

/** `GET /documents/{reference}`: an issue document at its latest revision. */
export type IssueDocument = Extract<
  Json<"documents.document">,
  { readonly reference: string }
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

export type ProjectRevision =
  Json<"projectDocuments.revisions">["items"][number];

export type ProjectRevisionDetail = Json<"projectDocuments.revision">;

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
