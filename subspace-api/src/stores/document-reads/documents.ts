import { Effect } from "effect";
import type { IssueDocumentQuery, IssueDocumentReviewQuery } from "../../issue-documents/schemas";
import { systemTypes } from "../../issue-documents/types";
import type { Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { dateTime } from "../../validation";
import type { RevisionRow } from "../documents/contract";
import { type People, peopleNamed, requireRevision, revisionPage } from "../documents/summaries";
import type {
  DocumentMetadataRow,
  DocumentReadStore,
  DocumentRecord,
  DocumentRow,
} from "./contract";
import { requireDocument, requireIssue } from "./policy";

type PageOptions = Pick<typeof IssueDocumentReviewQuery.Type, "limit" | "cursor">;

function documentSummary({ doc, rev, documentType }: DocumentMetadataRow, people: People) {
  return {
    id: doc.id,
    issueId: doc.issueId,
    reference: doc.reference,
    title: rev.title,
    version: doc.version,
    ...systemTypes[doc.type],
    customSubtypeId: documentType && documentType.id,
    customSubtypeKey: documentType && `custom:${documentType.id}`,
    customSubtypeName: documentType && documentType.name,
    subtype: doc.subtype,
    revisionId: rev.id,
    revisionNumber: doc.currentRevision,
    lastSavedBy: people(rev.authorId)!,
    lastSavedAt: dateTime(rev.createdAt),
    createdAt: dateTime(doc.createdAt),
    archived: doc.archivedAt !== null,
  };
}

export const issueDocumentDetail = (store: DocumentReadStore, row: DocumentRow) =>
  Effect.map(peopleNamed(store.history, [row.rev.authorId]), (people) => ({
    ...documentSummary(row, people),
    body: row.rev.content,
    media: [],
  }));

/** The issue that the reference names and one of its documents, when the caller can read both. */
export function requireIssueDocument(
  store: DocumentReadStore,
  reference: string,
  documentId: string,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    const row = yield* requireDocument(store, documentId);
    if (row.doc.issueId !== issue.id)
      return yield* Effect.fail(problem(404, "Document not found."));
    return { issue, row };
  });
}

export const issueDocumentWith = (store: DocumentReadStore, reference: string, id: string) =>
  Effect.flatMap(requireIssueDocument(store, reference, id), ({ row }) =>
    issueDocumentDetail(store, row),
  );

/** The issue's documents by ID, which stays the same however they change. */
export function listIssueDocumentsWith(
  store: DocumentReadStore,
  member: Member,
  reference: string,
  { limit = 20, cursor, ...query }: typeof IssueDocumentQuery.Type,
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    const filter = {
      type: query.systemTypeId,
      documentTypeId: query.customSubtypeId,
      includeArchived: query.includeArchived ?? false,
      search: query.q,
    };
    const scope = { ...filter, org: member.organisationId, issueDocuments: issue.id };
    const after = yield* cursorAnchor(scope, cursor);
    const found = yield* store.issueDocuments(issue.id, filter, { after, take: limit + 1 });
    const rows = found.slice(0, limit);
    const people = yield* peopleNamed(
      store.history,
      rows.map(({ rev }) => rev.authorId),
    );
    const last = rows.at(-1);
    return {
      items: rows.map((row) => documentSummary(row, people)),
      nextCursor: last && found.length > limit ? cursorAfter(scope, last.doc.id) : null,
    };
  });
}

const revisionSummary = (
  { id, number, title, note, authorId, createdAt }: RevisionRow,
  doc: DocumentRecord,
  people: People,
) => ({
  id,
  issueId: doc.issueId,
  documentId: doc.id,
  number,
  title,
  note,
  savedBy: people(authorId)!,
  savedAt: dateTime(createdAt),
});

export function issueDocumentRevisionsWith(
  store: DocumentReadStore,
  member: Member,
  reference: string,
  documentId: string,
  { limit = 20, cursor }: PageOptions,
) {
  return Effect.gen(function* () {
    const { doc } = (yield* requireIssueDocument(store, reference, documentId)).row;
    const { rows, nextCursor } = yield* revisionPage(
      store.history,
      { id: doc.id, revisionNumber: doc.currentRevision },
      { org: member.organisationId, issueDocumentRevisions: doc.id },
      limit,
      cursor,
    );
    const people = yield* peopleNamed(
      store.history,
      rows.map((row) => row.authorId),
    );
    return { items: rows.map((row) => revisionSummary(row, doc, people)), nextCursor };
  });
}

export function issueDocumentRevisionWith(
  store: DocumentReadStore,
  reference: string,
  documentId: string,
  revisionId: string,
) {
  return Effect.gen(function* () {
    const { doc, rev } = (yield* requireIssueDocument(store, reference, documentId)).row;
    const revision = yield* requireRevision(store.history.revision(doc.id, { id: revisionId }));
    const people = yield* peopleNamed(store.history, [revision.authorId]);
    return {
      ...revisionSummary(revision, doc, people),
      body: revision.content,
      media: [],
      currentDocumentVersion: doc.version,
      currentRevisionId: rev.id,
      currentRevisionNumber: doc.currentRevision,
    };
  });
}
