import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { estimatePoints } from "../../estimates";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { ProjectAccess } from "../project-access/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export const maximumMoveIssues = 500;

export type MoveIssueRow = {
  readonly id: string;
  readonly projectId: string;
  readonly identifier: string;
  readonly version: number;
  readonly type: string;
  readonly stateId: string;
  readonly cycleId: string | null;
  readonly milestoneId: string | null;
  readonly estimate: number | null;
  readonly parentId: string | null;
  readonly readyForAgents: boolean;
  readonly archived: boolean;
};

export type MoveProjectRow = {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly version: number;
  readonly initiativeId: string | null;
  readonly archived: boolean;
  readonly nextIssueNumber: number;
  readonly estimateScale: keyof typeof estimatePoints;
  readonly requireFrontendDesignApproval: boolean;
  readonly requiredHumanApprovalTypes: string[];
};

export type MoveStateRow = {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly type: string;
};

/**
 * The reads a move plan makes, in the order the plan makes them. PostgreSQL answers `lockProjects`
 * and `subtree` with row locks when the plan locks; SQLite answers them under the caller's
 * BEGIN IMMEDIATE write lock, or without a lock for a read-only preview. `project` is filtered to
 * the caller's initiative policy, and the write check runs after both projects are read.
 */
export type MovePlanReads = ProjectAccess & {
  readonly issue: (organisationId: string, reference: string) => Query<MoveIssueRow | undefined>;
  readonly lockProjects: (organisationId: string, projectIds: string[]) => Query<void>;
  readonly project: (
    organisationId: string,
    reference: string,
    policy: InitiativePolicy | null,
  ) => Query<MoveProjectRow | undefined>;
  readonly subtree: (
    organisationId: string,
    rootId: string,
    lock: boolean,
  ) => Query<readonly MoveIssueRow[]>;
  readonly states: (organisationId: string, projectIds: string[]) => Query<readonly MoveStateRow[]>;
};
