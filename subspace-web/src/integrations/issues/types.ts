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

/** `GET /issues/{reference}`. It has no relations: read them separately. */
export type IssueDetail = Get<"/api/v1/issues/{reference}">;

/** One entry of `GET /issues/{reference}/relations`. */
export type IssueRelation =
  Get<"/api/v1/issues/{reference}/relations">["items"][number];

export type RelationKind = IssueRelation["kind"];

/** A parent or duplicate as the detail names it. */
export type IssueReference = NonNullable<IssueDetail["parent"]>;

export type IssueType = IssueSummary["type"];

export type StateSummary = IssueSummary["state"];

/** A person as issues, comments and activity name them. */
export type Person = NonNullable<IssueSummary["owner"]>;

export type Label = Get<"/api/v1/labels">["items"][number];

/** A project's workflow state. */
export type WorkflowState =
  Get<"/api/v1/projects/{reference}/workflow-states">["items"][number];

export type Milestone =
  Get<"/api/v1/projects/{reference}/milestones">["items"][number];

/** Someone who can be assigned in a project. */
export type UserChoice = Get<"/api/v1/users">["items"][number];

export type Comment =
  Get<"/api/v1/issues/{reference}/comments">["items"][number];

export type ActivityPage = Get<"/api/v1/issues/{reference}/activity">;

export type ActivityEntry = ActivityPage["items"][number];

export type IssueTodo = IssueDetail["todos"][number];

export type Attachment =
  Get<"/api/v1/issues/{reference}/attachments">["items"][number];

/** `GET /decisions/{id}`, read only to name a logged decision by its key. */
export type DecisionDetail = Get<"/api/v1/decisions/{id}">;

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

/** The fields of an edit, without the version. */
export type IssueChange = Omit<EditIssueBody, "version">;

export type EstimateScale = components["schemas"]["Project"]["estimateScale"];
