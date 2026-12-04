import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { DecisionChoices } from "../../decision-choices";
import type { decisionStatuses } from "../../schema";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type DecisionStatus = (typeof decisionStatuses)[number];
export type DecisionChoicesValue = typeof DecisionChoices.Type;

export type ApprovalIssue = { readonly id: string; readonly projectId: string };

export type ApprovalProject = {
  readonly requiredHumanApprovalTypes: string[];
  readonly requireFrontendDesignApproval: boolean;
};

export type BuiltInApprovalType = "design" | "spec" | "requirements" | "general";

export type ApprovalScope = {
  builtIn: BuiltInApprovalType[];
  custom: string[];
  readonly frontend: boolean;
};

export type ApprovalDocument = {
  readonly id: string;
  readonly reference: string;
  readonly type: string;
  readonly documentTypeId: string | null;
  readonly revision: number;
  readonly title: string;
};

export type ApprovalDecision = {
  readonly reference: string;
  readonly status: DecisionStatus;
  readonly choices: DecisionChoicesValue | null;
  readonly option: string | null;
};

export type DesignEvidence = {
  readonly documentId: string;
  readonly revision: number;
  readonly content: string;
};

export type DesignOutcome = {
  readonly choices: DecisionChoicesValue | null;
  readonly status: DecisionStatus;
};

/** The reads a human approval check makes, in the caller's transaction or snapshot. */
export type HumanApprovalReads = {
  readonly documents: (issueId: string, scope: ApprovalScope) => Query<ApprovalDocument[]>;
  readonly decisions: (issue: ApprovalIssue) => Query<ApprovalDecision[]>;
  readonly issueLabelIds: (issueId: string) => Query<string[]>;
  readonly frontendLabel: (labelIds: string[]) => Query<boolean>;
  readonly designs: (issueId: string, lockEvidence: boolean) => Query<DesignEvidence[]>;
  readonly designOutcomes: (issue: ApprovalIssue) => Query<DesignOutcome[]>;
  readonly readyImage: (
    issueId: string,
    imageIds: string[],
    lockEvidence: boolean,
  ) => Query<boolean>;
  readonly readyIssues: (projectId: string) => Query<ApprovalIssue[]>;
};

/** The writes that clear readiness, each recorded in the caller's transaction. */
export type HumanApprovalStore = HumanApprovalReads & {
  readonly clearReadiness: (issueId: string) => Query<boolean>;
  readonly recordActivity: (
    issueId: string,
    kind: string,
    data: Record<string, unknown>,
  ) => Query<void>;
};
