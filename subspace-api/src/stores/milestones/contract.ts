import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { milestones, users } from "../../schema";
import type { AuditFields } from "../audit/contract";
import type { IssueActivity } from "../issue-activity/activity";
import type { PlanningAnchor } from "../planning-page";
import type { ProjectReads } from "../project-access/contract";

export type MilestoneRow = typeof milestones.$inferSelect;
/** A person who completed a milestone, as either backend returns them. */
export type MilestoneUser = typeof users.$inferSelect;
export type MilestoneProgress = {
  readonly total: number;
  readonly done: number;
  readonly canceled: number;
  readonly duplicate: number;
};

/** The metadata a milestone is created or renamed with. */
export type MilestoneFields = {
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly targetDate?: string | null | undefined;
};

/** The columns one edit changes. A column left `undefined` keeps its stored value. */
export type MilestoneUpdate = {
  readonly version: number;
  readonly name?: string | undefined;
  readonly description?: string | null | undefined;
  readonly targetDate?: string | null | undefined;
  readonly sortOrder?: number | undefined;
  readonly completedAt?: Date | null | undefined;
  readonly completedById?: string | null | undefined;
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type MilestoneFilter = {
  milestoneId: string | undefined;
  from: string | undefined;
  through: string | undefined;
  byDate: boolean;
  after: PlanningAnchor | undefined;
  limit: number;
};

/** The reads a milestone list and every write's preconditions make. */
export type MilestoneReads = ProjectReads & {
  /** Project-wide status and manual order must not depend on the selected page. */
  readonly statusRows: (
    organisationId: string,
    projectId: string,
  ) => Query<readonly Pick<MilestoneRow, "id" | "targetDate" | "completedAt">[]>;
  readonly pageRows: (
    organisationId: string,
    projectId: string,
    filter: MilestoneFilter,
  ) => Query<readonly MilestoneRow[]>;
  /** The project's milestones, or only the one `milestoneId` names, in no particular order. */
  readonly listRows: (
    organisationId: string,
    projectId: string,
    milestoneId: string | undefined,
  ) => Query<readonly MilestoneRow[]>;
  /** The project's milestones in position order, ties broken by ID. */
  readonly orderedRows: (
    organisationId: string,
    projectId: string,
  ) => Query<readonly MilestoneRow[]>;
  readonly people: (organisationId: string) => Query<readonly MilestoneUser[]>;
  readonly progress: (
    organisationId: string,
    projectId: string,
    ids: readonly string[],
  ) => Query<ReadonlyMap<string, MilestoneProgress>>;
  readonly mentionPeople: (member: Member, ids: readonly string[]) => Query<readonly Member[]>;
};

/**
 * The reads and writes one milestone change makes in one transaction. The caller holds the write
 * lock for the whole change: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 */
export type MilestoneStore = MilestoneReads & {
  readonly insert: (
    organisationId: string,
    projectId: string,
    fields: MilestoneFields & { readonly sortOrder: number },
  ) => Query<MilestoneRow | undefined>;
  /** Moves a milestone to `sortOrder` and bumps its version. */
  readonly renumber: (
    organisationId: string,
    projectId: string,
    id: string,
    sortOrder: number,
  ) => Query<void>;
  readonly update: (
    organisationId: string,
    projectId: string,
    id: string,
    change: MilestoneUpdate,
  ) => Query<MilestoneRow | undefined>;
  /** Gives a neighbouring milestone the position its move vacated, at its own next version. */
  readonly swapSortOrder: (
    organisationId: string,
    projectId: string,
    id: string,
    sortOrder: number,
    version: number,
  ) => Query<void>;
  /** Unlinks the project's issues from a milestone, bumping their versions, and returns them. */
  readonly clearIssues: (
    organisationId: string,
    projectId: string,
    milestoneId: string,
  ) => Query<readonly { readonly id: string }[]>;
  readonly remove: (organisationId: string, projectId: string, id: string) => Query<void>;
  readonly recordActivity: (activity: IssueActivity) => Query<void>;
  readonly audit: (member: Member, fields: AuditFields) => Query<unknown>;
};
