import { Effect } from "effect";
import type { IssueDocumentReviewQuery } from "../../issue-documents/schemas";
import type { Member } from "../../identity";
import { byKey, page } from "../../paging";
import { person } from "../../projects";
import { dateTime } from "../../validation";
import { requireIssueDocument } from "../document-reads/documents";
import { requireRevision } from "../documents/summaries";
import type { ModelReviewReads } from "./contract";
import { reviewKey } from "./policy";

export type DocumentReviewsRequest = [
  issue: string,
  documentId: string,
  query: typeof IssueDocumentReviewQuery.Type,
];

/** The model reviews of one issue document, or of one of its revisions, newest first. */
export function listDocumentReviewsWith(
  store: ModelReviewReads,
  member: Member,
  ...[reference, documentId, { revisionId, limit = 20, cursor }]: DocumentReviewsRequest
) {
  return Effect.gen(function* () {
    const { doc } = (yield* requireIssueDocument(store.documents, reference, documentId)).row;
    const { history } = store.documents;
    const revision =
      revisionId && (yield* requireRevision(history.revision(doc.id, { id: revisionId })));
    const rows = yield* store.reviews(doc.issueId, {
      documentId: doc.id,
      documentRevision: revision ? revision.number : undefined,
    });
    const { items, nextCursor } = yield* page(
      rows.sort(byKey(reviewKey)),
      {
        org: member.organisationId,
        issueDocumentReviews: doc.id,
        revision: revision ? revision.id : undefined,
      },
      reviewKey,
      limit,
      cursor,
    );
    // A review of a document always names the number of the revision that it read.
    const revisionIds = yield* history.revisionIds(
      doc.id,
      items.map(({ row }) => row.documentRevision!),
    );
    return {
      items: items.map(({ row, author }) => ({
        id: row.id,
        revisionId: revisionIds.get(row.documentRevision!)!,
        revisionNumber: row.documentRevision!,
        verdict: row.verdict,
        declaredModel: row.model,
        reasoning: row.reasoning,
        note: row.notes,
        submittedBy: person(author)!,
        submittedAt: dateTime(row.createdAt),
      })),
      nextCursor,
      totalCount: rows.length,
    };
  });
}
