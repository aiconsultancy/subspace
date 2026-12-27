import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { projectDocumentRevisions, projectDocuments, projects } from "../../schema";
import type { DocumentType, DocumentTypeLookup } from "../document-types/contract";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { ProjectLookup } from "../project-lookup/lookup";

export type ProjectRow = typeof projects.$inferSelect;
export type DocumentRow = typeof projectDocuments.$inferSelect;
export type ProjectProblem = ReturnType<typeof problem>;
type ReadError = EffectDrizzleQueryError | ProjectProblem;
export type Query<A> = Effect.Effect<A, ReadError>;

export type DocumentHome = { readonly kind: "project" | "initiative"; readonly id: string };

/** A document as its current revision shows it, without the text. */
export type DocumentSummary = {
  readonly document: DocumentRow;
  readonly documentType: DocumentType | null;
  readonly title: string;
  readonly savedAt: Date;
  readonly savedById: string | null;
  readonly homeName: string | null;
  /** Whether the document is linked to the project that `DocumentFilter.host` names. */
  readonly linked: boolean;
};

export type DocumentFilter = {
  /** Every lookup of a document takes the caller's policy, so none can skip the access check. */
  readonly policy: InitiativePolicy | null;
  readonly ids?: readonly string[];
  readonly activeOnly?: boolean;
  /** A project whose links are read. With `linked`, only documents with or without that link. */
  readonly host?: { readonly projectId: string; readonly linked?: boolean };
  readonly home?: DocumentHome;
  readonly savedById?: string;
  /** Literal text to find in the current title, or in the current title and content. */
  readonly search?: { readonly text: string; readonly in: "title" | "titleAndContent" };
};

/** `after` is the last row of the page before, by the sort's own key. */
export type DocumentOrder = { readonly direction: "asc" | "desc" } & (
  | { readonly sort: "updatedAt"; readonly after?: { readonly key: Date; readonly id: string } }
  | { readonly sort: "title"; readonly after?: { readonly key: string; readonly id: string } }
);

export type RevisionKey = { readonly id: string } | { readonly number: number };
export type RevisionRow = Pick<
  typeof projectDocumentRevisions.$inferSelect,
  "id" | "number" | "title" | "authorId" | "restoredFromNumber" | "createdAt"
>;

/** The projects that link to one document and that the caller may open, in ID order. */
export type DocumentUses = {
  readonly items: readonly {
    readonly projectId: string;
    readonly name: string;
    readonly archived: boolean;
  }[];
  readonly more: boolean;
  readonly totalCount: number;
};

/** The reads of one request, as one caller and over one snapshot. */
export type ProjectDocumentReads = {
  readonly actor: Member;
  readonly scope: () => Query<InitiativePolicy | null>;
  /** The project the reference names, when the caller can see it. */
  readonly project: (reference: string) => Query<ProjectLookup>;
  readonly requireProjectWrite: (project: ProjectRow) => Query<Member>;
  readonly requireInitiativeWrite: (id: string) => Query<Member>;
  readonly documents: (
    filter: DocumentFilter,
    order?: DocumentOrder,
    limit?: number,
  ) => Query<DocumentSummary[]>;
  readonly countDocuments: (filter: DocumentFilter) => Query<number>;
  /** The first `limit` uses of each document, after the project ID when one is given. */
  readonly uses: (
    documentIds: readonly string[],
    policy: InitiativePolicy | null,
    limit: number,
    after?: string,
  ) => Query<ReadonlyMap<string, DocumentUses>>;
  /** Revisions up to and including the number, newest first. */
  readonly revisions: (documentId: string, through: number, limit: number) => Query<RevisionRow[]>;
  readonly revision: (
    documentId: string,
    key: RevisionKey,
  ) => Query<(RevisionRow & { readonly content: string }) | undefined>;
  readonly revisionIds: (
    documentId: string,
    numbers: readonly number[],
  ) => Query<ReadonlyMap<number, string>>;
  readonly people: (ids: readonly string[]) => Query<readonly Member[]>;
};

type DocumentPlace = Pick<DocumentRow, "homeProjectId" | "homeInitiativeId" | "sourceProjectIds">;

/** The reads and writes of one change, inside the transaction that holds the write lock. */
export type ProjectDocumentEdits = ProjectDocumentReads & {
  readonly ownsInitiative: (id: string) => Query<boolean>;
  readonly documentType: DocumentTypeLookup;
  readonly insertDocument: (
    values: DocumentPlace & { readonly id: string; readonly typeId?: string | null },
  ) => Query<void>;
  /** Adds a revision by the caller. */
  readonly insertRevision: (
    values: Pick<
      typeof projectDocumentRevisions.$inferInsert,
      "documentId" | "number" | "title" | "content" | "restoredFromNumber"
    >,
  ) => Query<void>;
  readonly updateDocument: (
    id: string,
    changes: Partial<
      DocumentPlace &
        Pick<DocumentRow, "version" | "revisionNumber" | "typeId" | "archivedAt" | "archivedById">
    >,
  ) => Query<void>;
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
  /**
   * Holds the write lock for the whole change: PostgreSQL's organisation row lock, or BEGIN
   * IMMEDIATE. The caller is read again under the lock.
   */
  readonly transaction: <A, E>(
    member: Member,
    work: (tx: ProjectDocumentEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ReadError | SqlError>;
};
