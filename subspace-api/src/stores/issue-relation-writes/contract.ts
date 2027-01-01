import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { RelationList } from "../../issue-contract";
import type { issueRelations, issueTypes, stateTypes } from "../../schema";
import type { ProjectReads } from "../project-access/contract";

export type RelationKind = (typeof issueRelations.$inferSelect)["kind"];

/** A stored relation. `sourceId` is the stored source, which is not always the issue being written. */
export type RelationEdge = {
  readonly kind: RelationKind;
  readonly sourceId: string;
  readonly targetId: string;
};

/** The issue columns a relation write reads, as either backend returns them. */
export type RelationIssue = {
  readonly id: string;
  readonly projectId: string;
  readonly stateId: string;
  readonly type: (typeof issueTypes)[number];
  readonly archivedAt: Date | null;
};

/** The project columns a relation write reads: the state a removed duplicate returns to. */

/** The reference lists for one change. Each reference is an issue ID or identifier. */
export type RelationReferences = typeof RelationList.Type;

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/**
 * The reads and writes one relation change makes inside the caller's write transaction. The caller
 * holds the write lock for the whole change: PostgreSQL's organisation row lock, or SQLite's
 * BEGIN IMMEDIATE. Issue versions, audit and activity stay with the caller.
 */
export type IssueRelationWriteStore = ProjectReads & {
  readonly issue: (reference: string) => Query<RelationIssue | undefined>;
  readonly stateOf: (
    projectId: string,
    stateId: string,
  ) => Query<{ readonly type: (typeof stateTypes)[number] } | undefined>;
  /** The project's first duplicate state, by position and then ID. */
  readonly duplicateState: (projectId: string) => Query<{ readonly id: string } | undefined>;
  readonly duplicateEdges: () => Query<
    readonly { readonly sourceId: string; readonly targetId: string }[]
  >;
  /** Whether there was such an edge. */
  readonly deleteEdge: (edge: RelationEdge) => Query<boolean>;
  /** Leaves an edge that already exists in place. Returns whether this one is new. */
  readonly addEdge: (edge: RelationEdge) => Query<boolean>;
  /** Returns the issues that it duplicated. */
  readonly deleteDuplicateEdges: (issueId: string) => Query<readonly string[]>;
  readonly addDuplicateEdge: (sourceId: string, targetId: string) => Query<void>;
  readonly setState: (issueId: string, stateId: string) => Query<void>;
};
