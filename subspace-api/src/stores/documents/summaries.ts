import { Effect } from "effect";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { dateTimeOrNull } from "../../validation";
import type { DocumentRow, DocumentSummary, ProjectDocumentReads, Query } from "./contract";

/** The fields every route gives a document, under the same names. */
export function documentSummary({ document, title, documentType }: DocumentSummary) {
  return {
    id: document.id,
    title,
    revisionNumber: document.revisionNumber,
    version: document.version,
    archivedAt: dateTimeOrNull(document.archivedAt),
    documentType: documentType
      ? { id: documentType.id, name: documentType.name, isActive: documentType.isActive }
      : null,
  };
}

export const requireRevision = <A>(
  revision: Query<A | undefined>,
  missing = () => problem(404, "Document revision not found."),
) => Effect.flatMap(revision, (row) => (row ? Effect.succeed(row) : Effect.fail(missing())));

/** A document's revisions, newest first. */
export function revisionPage(
  reads: ProjectDocumentReads,
  { id, revisionNumber }: Pick<DocumentRow, "id" | "revisionNumber">,
  scope: object,
  limit: number,
  cursor?: string,
) {
  return Effect.gen(function* () {
    const anchor = yield* cursorAnchor(scope, cursor);
    const before = anchor === undefined ? revisionNumber + 1 : Number(anchor);
    if (!Number.isInteger(before) || before < 1 || before > revisionNumber + 1)
      return yield* Effect.fail(problem(400, "Invalid revision cursor."));
    const found = yield* reads.revisions(id, before - 1, limit + 1);
    const rows = found.slice(0, limit);
    const last = rows.at(-1);
    return {
      rows,
      nextCursor: last && found.length > limit ? cursorAfter(scope, String(last.number)) : null,
    };
  });
}
