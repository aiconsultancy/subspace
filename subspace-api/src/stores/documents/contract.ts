import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { ReferenceKind as ReferenceKindSchema, Uses } from "../../core-documents/schemas";
import type { Member } from "../../identity";
import type { IssueSubscriptionState } from "../../issue-contract";
import type { InboxCursorAnchor } from "../../paging";
import type { problem } from "../../problems";
import type {
  documentComments,
  documentRevisions,
  documents,
  documentTemplates,
  projects,
} from "../../schema";
import type { DocumentChangeEvent } from "../../updates/document-change";
import type { AuditFields } from "../audit/contract";
import type { DocumentReadStore } from "../document-reads/contract";
import type { DocumentType, DocumentTypeLookup } from "../document-types/contract";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { IssueEditStore } from "../issue-edits/contract";
import type { Place } from "../sibling-ranks";
import type { ScopedIssue } from "../issue-scope/contract";
import type { ProjectLookup } from "../project-lookup/lookup";
import type { homeKinds } from "./access";
import type { ReviewEdits } from "./review-queries";
import type { TransferReads, TransferEdits } from "./transfer-queries";

export type ProjectRow = typeof projects.$inferSelect;
export type DocumentRow = typeof documents.$inferSelect;
export type ProjectProblem = ReturnType<typeof problem>;
type ReadError = EffectDrizzleQueryError | ProjectProblem;
export type Query<A> = Effect.Effect<A, ReadError>;

export type ReferenceKind = typeof ReferenceKindSchema.Type;
export type ReferenceTarget = { readonly kind: ReferenceKind; readonly id: string };
export type ReferenceHost =
  | { readonly kind: "project"; readonly row: ProjectRow }
  | { readonly kind: "issue"; readonly row: ScopedIssue; readonly project: ProjectRow };

export type DocumentHome = { readonly kind: (typeof homeKinds)[number]; readonly id: string };

/** A document as its current revision shows it, without the text. */
export type DocumentSummary = {
  readonly document: DocumentRow;
  readonly documentType: DocumentType | null;
  readonly title: string;
  readonly savedAt: Date;
  readonly savedById: string | null;
  readonly homeName: string | null;
  readonly childCount: number;
  /** Whether the document is linked to the target that `DocumentFilter.host` names. */
  readonly linked: boolean;
  /** Its place among the caller's favourites, or null when it is not one. */
  readonly favouriteRank: number | null;
};

export type TemplateRow = typeof documentTemplates.$inferSelect;
/** What decides who manages a template. The organisation's own templates have no project. */
export type TemplateProject = Pick<ProjectRow, "id" | "leadId" | "initiativeId" | "archivedAt">;
export type OwnedTemplate<T = TemplateRow> = {
  readonly template: T;
  readonly project: TemplateProject | null;
};

export type DocumentFilter = {
  readonly ids?: readonly string[];
  readonly activeOnly?: boolean;
  /** The person whose favourites to list. */
  readonly favouritesOf?: string;
  /** A target whose links are read. With `linked`, only documents with or without that link. */
  readonly host?: ReferenceTarget & { readonly linked?: boolean };
  readonly home?: DocumentHome;
  readonly parentId?: string | null;
  readonly savedById?: string;
  /** Literal text to find in the current title, or in the current title and content. */
  readonly search?: { readonly text: string; readonly in: "title" | "titleAndContent" };
};

/** `after` is the last row of the page before, by the sort's own key. */
export type DocumentOrder = { readonly direction: "asc" | "desc" } & (
  | { readonly sort: "updatedAt"; readonly after?: { readonly key: Date; readonly id: string } }
  | {
      readonly sort: "position" | "favourite";
      readonly after?: { readonly key: number; readonly id: string };
    }
  | { readonly sort: "title"; readonly after?: { readonly key: string; readonly id: string } }
);

