/**
 * Issue types, picked from the generated API schema as the API client
 * returns them (the client leaves out fields that are always null).
 */
import type { MethodResponse } from "openapi-fetch";
import type { ApiClient } from "@/lib/api/client.ts";
import type {
  components,
  operations,
  paths,
} from "@/lib/api/generated/schema.d.ts";

type Client = ApiClient["client"];

type GetPath = {
  [Path in keyof paths]: paths[Path]["get"] extends undefined ? never : Path;
}[keyof paths];

type Get<Path extends GetPath> = MethodResponse<Client, "get", Path>;

/** One row of `GET /issues`. */
export type IssueSummary = Get<"/api/v1/issues">["items"][number];

/**
 * `GET /issues/{reference}`, with the first page of relations and the
 * signed-in person's `subscription`.
 */
export type IssueDetail = Get<"/api/v1/issues/{reference}">;

/** One relation, in the detail's first page or `GET /issues/{reference}/relations`. */
export type IssueRelation =
  Get<"/api/v1/issues/{reference}/relations">["items"][number];

export type RelationKind = IssueRelation["kind"];

export type IssueType = IssueSummary["type"];

export type StateSummary = IssueSummary["state"];

/** A person as issues, comments and activity name them. */
export type Person = NonNullable<IssueSummary["owner"]>;

export type Label = Get<"/api/v1/labels">["items"][number];

/** A project's workflow state. */
export type WorkflowState =
  Get<"/api/v1/projects/{reference}/workflow-states">["items"][number];

export type Comment =
  Get<"/api/v1/issues/{reference}/comments/{root}/replies">["items"][number];

/** A root as the comments list sends it, with its first replies when asked. */
export type RootComment =
  Get<"/api/v1/issues/{reference}/comments">["items"][number];

export type ActivityPage = Get<"/api/v1/issues/{reference}/activity">;

export type ActivityEntry = ActivityPage["items"][number];

export type IssueTodo = IssueDetail["todos"][number];

export type TodoChange = Omit<
  operations["todos.editTodo"]["requestBody"]["content"]["application/json"],
  "version"
>;

export type IssueDesign =
  Get<"/api/v1/issues/{reference}/documents">["items"][number];

export type Attachment =
  Get<"/api/v1/issues/{reference}/attachments">["items"][number];

export type IssueEvidence = components["schemas"]["IssueEvidence"];

export type IssueEvidenceImage = components["schemas"]["IssueEvidenceImage"];

export type EvidenceMediaSnapshot = Pick<
  IssueEvidence,
  "media" | "mediaRevision"
>;

export type EvidenceIssue = Pick<IssueDetail, "id" | "identifier">;

export type IssuePullRequest = components["schemas"]["IssuePullRequest"];

type AddEvidenceBody =
  operations["issueEvidence.addIssueEvidence"]["requestBody"]["content"]["application/json"];

export type AddIssueEvidence = AddEvidenceBody & {
  idempotencyKey: NonNullable<AddEvidenceBody["idempotencyKey"]>;
};

export type EditIssueEvidence =
  operations["issueEvidence.editIssueEvidence"]["requestBody"]["content"]["application/json"];

/**
 * Where a file is sent: an issue's attachments, an evidence entry, or a
 * project's own attachments (`key` is then the project key).
 */
export type IssueUploadTarget =
  | { readonly key: string; readonly kind: "attachment" }
  | { readonly key: string; readonly kind: "project" }
  | {
      readonly key: string;
      readonly kind: "evidence";
      readonly evidenceId: string;
    };

/** The query of `GET /issues`, writable for building. */
export type IssueQuery = NonNullable<
  operations["issues.issues"]["parameters"]["query"]
>;

/** The query of `GET /issues/groups`. */
export type IssueGroupsQuery = NonNullable<
  operations["issues.groups"]["parameters"]["query"]
>;

export type CreateIssueBody = NonNullable<
  operations["issues.createIssue"]["requestBody"]
>["content"]["application/json"];

export type EditIssueBody = NonNullable<
  operations["issues.editIssue"]["requestBody"]
>["content"]["application/json"];

export type MoveIssueBody =
  operations["issues.moveIssue"]["requestBody"]["content"]["application/json"];

/** The fields of an edit, without the version. */
export type IssueChange = Omit<EditIssueBody, "version">;

export type EstimateScale = components["schemas"]["Project"]["estimateScale"];

export interface Thread {
  readonly root: Comment;
  readonly replies: readonly Comment[];
  readonly nextReplyCursor: string | null;
}
