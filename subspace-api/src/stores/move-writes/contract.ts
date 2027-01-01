import type { AllocateRank } from "../issue-page/ranks";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { problem } from "../../problems";
import type { FleetOwnershipReads } from "../fleet-ownership/contract";
import type { HumanApprovalReads } from "../human-approvals/contract";
import type { MovePlanReads } from "../move-planning/contract";
import type { TrackerRefreshStore } from "../tracker-refresh/contract";

type ProblemError = ReturnType<typeof problem>;
type Query<A, E = EffectDrizzleQueryError> = Effect.Effect<A, E>;

/** The issue columns a move reads before it plans, as either backend returns them. */
export type MoveSourceIssue = { readonly id: string; readonly parentId: string | null };

/** The columns one moved issue writes. Each backend adds its own timestamps and canonical IDs. */
export type MoveChange = {
  readonly projectId: string;
  readonly identifier: string;
  readonly number: number;
  readonly stateId: string;
  readonly cycleId: null;
  readonly cycleJoinedAt: null;
  readonly milestoneId: null;
  readonly estimate?: null;
  readonly projectRank: number;
  readonly subIssueRank?: null;
  readonly parentId?: null;
  readonly version: number;
};

/**
 * The reads and writes one move makes inside the caller's write transaction. The caller holds the
 * write lock for the whole move: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 * Each store is bound to one organisation and one transaction.
 */
export type MoveWriteStore = {
  readonly plan: MovePlanReads;
  readonly allocateRank: AllocateRank;
  readonly fleet: FleetOwnershipReads;
  readonly approvals: HumanApprovalReads;
  readonly trackers: TrackerRefreshStore;
  readonly lockOrganisation: () => Query<void>;
  readonly issue: (reference: string) => Query<MoveSourceIssue | undefined>;
  readonly supersedePending: (
    projectId: string,
    issueIds: readonly string[],
  ) => Query<void, EffectDrizzleQueryError | ProblemError>;
  readonly addAliases: (
    aliases: readonly { readonly identifier: string; readonly issueId: string }[],
  ) => Query<void>;
  readonly moveIssue: (issueId: string, change: MoveChange) => Query<void>;
  readonly recordMoved: (
    issueId: string,
    data: {
      readonly oldIdentifier: string;
      readonly newIdentifier: string;
      readonly sourceProjectId: string;
    },
  ) => Query<void>;
  /** Tells whoever follows these issues to read them again, and records nothing. */
  readonly hintIssues: (issueIds: readonly string[]) => Query<void>;
  readonly setNextIssueNumber: (projectId: string, nextIssueNumber: number) => Query<void>;
};
