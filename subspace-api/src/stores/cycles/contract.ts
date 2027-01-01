import type { InitiativePolicy } from "../initiative-access/policy";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { cycleResults, cycles, issues, projects, states, stateTypes } from "../../schema";
import type { AuditFields } from "../audit/contract";
import type { IssueActivity } from "../issue-activity/activity";
import type { issueSummariesInOrder } from "../issue-summary/summary";
import type { ProjectLookup } from "../project-lookup/lookup";

export type CycleRow = typeof cycles.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type StateRow = typeof states.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type CycleResultRow = typeof cycleResults.$inferSelect;
export type CycleResultInput = Omit<typeof cycleResults.$inferInsert, "organisationId">;
export type CycleSchedule = ProjectRow["cycleSettings"];
export type CycleOutcome = CycleResultRow["outcome"];
export type StateType = (typeof stateTypes)[number];
export type IssueSummary = ReturnType<typeof issueSummariesInOrder>[number];

export type CycleIssue = { readonly issue: IssueRow; readonly state: StateRow };
export type CycleCandidate = CycleIssue & { readonly previous: CycleRow | null };
export type FrozenIssue = { readonly issue: IssueRow; readonly state: StateType };
export type CycleDates = Readonly<Pick<CycleRow, "startDate" | "endDate">>;
export type CycleFinish = {
  readonly finishedAt: Date;
  readonly early: boolean;
  readonly carriedToNumber: number | null;
};

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;
export type CycleProblem = ReturnType<typeof problem>;

/**
 * The reads cycle planning and results make, bound to the member the store was opened for and to
 * the backend's own database or transaction. They apply that member's project and issue access.
 */
export type CycleReads = {
  /** The project a reference names, with its lead, if the member may read it. */
  readonly project: (reference: string) => Query<ProjectLookup, CycleProblem>;
  /** The project a reference names, if the member may change it, with the actor making the change. */
  readonly requireProjectWrite: (
    reference: string,
  ) => Query<
    ProjectLookup & { readonly actor: Member; readonly policy?: InitiativePolicy | null },
    CycleProblem
  >;
  readonly cycle: (id: string) => Query<CycleRow | undefined>;
  readonly projectCycles: (projectId: string) => Query<readonly CycleRow[]>;
  /** The open issues in a cycle, excluding archived ones. */
  readonly cycleIssues: (cycleId: string) => Query<readonly CycleIssue[]>;
  /** Every issue assigned to a cycle, archived or not. */
  readonly enrolledIssues: (cycleId: string) => Query<readonly IssueRow[]>;
  /** The issues a closed cycle recorded, with the state frozen at its close, that the member may read. */
  readonly frozenIssues: (cycleId: string) => Query<readonly FrozenIssue[], CycleProblem>;
  /** The results a closed cycle recorded, for the issues the member may read. */
  readonly results: (cycleId: string) => Query<readonly CycleResultRow[], CycleProblem>;
  /** One entry per requested reference, in order, with unreadable issues omitted. */
  readonly issues: (
    references: readonly string[],
  ) => Query<readonly (IssueRow | undefined)[], CycleProblem>;
  /** The referenced issues and the children of the referenced trackers, with their cycle. */
  readonly candidates: (
    ids: readonly string[],
    trackerIds: readonly string[],
  ) => Query<readonly CycleCandidate[]>;
  /** The summaries of the issues the member may read, in the order given. */
  readonly issueSummaries: (ids: readonly string[]) => Query<readonly IssueSummary[], CycleProblem>;
};

/** The writes a cycle change makes. The caller's transaction supplies the locks and atomicity. */
export type CycleWrites = {
  readonly member: Member;
  readonly lockIssues: () => Query<void>;
  /** Sets the schedule and bumps the version, only from the version the caller checked. */
  readonly saveSettings: (
    projectId: string,
    cycleSettings: CycleSchedule,
    version: number,
  ) => Query<ProjectRow | undefined>;
  readonly insertCycle: (fields: {
    readonly projectId: string;
    readonly number: number;
    readonly startDate: string;
    readonly endDate: string;
  }) => Query<CycleRow | undefined>;
  readonly redateCycle: (projectId: string, cycleId: string, dates: CycleDates) => Query<void>;
  readonly startCycle: (projectId: string, cycleId: string) => Query<void>;
  readonly finishCycle: (projectId: string, cycleId: string, finish: CycleFinish) => Query<void>;
  readonly deleteCycle: (projectId: string, cycleId: string) => Query<void>;
  readonly setLastCycleNumber: (projectId: string, number: number) => Query<void>;
  readonly insertResult: (row: CycleResultInput) => Query<void>;
  /** Assigns the issues to a cycle, or clears it, and bumps their versions. */
  readonly assignIssues: (
    ids: readonly string[],
    cycleId: string | null,
    cycleJoinedAt: Date | null,
  ) => Query<void>;
  readonly appendActivities: (activities: readonly IssueActivity[]) => Query<void>;
  readonly audit: (fields: AuditFields) => Query<void>;
};

export type CycleStore = CycleReads & CycleWrites;
