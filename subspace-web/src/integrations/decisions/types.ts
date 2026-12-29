/** Decision types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** A decision as `GET /decisions` lists it. */
export type Decision = components["schemas"]["Decision"];

/** A decision with its text, choices and outcome (`GET /decisions/{id}`). */
export type DecisionDetail = components["schemas"]["DecisionDetail"];

export type DecisionCounts = components["schemas"]["DecisionCounts"];

export type DecisionStatus = Decision["status"];

/** Where a person's decision was made: a Teams message, a meeting, an IRC message… */
export type EvidenceKind = NonNullable<Decision["evidenceKind"]>;

/** A person or agent named on a decision (maker, recorder, assignee). */
export type DecisionMember = Decision["recordedBy"];

export type LinkedIssue = Decision["issues"]["items"][number];

export type RelatedDecision = NonNullable<Decision["supersedes"]>;

export type DecisionChoices = NonNullable<DecisionDetail["choices"]>;

export type DecisionOption = DecisionChoices["options"][number];

export type ApprovalTarget = NonNullable<DecisionChoices["designApproval"]>;

/** The chat message that answered a decision: an IRC or a Slack message. */
export type ChatAnswerSource = NonNullable<DecisionDetail["chatAnswerSource"]>;

/** An approval's reviewer rule (any or all of its approvers) and the votes so far. */
export type ApprovalProgress = NonNullable<DecisionDetail["approvalProgress"]>;

export type DecisionPage =
  operations["decisions.decisions"]["responses"][200]["content"]["application/json"];

/** The query of `GET /decisions`, writable for building. */
export type DecisionQuery = NonNullable<
  operations["decisions.decisions"]["parameters"]["query"]
>;

export type RevisionPage =
  operations["decisions.listRevisions"]["responses"][200]["content"]["application/json"];

/** One saved revision of a decision, oldest first as the API lists them. */
export type DecisionRevision = RevisionPage["items"][number];

/** `POST /decisions`. */
export type LogDecisionBody = NonNullable<
  operations["decisions.logDecision"]["requestBody"]
>["content"]["application/json"];

/** `PUT /decisions/{id}`. */
export type UpdateDecisionBody = NonNullable<
  operations["decisions.updateDecision"]["requestBody"]
>["content"]["application/json"];

/** `PUT /decisions/{id}/status`: answer, reject or withdraw. */
export type DecisionStatusBody = NonNullable<
  operations["decisions.changeStatus"]["requestBody"]
>["content"]["application/json"];

/** Replace or reopen a recorded answer with a reason. */
export type ChangeAnswerBody = NonNullable<
  operations["decisions.changeAnswer"]["requestBody"]
>["content"]["application/json"];

export type IssueDetail = components["schemas"]["IssueDetail"];

/** The decisions log's filters, as the list and counts send them. */
export interface DecisionFilters {
  /** Null for every status. */
  readonly status: DecisionStatus | null;
  /** A project key, upper case, or null for every project. */
  readonly project: string | null;
  readonly projectIds?: string[];
  readonly maker: Decision["madeByType"] | null;
  readonly assignedToMe: boolean;
  readonly assigneeId: string | null;
  /** Search text, trimmed; empty for none. */
  readonly q: string;
}
