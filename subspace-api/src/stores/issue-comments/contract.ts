import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { commentKinds } from "../../comment-kinds";
import type { Member } from "../../identity";
import type { ActivityReferences } from "../../issue-contract";
import type { mediaDescriptor } from "../../issue-media";
import type { ActivityCursorAnchor, InboxCursorAnchor } from "../../paging";
import type { problem } from "../../problems";
import type { comments, issueActivity, issues, users } from "../../schema";
import type { AuditFields } from "../audit/contract";
import type { IssueActivity } from "../issue-activity/activity";
import type { ProjectReads } from "../project-access/contract";

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;
type MediaProblem = ReturnType<typeof problem<400>>;
type ScopeProblem = ReturnType<typeof problem<404>>;

/** A comment row as either backend returns it. */
export type CommentRow = typeof comments.$inferSelect;
/** The columns a new comment inserts. Each backend adds its canonical IDs. */
export type CommentInsert = typeof comments.$inferInsert;
/** The columns one edit, removal, resolution or archival change writes. The store records the new version. */
export type CommentUpdate = Partial<typeof comments.$inferInsert>;
/** A comment with the user who wrote it. */
export type CommentRecord = {
  readonly comment: CommentRow;
  readonly author: typeof users.$inferSelect;
};
/** The issue columns a comment reads, as either backend returns them. */
export type CommentIssue = Pick<typeof issues.$inferSelect, "id" | "projectId" | "archivedAt">;
/** An activity event with the user who caused it, if that user still has a row. */
export type CommentTimelineEntry = {
  readonly event: typeof issueActivity.$inferSelect;
  readonly actor: typeof users.$inferSelect | null;
};
/** A managed file a comment body links to, as the DTO returns it. */
export type CommentMedia = ReturnType<typeof mediaDescriptor>;

export type RootFilters = {
  readonly archived?: boolean;
  readonly from?: "people" | "agents";
  readonly kind?: readonly (typeof commentKinds)[number][];
};

/** The reads a comment operation makes inside the caller's transaction. */
export type IssueCommentReadStore = {
  readonly issueByReference: (reference: string) => Query<CommentIssue | undefined, ScopeProblem>;
  /** The comments on an issue, or the one comment with `commentId`, each with its author. */
  readonly commentRows: (issueId?: string, commentId?: string) => Query<readonly CommentRecord[]>;
  /** A batch of comments on one issue by ID, each with its author. */
  readonly commentRowsByIds: (
    issueId: string,
    commentIds: readonly string[],
  ) => Query<readonly CommentRecord[]>;
  /** Filter and page roots only. A matching thread counts all its replies. */
  readonly discussionRows: (
    issueId: string,
    filters: RootFilters,
    after: InboxCursorAnchor | undefined,
    limit: number,
  ) => Query<readonly (CommentRecord & { replyCount: number })[]>;
  /** The first replies to each root, including removed ones, oldest first. */
  readonly firstReplies: (
    issueId: string,
    rootIds: readonly string[],
    limit: number,
  ) => Query<readonly CommentRecord[]>;
  /** A root and its direct replies, including removed comments, each with its author. */
  readonly threadRows: (issueId: string, rootId: string) => Query<readonly CommentRecord[]>;
  /** The live root comment that a reply names as its parent. */
  readonly rootComment: (issueId: string, commentId: string) => Query<CommentRow | undefined>;
  /** Every reply to a root, including removed ones. */
  readonly replyCount: (issueId: string, rootId: string) => Query<number>;
  readonly mentionPeople: (ids: readonly string[]) => Query<readonly Member[]>;
  /** The managed files each body links to. Strict mode refuses any link that is not ready on the issue. */
  readonly media: (
    issueId: string,
    bodies: readonly string[],
    strict: boolean,
  ) => Effect.Effect<readonly (readonly CommentMedia[])[], EffectDrizzleQueryError | MediaProblem>;
  readonly timeline: (
    issueId: string,
    page?: {
      readonly after?: ActivityCursorAnchor;
      readonly limit?: number;
      readonly kind?: string;
    },
  ) => Query<readonly CommentTimelineEntry[]>;
  readonly timelineContext: (
    projectId: string,
    entries: readonly CommentTimelineEntry[],
  ) => Query<
    {
      data: readonly Record<string, unknown>[];
      references: typeof ActivityReferences.Type;
    },
    ScopeProblem
  >;
};

/**
 * The reads and writes one comment change makes in a single write transaction. Each store is
 * bound to one organisation and member.
 */
export type IssueCommentStore = IssueCommentReadStore &
  ProjectReads & {
    /** Lock before reading issue or thread state. SQLite already holds its write lock. */
    readonly lockForWrite: () => Query<void>;
    readonly activeStatus: (issueId: string, authorId: string) => Query<CommentRow | undefined>;
    readonly insertComment: (values: CommentInsert) => Query<CommentRow | undefined>;
    /** Writes the change and the version it leaves, and returns the row. */
    readonly updateComment: (
      issueId: string,
      commentId: string,
      change: CommentUpdate,
    ) => Query<CommentRow | undefined>;
    readonly touchIssue: (issueId: string) => Query<void>;
    readonly recordActivity: (activity: IssueActivity) => Query<void>;
    readonly recordAudit: (actor: Member, fields: AuditFields) => Query<void>;
  };
