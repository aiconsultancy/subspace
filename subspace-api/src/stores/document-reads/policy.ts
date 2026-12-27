import { Effect } from "effect";
import { byKey, page, readInboxCursor, cursorAfter } from "../../paging";
import { person } from "../../projects";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull, isUuid } from "../../validation";
import type {
  DocumentReadStore,
  DocumentRow,
  DocumentMetadataRow,
  ReviewKindValue,
  RevisionRow,
  RevisionMetadataRow,
} from "./contract";

type DocumentReference = { readonly kind: "id" | "reference"; readonly value: string };
export type DocumentListQuery = {
  readonly limit?: number;
  readonly cursor?: string;
  readonly type?: ReviewKindValue;
  readonly includeArchived?: boolean;
};
export type RevisionListQuery = { readonly limit?: number; readonly cursor?: string };

/** A UUID matches case-insensitively; any other reference matches its upper-case form. */
export function documentReference(reference: string): DocumentReference {
  return isUuid(reference)
    ? { kind: "id", value: reference }
    : { kind: "reference", value: reference.toUpperCase() };
}

const documentMetadataDto = ({ doc, rev, author }: DocumentMetadataRow) => ({
  id: doc.id,
  issueId: doc.issueId,
  reference: doc.reference,
  type: doc.type,
  subtype: doc.subtype,
  documentTypeId: doc.documentTypeId,
  title: rev.title,
  content: undefined,
  revision: doc.currentRevision,
  authorUserId: author.id,
  author: person(author)!,
  createdAt: dateTime(doc.createdAt),
  updatedAt: dateTime(doc.updatedAt),
  archived: Boolean(doc.archivedAt),
  archivedAt: dateTimeOrNull(doc.archivedAt),
});

export const docDto = (row: DocumentRow) => ({
  ...documentMetadataDto(row),
  content: row.rev.content,
});

const revisionMetadataDto = ({ rev, author }: RevisionMetadataRow) => ({
  number: rev.number,
  title: rev.title,
  authorUserId: author.id,
  author: person(author)!,
  createdAt: dateTime(rev.createdAt),
  note: rev.note,
  content: undefined,
});

const revisionDto = (row: RevisionRow) => ({
  ...revisionMetadataDto(row),
  content: row.rev.content,
});

export const documentKey = ({ doc }: DocumentMetadataRow) =>
  `${String(Number.MAX_SAFE_INTEGER - doc.createdAt.valueOf()).padStart(16, "0")}:${doc.id}`;
const revisionKey = ({ rev }: RevisionMetadataRow) =>
  String(2147483647 - rev.number).padStart(10, "0");

export const requireIssue = (store: Pick<DocumentReadStore, "issue">, reference: string) =>
  Effect.flatMap(store.issue(reference), (issue) =>
    issue ? Effect.succeed(issue) : Effect.fail(problem(404, "Issue not found.")),
  );

export function requireDocument(store: Pick<DocumentReadStore, "document">, reference: string) {
  return Effect.flatMap(store.document(reference), (row) =>
    row ? Effect.succeed(row) : Effect.fail(problem(404, "Document not found.")),
  );
}

export function requireRevisionRow(
  store: Pick<DocumentReadStore, "document" | "revisions">,
  reference: string,
  number: number,
) {
  return Effect.gen(function* () {
    const { doc } = yield* requireDocument(store, reference);
    const [row] = yield* store.revisions(doc.id, number);
    if (!row) return yield* Effect.fail(problem(404, "Document revision not found."));
    return { doc, row };
  });
}

export function requireRevision(store: DocumentReadStore, reference: string, number: number) {
  return Effect.map(requireRevisionRow(store, reference, number), ({ row }) => revisionDto(row));
}

export function listDocumentsWith(
  store: DocumentReadStore,
  organisationId: string,
  reference: string,
  query: DocumentListQuery,
) {
  return Effect.gen(function* () {
    const includeArchived = Boolean(query.includeArchived);
    const issue = yield* requireIssue(store, reference);
    const rows = yield* store.issueDocuments(issue.id, { type: query.type, includeArchived });
    const result = yield* page(
      rows.sort(byKey(documentKey)),
      {
        org: organisationId,
        documents: issue.id,
        type: query.type,
        includeArchived,
      },
      documentKey,
      query.limit,
      query.cursor,
    );
    return {
      ...result,
      items: result.items.map(documentMetadataDto),
    };
  });
}

export function listRevisionsWith(
  store: DocumentReadStore,
  organisationId: string,
  reference: string,
  query: RevisionListQuery,
) {
  return Effect.gen(function* () {
    const { doc } = yield* requireDocument(store, reference);
    const rows = yield* store.revisionMetadata(doc.id);
    const result = yield* page(
      [...rows].sort(byKey(revisionKey)),
      { org: organisationId, doc: doc.id },
      revisionKey,
      query.limit,
      query.cursor,
    );
    return {
      ...result,
      items: result.items.map(revisionMetadataDto),
    };
  });
}

export function listProjectIssueDocumentsWith(
  store: DocumentReadStore,
  organisationId: string,
  reference: string,
  query: RevisionListQuery & { readonly q?: string },
) {
  return Effect.gen(function* () {
    const search = query.q?.trim() ?? "";
    const scope = { org: organisationId, issueDocumentsFor: reference, search };
    const anchor = yield* readInboxCursor(scope, query.cursor);
    const limit = query.limit ?? 50;
    const { rows } = yield* store.projectDocuments(reference, search, anchor, limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      nextCursor: last && rows.length > limit ? cursorAfter(scope, documentKey(last)) : null,
      items: items.map((row) => ({
        ...documentMetadataDto(row),
        issueReference: row.issueReference,
      })),
    };
  });
}
