/**
 * The shapes the view reads from `subspace_show` and `subspace_answer_decision`. They mirror the
 * API's issue and decision contracts loosely: every field the view does not need is left out,
 * and the parser in `envelope.ts` checks only what the view relies on, so an older or newer API
 * still renders. These modules stay free of DOM types so `bun test` and the API's own type check
 * can load them.
 */

import type { AnswerChannel } from "../../decision-constants";
import type { Envelope as EnvelopeOf } from "../contract";

export type { Links, ShowQuery, ViewName, Viewer } from "../contract";

/** An envelope with the result each view draws, as `envelope.ts` checks it. */
export type Envelope = EnvelopeOf<{
  issue: Issue;
  queue: Page<Issue>;
  issues: Page<Issue>;
  decision: Decision;
  decisions: Page<Decision>;
}>;

export type Page<Item> = { items: Item[]; nextCursor: string | null };

export type AgentInfo = {
  rank?: string | null;
  fleet?: string | null;
  ship?: string | null;
  /** Not in the current contract; shown when a later API adds it. */
  model?: string | null;
};

export type Person = {
  userId?: string;
  displayName: string;
  username?: string | null;
  kind?: "human" | "agent";
  isFormerMember?: boolean;
  agent?: AgentInfo | null;
};

export type Label = { id?: string; name: string; color?: string; state?: string };

export type StateSummary = { id?: string; type: string; name: string };

export type PullRequestSummary = {
  total: number;
  open: number;
  closed: number;
  merged: number;
  closingPending?: number;
  checksState?: string | null;
  lastObservedAt?: string;
};

export type ApprovalItem = {
  documentReference?: string;
  documentType?: string;
  title?: string;
  revision?: number;
  status: string;
  decisionReference?: string | null;
};

export type IssueReference = {
  id?: string;
  identifier: string;
  title: string;
  state?: StateSummary;
};

export type Issue = {
  id?: string;
  identifier: string;
  title: string;
  type?: "issue" | "tracker";
  summary?: string | null;
  description?: string | null;
  projectKey?: string;
  state?: StateSummary;
  assignee?: Person | null;
  owner?: Person | null;
  priority?: number;
  estimate?: number | null;
  dueDate?: string | null;
  labels?: Label[];
  blocked?: boolean;
  archivedAt?: string | null;
  updatedAt?: string;
  lastActivityAt?: string;
  cycle?: { number: number; state?: string } | null;
  relayedCrew?: { name: string; model: string } | null;
  pullRequestSummary?: PullRequestSummary | null;
  progress?: { total: number; done: number } | null;
  todoCounts?: { total: number; done: number };
  commentCount?: number;
  parent?: IssueReference | null;
  humanApproval?: { items: ApprovalItem[]; allMet?: boolean } | null;
};

export type DecisionOption = {
  id: string;
  label: string;
  description?: string;
  notes?: "optional" | "required";
};

export type ApprovalTarget = {
  issueId?: string;
  documentId?: string;
  documentRevision: number;
  documentReference?: string;
  revisionNotes?: string;
};

export type DecisionChoices = {
  options: DecisionOption[];
  recommendedOptionId: string;
  designApproval?: ApprovalTarget;
  documentApproval?: ApprovalTarget;
};

export type DecisionMember = {
  userId?: string;
  displayName: string;
  kind?: "human" | "agent";
};

export type DecisionSummary = { id?: string; identifier: string; title: string; status?: string };

/** A reviewer rule's progress on a design or document approval, as the API returns it. */
export type ApprovalProgress = {
  mode?: "any" | "all";
  approvers?: string[];
  approvedBy?: string[];
  /** The rule the votes count under. An answer names it, so a changed rule refuses the vote. */
  ruleVersion?: string;
};

/**
 * How an answer reached the decision, as the MCP decision reads return the API's
 * `DecisionAnswerProvenance`: without the evidence reference and excerpt, which can quote the
 * person's private comment.
 */
export type AnswerProvenance = {
  /** An answer channel, or another that a later API adds: `isAnswerChannel` tells them apart. */
  channel?: AnswerChannel | string | null;
  agentModel?: string | null;
  evidenceKind?: string | null;
};

export type Decision = {
  id: string;
  identifier: string;
  title: string;
  status: string;
  version: number;
  canAnswer?: boolean;
  hasChoices?: boolean;
  assigneeId?: string | null;
  assignee?: DecisionMember | null;
  requiredApprover?: DecisionMember | null;
  requiredApprovers?: DecisionMember[];
  primaryIssueId?: string | null;
  projectKey?: string;
  project?: { name: string };
  decidedOn?: string;
  /** When the proposal was answered. Null, or left out, when `decidedOn` is the day it was made. */
  answeredAt?: string | null;
  updatedAt?: string;
  issues?: { items: IssueReference[]; count: number };
  madeByType?: "human" | "agent";
  madeByAgentName?: string | null;
  madeByAgentRank?: string | null;
  madeByAgentModel?: string | null;
  madeBy?: DecisionMember | null;
  recordedBy?: DecisionMember | null;
  supersededBy?: DecisionSummary | null;
  // Detail-only fields.
  decision?: string;
  context?: string;
  why?: string;
  choices?: DecisionChoices | null;
  approvalProgress?: ApprovalProgress | null;
  selectedOptionId?: string | null;
  chatExpiresAt?: string | null;
  withdrawalReason?: string | null;
  answerProvenance?: AnswerProvenance | null;
};

/** A `tools/call` result as the host relays it. */
export type ToolResult = {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
};
