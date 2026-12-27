/** Types for resolving keys to tiles, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";
import type { StateType } from "@/lib/format/statuses.ts";
import type { RefKind } from "@/lib/refs/ref-pattern.ts";

/** What a tile reads of `GET /api/v1/issues/{reference}`. */
export type IssueDetail = Pick<
  operations["issues.issue"]["responses"][200]["content"]["application/json"],
  | "archivedAt"
  | "assignee"
  | "identifier"
  | "lastActivityAt"
  | "owner"
  | "parent"
  | "progress"
  | "state"
  | "summary"
  | "title"
  | "type"
>;

/** `GET /api/v1/decisions/{id}`. */
export type DecisionDetail =
  operations["decisions.decision"]["responses"][200]["content"]["application/json"];

/** `GET /api/v1/documents/{reference}`. */
export type IssueDocument =
  operations["documents.document"]["responses"][200]["content"]["application/json"];

export type PullRequestCard = components["schemas"]["PullRequestCard"];

/** Someone named on a card. */
export interface RefPerson {
  readonly name: string;
  readonly agent: boolean;
}

/** An issue key that resolved: what its tile and card show. */
export interface ResolvedIssue {
  readonly kind: "issue";
  readonly key: string;
  readonly title: string;
  readonly archived: boolean;
  readonly stateType: StateType;
  readonly stateName: string;
  readonly summary: string | null;
  readonly parent: { readonly key: string; readonly title: string } | null;
  /** Sub-issue counts of a tracker that has sub-issues, else null. */
  readonly tracker: { readonly done: number; readonly total: number } | null;
  readonly assignee: RefPerson | null;
  readonly owner: RefPerson | null;
  readonly activityAt: string;
}

/** A decision key that resolved. */
export interface ResolvedDecision {
  readonly kind: "decision";
  readonly key: string;
  readonly title: string;
  readonly status: string;
  readonly proposer: RefPerson | null;
  /** A calendar date, `yyyy-MM-dd`. */
  readonly decidedOn: string;
}

/** A document key that resolved. */
export interface ResolvedDocument {
  readonly kind: "document";
  readonly key: string;
  readonly title: string;
  /** `spec`, `requirements`, `design` or `general`. */
  readonly type: string;
  /** The latest revision. */
  readonly revision: number;
}

/** A pull request Subspace knows. */
export interface ResolvedPullRequest extends Pick<
  PullRequestCard,
  | "authorLogin"
  | "baseBranch"
  | "githubUpdatedAt"
  | "headBranch"
  | "isDraft"
  | "review"
  | "state"
  | "title"
> {
  readonly kind: "pullRequest";
  readonly key: string;
}

export type ResolvedRef =
  | ResolvedDecision
  | ResolvedDocument
  | ResolvedIssue
  | ResolvedPullRequest;

/** A key to resolve. */
export interface RefTarget {
  readonly kind: RefKind;
  readonly key: string;
}

/**
 * Looks a key up for the reader: the tile's data, or null when the key does
 * not exist or the reader cannot open it. It may also throw; a key that
 * fails to load stays plain text either way.
 */
export type RefResolver = (target: RefTarget) => Promise<ResolvedRef | null>;
