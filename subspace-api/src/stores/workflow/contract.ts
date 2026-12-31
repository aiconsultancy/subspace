import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { estimateScales, issues, projects, states, stateTypes } from "../../schema";
import type { AuditFields } from "../audit/contract";
import type { IssueActivity } from "../issue-activity/activity";
import type { ProjectReads } from "../project-access/contract";

export type StateType = (typeof stateTypes)[number];
export type EstimateScale = (typeof estimateScales)[number];
export type StateRow = typeof states.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type ProjectProblem = ReturnType<typeof problem>;

/** The issue columns a workflow change reads, as either backend returns them. */
export type WorkflowIssue = Pick<
  typeof issues.$inferSelect,
  | "id"
  | "projectId"
  | "parentId"
  | "type"
  | "version"
  | "readyForAgents"
  | "startedAt"
  | "completedAt"
  | "canceledAt"
>;

/** The columns a state write sets. A column left `undefined` keeps its stored value. */
export type StateFields = {
  readonly name: string;
  readonly type: StateType;
  readonly isDefault: boolean;
  readonly position: number;
};
export type StateChange = Partial<StateFields>;
export type StateInsert = StateFields & { readonly id: string };

export type ProjectChange = {
  readonly version: number;
  readonly defaultStateId?: string | undefined;
  readonly estimateScale?: EstimateScale | undefined;
};

/** The state, dates and version an issue's state change writes. Each backend adds its own timestamps. */
export type IssueStateChange = {
  readonly stateId: string;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly canceledAt: Date | null;
  readonly readyForAgents?: boolean | undefined;
  readonly version: number;
};

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;

/** The reads a workflow change and its preview make, in the caller's transaction or snapshot. */
export type WorkflowReads = ProjectReads & {
  /** The project's states in position order. */
  readonly stateRows: (
    organisationId: string,
    projectId: string,
    order?: "position",
  ) => Query<readonly StateRow[]>;
  /** Every issue in the project that uses the state, archived or not. */
  readonly issuesInState: (
    organisationId: string,
    projectId: string,
    stateId: string,
  ) => Query<readonly WorkflowIssue[]>;
  readonly trackerIds: (organisationId: string, projectId: string) => Query<readonly string[]>;
  /** Every issue in the project with an estimate, archived or not. */
  readonly estimatedIssues: (
    organisationId: string,
    projectId: string,
  ) => Query<readonly { readonly id: string; readonly estimate: number | null }[]>;
};

/**
 * The reads and writes one workflow change makes in one transaction. The caller holds the write
 * lock for the whole change: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 */
export type WorkflowStore = WorkflowReads & {
  /** Locks the organisation's issue writes for the rest of the transaction. */
  readonly lockIssues: (organisationId: string) => Query<void>;
  readonly insertState: (
    organisationId: string,
    projectId: string,
    row: StateInsert,
  ) => Query<void>;
  readonly updateState: (
    organisationId: string,
    projectId: string,
    id: string,
    change: StateChange,
  ) => Query<void>;
  /** Moves every state in the project to a negative position, clearing the way for new ones. */
  readonly vacateStatePositions: (organisationId: string, projectId: string) => Query<void>;
  readonly removeState: (organisationId: string, projectId: string, id: string) => Query<void>;
  /** Sets the changes and the version, and returns the project; the caller checks its version. */
  readonly updateProject: (
    organisationId: string,
    projectId: string,
    change: ProjectChange,
  ) => Query<ProjectRow | undefined>;
  readonly changeIssueState: (
    organisationId: string,
    projectId: string,
    issueId: string,
    change: IssueStateChange,
  ) => Query<void>;
  /** Sets the estimate and bumps the issue's version. */
  readonly setIssueEstimate: (
    organisationId: string,
    projectId: string,
    issueId: string,
    estimate: number,
  ) => Query<void>;
  /** Derives each ancestor tracker's state from its children, in the caller's transaction. */
  readonly refreshTrackers: (member: Member, ids: readonly string[]) => Query<void, ProjectProblem>;
  /** Refuses a state change that needs a human approval the issue does not have. */
  readonly requireApprovals: (
    member: Member,
    issue: WorkflowIssue,
    project: ProjectRow,
  ) => Query<void, ProjectProblem>;
  readonly recordActivity: (activity: IssueActivity) => Query<void>;
  readonly audit: (member: Member, fields: AuditFields) => Query<unknown>;
};
