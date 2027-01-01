import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { ApprovalProject, HumanApprovalReads } from "../human-approvals/contract";
import type { IssueCreateStore } from "../issue-create/contract";
import type { RelayedCrew } from "../issue-activity/activity";
import type { issueTypes, issues, stateTypes } from "../../schema";
import type { FleetOwnershipReads } from "../fleet-ownership/contract";
import type { ProjectReads } from "../project-access/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The issue columns an edit or archive reads, as either backend returns them. */
export type IssueEditRow = Pick<
  typeof issues.$inferSelect,
  | "id"
  | "projectId"
  | "number"
  | "fleetOffer"
  | "type"
  | "title"
  | "stateId"
  | "assigneeId"
  | "readyForAgents"
  | "parentId"
  | "description"
  | "estimate"
  | "cycleId"
  | "version"
  | "archivedAt"
  | "startedAt"
  | "completedAt"
  | "canceledAt"
>;

export type TrackerMoveType = "backlog" | "unstarted";

/** A direct child of a tracker, with the policy its project applies to human approvals. */
export type TrackerChild = {
  readonly issue: IssueEditRow;
  readonly stateType: (typeof stateTypes)[number];
  readonly approvalPolicy: ApprovalProject;
};

/**
 * The columns one edit or archive writes. An absent field keeps its stored value. Each backend adds
 * its canonical IDs, comparison keys and timestamps.
 */
export type IssueChange = {
  readonly type?: (typeof issueTypes)[number];
  readonly title?: string;
  readonly summary?: string;
  readonly description?: string | null;
  readonly priority?: number;
  readonly estimate?: number | null;
  readonly dueDate?: string | null;
  readonly stateId?: string;
  readonly assigneeId?: string | null;
  readonly ownerId?: string | null;
  readonly milestoneId?: string | null;
  readonly cycleId?: string | null;
  readonly cycleJoinedAt?: Date | null;
  readonly relayedCrew?: RelayedCrew | null;
  readonly readyForAgents?: boolean;
  readonly fleetOffer?: IssueEditRow["fleetOffer"];
  readonly projectRank?: number;
  readonly subIssueRank?: number | null;
  readonly parentId?: string | null;
  readonly startedAt?: Date | null;
  readonly completedAt?: Date | null;
  readonly canceledAt?: Date | null;
  readonly archivedAt?: Date | null;
  readonly archivedById?: string | null;
  readonly version?: number;
};

/**
 * The reads and writes one edit, archive or tracker child change makes inside the caller's write
 * transaction. The caller holds the write lock for the whole change: PostgreSQL's organisation row
 * lock, or SQLite's BEGIN IMMEDIATE. Each store is bound to one organisation.
 */
export type IssueEditStore = Pick<
  IssueCreateStore,
  | "allocateRank"
  | "activeUsers"
  | "requirePeople"
  | "state"
  | "milestoneExists"
  | "cycle"
  | "blockedParent"
  | "activeLabels"
  | "replaceLabels"
  | "media"
  | "relations"
  | "mentionPeople"
  | "addWorker"
  | "recordActivity"
  | "hintIssues"
  | "trackers"
> &
  ProjectReads & {
    readonly fleet: FleetOwnershipReads;
    readonly approvals: HumanApprovalReads;
    /** Resolves an issue ID or identifier in the organisation, with the columns an edit checks. */
    readonly issue: (reference: string) => Query<IssueEditRow | undefined>;
    /** Stores offer progress without updating issue activity or version. */
    readonly writeFleetOffer: (
      issueId: string,
      offer: NonNullable<IssueEditRow["fleetOffer"]>,
    ) => Query<void>;
    /** The workflow state type of a stored state, which may be a state in any project. */
    readonly stateTypeOf: (stateId: string) => Query<(typeof stateTypes)[number] | undefined>;
    readonly trackerChildren: (trackerId: string) => Query<readonly TrackerChild[]>;
    readonly notifyTrackerEvidence: (
      tracker: Pick<IssueEditRow, "id" | "projectId">,
    ) => Query<void>;
    /** The states of one type in a project, in no particular order. */
    readonly statesOfType: (
      projectId: string,
      type: TrackerMoveType,
    ) => Query<readonly { readonly id: string }[]>;
    /**
     * Edits the issue only if it still has `expectedVersion`, returning `undefined` otherwise.
     */
    readonly updateIssue: (
      issueId: string,
      change: IssueChange,
      expectedVersion: number,
    ) => Query<IssueEditRow | undefined>;
    /** Applies an archive or tracker-child change after the caller has checked it under the lock. */
    readonly updateLockedIssue: (issueId: string, change: IssueChange) => Query<void>;
  };
