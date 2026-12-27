import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type { ArchiveDocumentQuery } from "../../core-documents/schemas";
import { problem, validationProblem } from "../../problems";
import { documentHome } from "./access";
import { changeStoredDocument } from "./changes";
import type { DocumentHome, DocumentRow, DocumentSummary, ProjectDocumentEdits } from "./contract";
import { findDocument } from "./documents";

const maxLevels = 5;

export const sameHome = (first: DocumentHome | null, second: DocumentHome | null) =>
  first?.kind === second?.kind && first?.id === second?.id;

/** The page that a field names. One that the caller cannot read answers as a missing one does. */
export function treeDocument(
  tx: ProjectDocumentEdits,
  reference: string,
  field: "parentId" | "reference",
) {
  return Effect.gen(function* () {
    const row = yield* findDocument(tx, reference);
    if (row) return row.document;
    if (yield* tx.issueDocument(reference))
      return yield* Effect.fail(validationProblem(field, "Issue documents cannot be nested."));
    const detail = "Document not found.";
    return yield* Effect.fail({ ...problem(404, detail), errors: { [field]: [detail] } });
  });
}

/** The parent for a new page or, with `moving`, for a page and everything below it. */
export function requireParent(
  tx: ProjectDocumentEdits,
  parentId: string,
  home: DocumentHome | null,
  moving?: DocumentRow,
) {
  return Effect.gen(function* () {
    const refuse = (message: string) => Effect.fail(documentFieldProblem("parentId", message));
    const parent = yield* treeDocument(tx, parentId, "parentId");
    const parentHome = documentHome(parent);
    if (!parentHome || (home && !sameHome(parentHome, home)))
      return yield* refuse("Choose a parent in the same project or initiative home.");
    if (parent.archivedAt) return yield* refuse("Choose a parent that is active.");
    const path = yield* tx.path(parent.id);
    if (path.some(({ id }) => id === moving?.id))
      return yield* refuse("This parent would create a loop.");
    const levels = moving ? (yield* tx.subtree(moving.id)).at(-1)!.level : 1;
    if (path.length + levels > maxLevels)
      return yield* refuse("Documents can be nested up to five levels.");
    return { id: parent.id, home: parentHome };
  });
}

/** Puts every page directly below this one in its place, in their order. */
function moveChildrenUp(
  tx: ProjectDocumentEdits,
  { id, parentId }: DocumentRow,
  home: DocumentHome,
) {
  return Effect.gen(function* () {
    const children = yield* tx.documents({ parentId: id }, { sort: "position", direction: "asc" });
    for (const { document } of children) {
      const rank = yield* tx.allocateRank(home, parentId, { side: "before", anchor: id });
      yield* changeStoredDocument(tx, document, { parentId, rank });
    }
  });
}

export function archivePage(
  tx: ProjectDocumentEdits,
  { document, childCount }: DocumentSummary,
  children?: typeof ArchiveDocumentQuery.Type.children,
) {
  return Effect.gen(function* () {
    if (childCount > 0 && !children) {
      const detail = "This document has active children. Send children=archive or children=moveUp.";
      return yield* Effect.fail({ ...problem(409, detail), errors: { children: [detail] } });
    }
    const home = documentHome(document);
    if (children === "moveUp" && home) yield* moveChildrenUp(tx, document, home);
    const pages =
      children === "archive"
        ? (yield* tx.subtree(document.id)).filter(({ active }) => active)
        : [document];
    const archived = { archivedAt: new Date(), archivedById: tx.actor.id };
    for (const page of pages) yield* changeStoredDocument(tx, page, archived);
  });
}

/** Restores one page, below its parent while that is active and otherwise at the top. */
export function unarchivePage(tx: ProjectDocumentEdits, document: DocumentRow) {
  return Effect.gen(function* () {
    const { parentId } = document;
    const home = documentHome(document);
    const detached =
      parentId !== null && !(yield* tx.countDocuments({ ids: [parentId], activeOnly: true }));
    yield* changeStoredDocument(tx, document, {
      archivedAt: null,
      archivedById: null,
      ...(detached && home && { parentId: null, rank: yield* tx.allocateRank(home, null) }),
    });
  });
}
