import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { issueTypes, stateTypes } from "../../schema";

/** A workflow state type, which both backends store with the same values. */
export type TrackerStateType = (typeof stateTypes)[number];

/** The issue columns a tracker refresh reads, as either backend returns them. */
export type TrackerIssue = {
  readonly id: string;
  readonly projectId: string;
  readonly type: (typeof issueTypes)[number];
  readonly stateId: string;
  readonly parentId: string | null;
  readonly archivedAt: Date | null;
  readonly version: number;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly canceledAt: Date | null;
};

/** The state, version and dates a derived change writes. Each backend adds its own timestamps. */
export type TrackerStateChange = {
  readonly stateId: string;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly canceledAt: Date | null;
  readonly version: number;
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The reads and writes a tracker refresh makes inside the caller's write transaction. */
export type TrackerRefreshStore = {
  readonly issue: (issueId: string) => Query<TrackerIssue | undefined>;
  readonly activeChildStates: (issueId: string) => Query<readonly TrackerStateType[]>;
  readonly stateOfType: (
    projectId: string,
    type: TrackerStateType,
  ) => Query<{ readonly id: string } | undefined>;
  readonly changeState: (issueId: string, change: TrackerStateChange) => Query<void>;
  readonly recordActivity: (
    issueId: string,
    kind: string,
    data: Record<string, unknown>,
  ) => Query<void>;
};
