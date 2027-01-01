import type { AllocateRank } from "../issue-page/ranks";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SchemaError } from "effect/Schema";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { cycles, issues, stateTypes } from "../../schema";
import type { FleetOwnershipReads } from "../fleet-ownership/contract";
import type { HumanApprovalReads } from "../human-approvals/contract";
import type { IssueRelationWriteStore } from "../issue-relation-writes/contract";
import type { ProjectReads } from "../project-access/contract";
import type { IssueNumberRow } from "../project-operations/counter";
import type { TrackerRefreshStore } from "../tracker-refresh/contract";

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;

/** The columns a creation inserts. Each backend adds its own canonical IDs and comparison keys. */
export type IssueInsert = typeof issues.$inferInsert;

/** The issue columns a creation reads back, as either backend returns them. */
export type CreatedIssue = Pick<
  typeof issues.$inferSelect,
  "id" | "projectId" | "stateId" | "type" | "archivedAt" | "parentId" | "assigneeId"
>;

type MediaProblem = ReturnType<typeof problem<400>>;

/**
 * The reads and writes one issue creation makes inside the caller's write transaction. The caller
 * holds the write lock for the whole change: PostgreSQL's organisation row lock, or SQLite's
 * BEGIN IMMEDIATE. Each store is bound to one organisation.
 */
export type IssueCreateStore = ProjectReads & {
  /** The issue this member created under an idempotency key, which a replay returns unchanged. */
  readonly creation: (
    createdById: string,
    idempotencyKey: string,
  ) => Query<{ readonly id: string; readonly projectId: string } | undefined>;
  readonly allocateRank: AllocateRank;
  readonly fleet: FleetOwnershipReads;
  readonly frontend: Pick<HumanApprovalReads, "frontendLabel">;
  readonly activeUsers: (ids: readonly string[]) => Query<readonly Member[]>;
  readonly requirePeople: (
    project: { id: string; initiativeId: string | null },
    people: readonly Member[],
  ) => Effect.Effect<void, EffectDrizzleQueryError | ReturnType<typeof problem<400 | 404>>>;
  readonly state: (
    projectId: string,
    stateId: string,
  ) => Query<{ readonly type: (typeof stateTypes)[number] } | undefined>;
  readonly milestoneExists: (projectId: string, milestoneId: string) => Query<boolean>;
  readonly cycle: (
    projectId: string,
    cycleId: string,
  ) => Query<{ readonly state: (typeof cycles.$inferSelect)["state"] } | undefined>;
  /** Resolves an issue ID or identifier in the organisation. */
  readonly issue: (
    reference: string,
  ) => Query<{ readonly id: string; readonly projectId: string } | undefined>;
  /** Whether the parent is archived or would form a cycle with the moving issue. */
  readonly blockedParent: (parentId: string, movingId: string | undefined) => Query<boolean>;
  /** The IDs among `ids` that name active labels in the organisation. */
  readonly activeLabels: (ids: readonly string[]) => Query<readonly string[]>;
  /** Replaces the labels an issue carries with `ids`, which the caller has validated. */
  readonly replaceLabels: (issueId: string, ids: readonly string[]) => Query<void>;
  readonly takeIssueNumber: (projectId: string) => Query<readonly IssueNumberRow[], SchemaError>;
  readonly insert: (values: IssueInsert) => Query<CreatedIssue | undefined>;
  /** Checks the managed files a new body references, as this issue's own ready uploads. */
  readonly media: (
    issueId: string,
    body: string | null | undefined,
  ) => Effect.Effect<unknown, EffectDrizzleQueryError | MediaProblem>;
  readonly relations: IssueRelationWriteStore;
  readonly mentionPeople: (ids: readonly string[]) => Query<readonly Member[]>;
  readonly addWorker: (issueId: string, userId: string) => Query<boolean>;
  readonly recordActivity: (
    actor: Member,
    issueId: string,
    kind: string,
    data: Record<string, unknown>,
  ) => Query<void>;
  /** Tells whoever follows these issues to read them again, and records nothing. */
  readonly hintIssues: (issueIds: readonly string[]) => Query<void>;
  readonly trackers: (actor: Member) => TrackerRefreshStore;
};
