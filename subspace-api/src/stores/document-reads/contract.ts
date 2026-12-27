import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { InboxCursorAnchor } from "../../paging";
import type { problem } from "../../problems";
import type {
  documentRevisions,
  documents,
  issueDocuments,
  issues,
  reviewKinds,
  users,
} from "../../schema";
import type { DocumentType } from "../document-types/contract";
import type { DocumentRevisionReads } from "../documents/contract";

export type ReviewKindValue = (typeof reviewKinds)[number];
export type DocumentRecord = typeof issueDocuments.$inferSelect &
  Pick<typeof documents.$inferSelect, "authorId" | "version" | "archivedAt" | "createdAt"> & {
    readonly issueId: string;
    readonly documentTypeId: string | null;
    readonly currentRevision: number;
  };
export type RevisionRecord = typeof documentRevisions.$inferSelect;
export type UserRecord = typeof users.$inferSelect;

export type DocumentRow = {
  readonly doc: DocumentRecord;
  readonly rev: RevisionRecord;
  /** The person who created the document. Its revision names the one who last saved it. */
  readonly author: UserRecord;
  readonly documentType: DocumentType | null;
};
export type RevisionRow = { readonly rev: RevisionRecord; readonly author: UserRecord };
export type DocumentMetadataRow = Omit<DocumentRow, "rev"> & {
  readonly rev: Pick<RevisionRecord, "id" | "title" | "authorId" | "createdAt">;
};
export type RevisionMetadataRow = {
  readonly rev: Pick<RevisionRecord, "number" | "title" | "createdAt" | "note">;
  readonly author: UserRecord;
};
export type DocumentFilter = {
  readonly type?: ReviewKindValue;
  readonly documentTypeId?: string;
  readonly includeArchived: boolean;
  /** Literal text to find in the current title or content. */
  readonly search?: string;
};
export type IssueRow = typeof issues.$inferSelect;

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError | ReturnType<typeof problem>>;

/**
 * Document reads for one caller, on a database handle or the caller's transaction. Every read applies
 * the caller's initiative scope. Lookups return undefined when nothing matches; the shared policy
 * turns that into the HTTP problem.
 */
export type DocumentReadStore = {
  /** The issue a reference names, when the caller can see its project. */
  readonly issue: (reference: string) => Query<IssueRow | undefined>;
  readonly projectDocuments: (
    reference: string,
    search: string,
    anchor: InboxCursorAnchor | undefined,
    take: number,
  ) => Query<{
    rows: readonly (DocumentMetadataRow & { issueReference: string })[];
  }>;
  readonly document: (reference: string) => Query<DocumentRow | undefined>;
  /** Every match, or with a page, `take` of them, newest first, from the one after `after`. */
  readonly issueDocuments: (
    issueId: string,
    filter: DocumentFilter,
    page?: { readonly after?: InboxCursorAnchor; readonly take: number },
  ) => Query<DocumentMetadataRow[]>;
  readonly revisions: (documentId: string, number: number) => Query<RevisionRow[]>;
  readonly revisionMetadata: (documentId: string) => Query<RevisionMetadataRow[]>;
  /** For a document that `document` or `issueDocuments` returned. They check no access themselves. */
  readonly history: DocumentRevisionReads;
};
