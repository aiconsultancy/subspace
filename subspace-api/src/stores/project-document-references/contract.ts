import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { projectDocuments, projects } from "../../schema";
import type { DocumentType, DocumentTypeLookup } from "../document-types/contract";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { ProjectLookup } from "../project-lookup/lookup";

export type ProjectRow = typeof projects.$inferSelect;
export type DocumentRow = typeof projectDocuments.$inferSelect;
export type ProjectProblem = ReturnType<typeof problem>;
type ReadError = EffectDrizzleQueryError | ProjectProblem;
type Query<A> = Effect.Effect<A, ReadError>;

/** A document with the title of the selected revision and its type, when it has one. */
export type DocumentSummary = {
  readonly document: DocumentRow;
  readonly title: string;
  readonly documentType: DocumentType | null;
};
export type ListedDocument = DocumentSummary & { readonly linkedDocumentId: string | null };
export type RevisionMetadata = {
  readonly number: number;
  readonly title: string;
  readonly createdAt: Date;
  readonly authorId: string | null;
  readonly latestRevisionNumber: number;
};
export type ReadDocument = DocumentSummary & {
  readonly content: string;
  readonly createdAt: Date;
  readonly authorId: string | null;
};
export type RecentDocument = DocumentSummary & { readonly edited: Date };

export type DocumentInsert = {
  readonly organisationId: string;
  readonly projectId: string;
  readonly authorId: string;
  readonly typeId?: string;
  readonly title: string;
  readonly content: string;
};

/**
 * The reads of one request, as one caller. Every document lookup takes the caller's initiative
 * policy so it can check access to the document's home or legacy sources.
 */
export type ProjectDocumentReads = {
  readonly scope: () => Query<InitiativePolicy | null>;
  readonly requireInitiativeWrite: (id: string) => Query<Member>;
  /** The project the reference names, when the caller can see it. */
  readonly project: (
    reference: string,
  ) => Effect.Effect<ProjectLookup, ProjectProblem | EffectDrizzleQueryError>;
  readonly listed: (
    projectId: string,
    candidates: boolean,
    policy: InitiativePolicy | null,
    search?: string,
  ) => Query<ListedDocument[]>;
  readonly read: (
    projectId: string,
    documentId: string,
    policy: InitiativePolicy | null,
    revision?: number,
  ) => Query<ReadDocument | undefined>;
  readonly revisions: (
    projectId: string,
    documentId: string,
    policy: InitiativePolicy | null,
    limit: number,
    before?: number,
  ) => Query<RevisionMetadata[]>;
  readonly recent: (projectId: string, policy: InitiativePolicy | null) => Query<RecentDocument[]>;
};

/** The writes of one change, inside the transaction that holds the project's write lock. */
export type ProjectDocumentEdits = {
  readonly scope: () => Effect.Effect<InitiativePolicy | null, ReadError>;
  readonly project: (
    reference: string,
  ) => Effect.Effect<ProjectLookup, ProjectProblem | EffectDrizzleQueryError>;
  /** The project row, locked for update on PostgreSQL. */
  readonly lockProject: (projectId: string) => Query<ProjectRow | undefined>;
  /** Re-reads the caller in this transaction and fails unless it may write the project. Returns the caller. */
  readonly requireProjectWrite: (
    project: ProjectRow,
  ) => Effect.Effect<Member, ProjectProblem | EffectDrizzleQueryError>;
  readonly documentType: DocumentTypeLookup;
  /** Inserts the document with its project home, first revision and project link. */
  readonly createDocument: (input: DocumentInsert) => Query<DocumentRow | undefined>;
  /** Locks the matching documents the caller may see, returning how many of `ids` qualify. */
  readonly lockDocuments: (
    ids: readonly string[],
    activeOnly: boolean,
    policy: InitiativePolicy | null,
  ) => Query<number>;
  /** Links the documents not already linked, returning how many links were added. */
  readonly attachDocuments: (projectId: string, ids: readonly string[]) => Query<number>;
  /** Removes the links that exist, returning how many were removed. */
  readonly detachDocuments: (projectId: string, ids: readonly string[]) => Query<number>;
  readonly bumpProject: (projectId: string, version: number) => Query<void>;
};

export type ProjectDocumentStore = {
  readonly reads: <A, E>(
    member: Member,
    work: (reads: ProjectDocumentReads) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
  /** Holds the write lock for the whole change: PostgreSQL's organisation row lock, or BEGIN IMMEDIATE. */
  readonly transaction: <A, E>(
    member: Member,
    work: (tx: ProjectDocumentEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
};
