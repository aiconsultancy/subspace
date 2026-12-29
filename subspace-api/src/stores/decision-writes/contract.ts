import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { problem } from "../../problems";
import type {
  decisionAnswerChanges,
  decisionRevisions,
  decisions,
  issues,
  projects,
} from "../../schema";
import type { AuditFields } from "../audit/contract";
import type { ApprovalReads } from "../decision-access/policy";
import type { DecisionDetailDto, DecisionDto, DecisionRecord } from "../decision-reads/contract";
import type { initiativeAuthorisation } from "../initiative-access/policy";
import type { CallerRecheck } from "../people/contract";
import type { NewDecision } from "../../decisions";

export type NewDecisionInput = typeof NewDecision.Type;

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;
type ProblemError = ReturnType<typeof problem>;

export type DecisionInsert = typeof decisions.$inferInsert;
export type DecisionUpdate = Partial<DecisionInsert>;
export type RevisionInsert = Omit<typeof decisionRevisions.$inferInsert, "organisationId">;
export type ProjectRow = typeof projects.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type ApprovalField = "designApproval" | "documentApproval";
export type ApprovalTarget = {
  readonly issueId: string;
  readonly documentId: string;
  readonly documentRevision: number;
};
export type EarlierApproval = {
  readonly field: ApprovalField;
  readonly documentId: string;
  readonly documentRevision: number;
};

/** A decision with the archive state of its project, as the caller's transaction reads them. */
export type DecisionState = {
  readonly decision: DecisionRecord;
  readonly project: Pick<
    ProjectRow,
    | "archivedAt"
    | "leadId"
    | "id"
    | "initiativeId"
    | "humanApprovalApprovers"
    | "humanApprovalRules"
    | "requiredHumanApprovalTypes"
  >;
};

/**
 * The reads and writes a decision change makes, on one backend's transaction. The caller's
 * transaction supplies the locks, snapshot and atomicity. SQLite stores the text comparison keys
 * and derives the decision outcome in the write paths. PostgreSQL's trigger records the outcome.
 */
export type DecisionWriteStore = {
  readonly lockIssues: () => Query<void>;
  readonly authorisation: ReturnType<typeof initiativeAuthorisation>;
  /** The caller's membership and key credential as they stand, read under the write lock. */
  readonly recheck: CallerRecheck;
  readonly approvals: ApprovalReads;
  readonly project: (reference: string) => Query<ProjectRow | undefined, ProblemError>;
  readonly decision: (
    reference: string,
    projectId?: string,
  ) => Query<DecisionState | undefined, ProblemError>;
  readonly detail: (reference: string) => Query<DecisionDetailDto, ProblemError>;
  readonly snapshot: (decisionId: string) => Query<DecisionDto, ProblemError>;
  readonly hasAssignmentRevision: (decisionId: string) => Query<boolean>;
  readonly linkedIssueIds: (decisionId: string) => Query<readonly string[], ProblemError>;
  readonly issue: (reference: string) => Query<IssueRow | undefined, ProblemError>;
  readonly humanMaker: (userId: string) => Query<{ readonly id: string } | undefined>;
  readonly subspaceComment: (
    commentId: string,
    authorId: string,
  ) => Query<{ readonly id: string } | undefined>;
  /** A proposal, accepted or rejected decision that already names this document revision. */
  readonly existingApproval: (
    projectId: string,
    field: ApprovalField,
    target: ApprovalTarget,
  ) => Query<{ readonly id: string } | undefined>;
  /** Proposed decisions that name the issues' approvals, optionally only those an older revision owns. */
  readonly pendingApprovals: (
    projectId: string,
    issueIds: readonly string[],
    older?: EarlierApproval,
  ) => Query<readonly DecisionRecord[]>;
  readonly setNextDecisionNumber: (projectId: string, next: number) => Query<void>;
  readonly insertDecision: (values: DecisionInsert) => Query<DecisionRecord | undefined>;
  /**
   * Sets the given fields and the update time. SQLite also writes the changed text keys and, when a
   * proposal is first accepted or rejected, its outcome.
   */
  readonly updateDecision: (id: string, values: DecisionUpdate) => Query<void>;
  readonly editLinks: (
    decisionId: string,
    add: readonly string[],
    remove: readonly string[],
  ) => Query<void>;
  readonly insertAnswerChange: (
    values: Omit<typeof decisionAnswerChanges.$inferInsert, "organisationId">,
  ) => Query<void>;
  readonly insertRevision: (values: RevisionInsert) => Query<void>;
  readonly touchIssue: (issueId: string) => Query<void>;
  readonly recordActivity: (
    issueId: string,
    kind: string,
    data: Record<string, unknown>,
  ) => Query<void>;
  readonly audit: (fields: AuditFields) => Query<void>;
};