export type RevisionKey = { readonly id: string } | { readonly number: number };
export type RevisionRow = Pick<
  typeof documentRevisions.$inferSelect,
  "id" | "number" | "title" | "note" | "authorId" | "restoredFromNumber" | "createdAt"
>;

/** The visible uses of one document, ordered by kind and ID. */
export type DocumentUses = Omit<typeof Uses.Type, "nextCursor"> & { readonly more: boolean };

/** The reads of the revisions of a document, whatever its home, that the caller can read. */
export type DocumentRevisionReads = {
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

export type CommentRow = typeof documentComments.$inferSelect;
export type CommentRecord = { readonly comment: CommentRow; readonly replyCount: number };

export type DocumentDiscussionReads = {
  readonly comment: (documentId: string, id: string) => Query<CommentRecord | undefined>;
  /** The root comments, or the replies to one root, oldest first. */
  readonly comments: (
    documentId: string,
    page: { readonly root: string | null; readonly after?: InboxCursorAnchor },
    limit: number,
  ) => Query<CommentRecord[]>;
  /** The caller's choice to follow the document, when there is one. */
  readonly subscription: (
    documentId: string,
  ) => Query<typeof IssueSubscriptionState.Type | undefined>;
};

/** One change to a document, for the people and the open clients who hear of it. */
export type DocumentActivity = Omit<typeof DocumentChangeEvent.Type, "actorType"> & {
  readonly reviewed?: boolean;
  readonly title: string;
  readonly mentionUserIds?: readonly string[];
};

export type DocumentDiscussionWrites = {
  readonly insertComment: (
    values: Pick<CommentRow, "id" | "documentId" | "parentCommentId" | "body" | "passage">,
  ) => Query<void>;
  readonly updateComment: (
    id: string,
    changes: Pick<CommentRow, "version"> &
      Partial<Pick<CommentRow, "body" | "editedAt" | "deletedAt" | "resolvedAt" | "resolvedById">>,
  ) => Query<void>;
  /** Follows the document for the actor, unless they already chose. */
  readonly follow: (documentId: string) => Query<void>;
  /** Stores the actor's choice, and reports whether it changed anything. */
  readonly chooseSubscription: (documentId: string, subscribed: boolean) => Query<boolean>;
  /** Notifies each person who hears of the change once, and the open update streams on commit. */
  readonly announce: (activity: DocumentActivity) => Query<void>;
  readonly audit: (fields: AuditFields) => Query<void>;
};

type StoredDocumentReads = DocumentRevisionReads & DocumentDiscussionReads & TransferReads;

/** The reads of one request, as one caller and over one snapshot. */
export type ProjectDocumentReads = StoredDocumentReads & {
  readonly actor: Member;
  /** What the actor may see. `documents`, `countDocuments` and `uses` leave out everything else. */
  readonly policy: InitiativePolicy | null;
  /** The project the reference names, when the caller can see it. */
  readonly project: (reference: string) => Query<ProjectLookup>;
  readonly issue: (reference: string) => Query<{ issue: ScopedIssue; project: ProjectRow }>;
  readonly requireProjectWrite: (project: ProjectRow) => Query<Member>;
  readonly requireInitiativeWrite: (id: string) => Query<Member>;
  readonly documents: (
    filter: DocumentFilter,
    order?: DocumentOrder,
    limit?: number,
  ) => Query<DocumentSummary[]>;
  /** Excerpts for documents already selected by the visible result page. */
  readonly snippets: (ids: readonly string[], query?: string) => Query<ReadonlyMap<string, string>>;
  /** The page and its ancestors, from the top. */
  readonly path: (id: string) => Query<readonly { id: string; title: string }[]>;
  readonly countDocuments: (filter: DocumentFilter) => Query<number>;
  /** The first `limit` uses of each document, after the target when one is given. */
  readonly uses: (
    documentIds: readonly string[],
    limit: number,
    after?: ReferenceTarget,
  ) => Query<ReadonlyMap<string, DocumentUses>>;
  readonly template: (id: string) => Query<OwnedTemplate | undefined>;
  /** The organisation's templates and, unless `projectId` is null, those of one or every project. */
  readonly templates: (
    projectId?: string | null,
  ) => Query<OwnedTemplate<Omit<TemplateRow, "content">>[]>;
};

/** Every column that places a document. A new home column fails to compile until each home sets it. */
export type DocumentPlace = Pick<
  DocumentRow,
  Extract<keyof DocumentRow, `home${string}Id`> | "sourceProjectIds"
>;

/** The statements that store a document, whatever its home. */
export type DocumentStorage = {
  /** Returns the creation time. */
  readonly insertDocument: (
    values: DocumentPlace &
      Pick<DocumentRow, "id" | "typeId"> &
      Partial<Pick<DocumentRow, "parentId" | "rank">>,
  ) => Query<Date>;
  readonly insertRevision: (
    values: Pick<
      typeof documentRevisions.$inferInsert,
      "documentId" | "number" | "title" | "content" | "note" | "restoredFromNumber" | "authorId"
    >,
  ) => Query<void>;
  readonly updateDocument: (
    id: string,
    changes: Partial<
      DocumentPlace &
        Pick<
          DocumentRow,
          | "parentId"
          | "rank"
          | "version"
          | "revisionNumber"
          | "typeId"
          | "archivedAt"
          | "archivedById"
        >
    >,
  ) => Query<void>;
};

/** A page of a subtree, which starts at level 1. */
export type SubtreePage = Pick<DocumentRow, "id" | "version" | "revisionNumber"> & {
  readonly level: number;
  readonly active: boolean;
};

/** The reads and writes of one change, inside the transaction that holds the write lock. */
export type ProjectDocumentEdits = ProjectDocumentReads &
  TransferEdits &
  ReviewEdits &
  DocumentStorage &
  DocumentDiscussionWrites & {
    /** An issue document that the caller can read, which has no place in a tree. */
    readonly issueDocument: DocumentReadStore["document"];
    readonly allocateRank: (
      home: DocumentHome,
      parentId: string | null,
      place?: Place,
      movingId?: string,
    ) => Query<number>;
    /** The page and every page below it, a level at a time. */
    readonly subtree: (id: string) => Query<readonly SubtreePage[]>;
    readonly ownsInitiative: (id: string) => Query<boolean>;
    readonly documentType: DocumentTypeLookup;
    /** Changes the links, returning how many were added or removed. */
    readonly changeLinks: (
      target: ReferenceTarget,
      ids: readonly string[],
      attach: boolean,
    ) => Query<number>;
    readonly insertTemplate: (
      values: Pick<TemplateRow, "id" | "projectId" | "title" | "content" | "typeId">,
    ) => Query<void>;
    readonly updateTemplate: (
      id: string,
      changes: Pick<TemplateRow, "version"> &
        Partial<Pick<TemplateRow, "title" | "content" | "typeId" | "archivedAt">>,
    ) => Query<void>;
    readonly issueEdits: Pick<IssueEditStore, "updateLockedIssue" | "recordActivity">;
    readonly bumpProject: (projectId: string, version: number) => Query<void>;
  };

export type FavouriteEdits = Pick<ProjectDocumentReads, "documents"> & {
  readonly setFavourite: (id: string, place?: Place) => Query<void>;
  readonly removeFavourite: (id: string) => Query<void>;
};

export type ProjectDocumentStore = {
  readonly reads: <A, E>(
    member: Member,
    work: (reads: ProjectDocumentReads) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ReadError | SqlError>;
  /**
   * Holds the write lock for the whole change: PostgreSQL's organisation row lock, or BEGIN
   * IMMEDIATE. The caller is read again under the lock.
   */
  readonly transaction: <A, E>(
    member: Member,
    work: (tx: ProjectDocumentEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ReadError | SqlError>;
  readonly favouritesTransaction: <A, E>(
    member: Member,
    work: (tx: FavouriteEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ReadError | SqlError>;
};
