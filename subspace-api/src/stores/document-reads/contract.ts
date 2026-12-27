import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { problem } from "../../problems";
import type {
  documentRevisions,
  documents,
  issueDocuments,
  reviewKinds,
  users,
} from "../../schema";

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
  readonly author: UserRecord;
};
export type RevisionRow = { readonly rev: RevisionRecord; readonly author: UserRecord };
export type DocumentMetadataRow = Omit<DocumentRow, "rev"> & {
  readonly rev: Pick<RevisionRecord, "title">;
};
export type RevisionMetadataRow = {
  readonly rev: Pick<RevisionRecord, "number" | "title" | "createdAt" | "note">;
  readonly author: UserRecord;
};
export type DocumentFilter = { readonly type?: ReviewKindValue; readonly includeArchived: boolean };
export type IssueDocuments = {
  readonly issueId: string;
  readonly rows: readonly DocumentMetadataRow[];
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError | ReturnType<typeof problem>>;

/**
 * Document reads for one caller, on a database handle or the caller's transaction. Every read applies
 * the caller's initiative scope. Lookups return undefined when nothing matches; the shared policy
 * turns that into the HTTP problem.
 */
export type DocumentReadStore = {
  readonly projectDocuments: (
    reference: string,
    search: string,
    anchor: { createdAt: Date; id: string } | undefined,
    take: number,
  ) => Query<{
    rows: readonly (DocumentMetadataRow & { issueReference: string })[];
  }>;
  readonly document: (reference: string) => Query<DocumentRow | undefined>;
  readonly issueDocuments: (
    issueReference: string,
    filter: DocumentFilter,
  ) => Query<IssueDocuments | undefined>;
  readonly revisions: (documentId: string, number: number) => Query<RevisionRow[]>;
  readonly revisionMetadata: (documentId: string) => Query<RevisionMetadataRow[]>;
};
