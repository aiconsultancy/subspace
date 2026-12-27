import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { problem } from "../../problems";
import type { issueDocumentRevisions, issueDocuments, issues, projects } from "../../schema";
import type { DocumentTypeLookup } from "../document-types/contract";
import type { DocumentReadStore, ReviewKindValue } from "../document-reads/contract";
import type { EarlierApproval } from "../decision-writes/contract";
import type { HumanApprovalStore } from "../human-approvals/contract";

type ProblemError = ReturnType<typeof problem>;
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError | ProblemError>;
type ApprovalError = EffectDrizzleQueryError | SqlError | ProblemError;

export type IssueRow = Pick<
  typeof issues.$inferSelect,
  "id" | "projectId" | "readyForAgents" | "archivedAt"
>;
export type ProjectRow = Pick<
  typeof projects.$inferSelect,
  "id" | "key" | "archivedAt" | "requireFrontendDesignApproval" | "requiredHumanApprovalTypes"
>;
export type DocumentInsert = Pick<
  typeof issueDocuments.$inferInsert,
  | "organisationId"
  | "issueId"
  | "originalProjectId"
  | "reference"
  | "type"
  | "subtype"
  | "documentTypeId"
  | "authorId"
>;
export type RevisionInsert = Pick<
  typeof issueDocumentRevisions.$inferInsert,
  "organisationId" | "documentId" | "number" | "title" | "content" | "note" | "authorId"
>;

/** The columns a document change sets. Each backend stamps its own update time. */
export type DocumentChange = {
  readonly archivedAt?: Date | null;
  readonly currentRevision?: number;
};

/** A document the caller is creating, as the HTTP payload supplies it. */
export type NewDocumentInput = {
  readonly type: ReviewKindValue;
  readonly subtype?: string | null;
  readonly documentTypeId?: string;
  readonly title: string;
  readonly content: string;
  readonly note?: string | null;
};

/** A revision of a document. An absent title or content keeps its current value. */
export type DocumentEditInput = {
  readonly baseRevision: number;
  readonly title?: string;
  readonly content?: string;
  readonly note?: string | null;
};

/**
 * The reads and writes one document change makes inside the caller's write transaction. The caller
 * holds the write lock for the whole change: PostgreSQL's organisation row lock, or SQLite's
 * BEGIN IMMEDIATE. Each store is bound to one caller and organisation, and every read and write
 * applies that caller's initiative scope.
 */
export type DocumentWriteStore = {
  readonly documents: DocumentReadStore;
  /** The issue a reference names, when the caller can see its project. */
  readonly issue: (reference: string) => Query<IssueRow | undefined>;
  /**
   * The project, for a write the caller may make. The caller is re-read in this transaction, and
   * the write is refused unless that caller may write the project.
   */
  readonly writableProject: (
    projectId: string,
  ) => Effect.Effect<ProjectRow, ProblemError | EffectDrizzleQueryError>;
  /** The project a reference names, without the caller's scope, for approval checks on a visible issue. */
  readonly project: (reference: string) => Query<ProjectRow | undefined>;
  readonly documentType: DocumentTypeLookup;
  /** Checks the managed files a body references, as this issue's own ready uploads. */
  readonly media: (
    issueId: string,
    body: string | null | undefined,
  ) => Effect.Effect<unknown, EffectDrizzleQueryError | ProblemError>;
  /** Advances the project's document counter, or returns `undefined` at its limit. */
  readonly nextDocumentNumber: (projectId: string) => Query<number | undefined>;
  readonly insertDocument: (values: DocumentInsert) => Query<DocumentRecord | undefined>;
  readonly insertRevision: (values: RevisionInsert) => Query<RevisionRecord | undefined>;
  readonly updateDocument: (
    documentId: string,
    change: DocumentChange,
  ) => Query<DocumentRecord | undefined>;
  readonly touchIssue: (issueId: string) => Query<void>;
  readonly recordActivity: (
    issueId: string,
    kind: string,
    data: Record<string, unknown>,
  ) => Query<void>;
  readonly approvals: HumanApprovalStore;
  readonly queueApproval: (
    projectId: string,
    document: DocumentRecord,
  ) => Effect.Effect<unknown, ApprovalError>;
  readonly supersedeApprovals: (
    projectId: string,
    issueIds: readonly string[],
    older: EarlierApproval,
  ) => Effect.Effect<void, ApprovalError>;
};

export type DocumentRecord = typeof issueDocuments.$inferSelect;
export type RevisionRecord = typeof issueDocumentRevisions.$inferSelect;
