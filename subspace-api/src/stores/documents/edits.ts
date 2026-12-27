import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type {
  MoveDocument,
  NewCoreDocument,
  RestoreRevision,
  SaveDocument,
  ArchiveDocumentQuery,
  SetDocumentParent,
} from "../../core-documents/schemas";
import type { Member } from "../../identity";
import type { ChangeReferences } from "../../project-documents/records";
import { readTypeWith } from "../../project-documents/types";
import { problem } from "../../problems";
import { unixLines } from "../../validation";
import { documentHome, newDocumentHome } from "./access";
import {
  changeReferences,
  changeStoredDocument,
  createStoredDocument,
  saveStoredDocument,
  linkToProject,
  requireActive,
  requireVersion,
} from "./changes";
import type {
  DocumentHome,
  ProjectDocumentEdits,
  ProjectDocumentStore,
  ReferenceKind,
} from "./contract";
import { currentRevision, documentDetail, requireDocument } from "./documents";
import {
  referenceHost,
  requireCreationRights,
  requireDocumentEditor,
  requireHomeManager,
  requireHostVersion,
} from "./rights";
import { archivePage, requireParent, sameHome, treeDocument, unarchivePage } from "./nesting";
import { requireRevision } from "./summaries";
import { siblingPlace } from "../sibling-ranks";

/** The answer to a save. Core documents have no mentions yet, so nobody is ever told of one. */
const saved = (
  tx: ProjectDocumentEdits,
  id: string,
  outcome: "created" | "updated" | "unchanged",
) =>
  Effect.map(documentDetail(tx, id), (document) => ({
    document,
    outcome,
    mentionOutcome: { notified: [], notNotified: [] },
  }));

const requireActiveType = (tx: ProjectDocumentEdits, id: string) =>
  Effect.map(
    readTypeWith(tx.documentType, tx.actor, id, () => documentFieldProblem("documentTypeId")),
    (type) => type.id,
  );

const homeNamed = (home: typeof MoveDocument.Type.home): DocumentHome => ({
  kind: home.kind,
  id: (home.kind === "project" ? home.projectId : home.initiativeId).toLowerCase(),
});

export function createDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  {
    title,
    content,
    documentTypeId,
    home: named,
    parentId,
    referenceContext,
  }: typeof NewCoreDocument.Type,
) {
  const target = referenceContext?.target;
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const specified = named ? homeNamed(named) : null;
      const parent = parentId ? yield* requireParent(tx, parentId, specified) : null;
      const home =
        parent?.home ??
        specified ??
        (target?.kind === "project"
          ? { kind: "project" as const, id: target.id.toLowerCase() }
          : null);
      if (!home) return yield* Effect.fail(documentFieldProblem("home"));
      const host = target && (yield* referenceHost(tx, target.kind, target.id));
      yield* requireCreationRights(tx, home, host);
      if (host && referenceContext) yield* requireHostVersion(host, referenceContext.version);
      const typeId = documentTypeId ? yield* requireActiveType(tx, documentTypeId) : null;
      const id = yield* createStoredDocument(tx, {
        home,
        parentId: parent?.id,
        typeId,
        host,
        title,
        content: content ?? "",
      });
      return yield* saved(tx, id, "created");
    }),
  );
}

export function saveDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { title, content, version, documentTypeId }: typeof SaveDocument.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(tx, id);
      yield* requireDocumentEditor(tx, document);
      yield* requireVersion(document, version);
      yield* requireActive(document);
      // A document keeps a type that was retired after it was chosen.
      const typeId =
        documentTypeId === undefined || documentTypeId?.toLowerCase() === document.typeId
          ? document.typeId
          : documentTypeId && (yield* requireActiveType(tx, documentTypeId));
      const current = yield* currentRevision(tx, document);
      const sameText = current.title === title && unixLines(current.content) === content;
      if (sameText && typeId === document.typeId) return yield* saved(tx, document.id, "unchanged");
      yield* saveStoredDocument(tx, document, {
        typeId,
        text: sameText ? undefined : { title, content },
      });
      return yield* saved(tx, document.id, "updated");
    }),
  );
}

export function archiveDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  archive: boolean,
  children?: typeof ArchiveDocumentQuery.Type.children,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const row = yield* requireDocument(tx, id);
      const { document } = row;
      yield* requireHomeManager(tx, [documentHome(document)]);
      if (archive !== (document.archivedAt !== null))
        yield* archive ? archivePage(tx, row, children) : unarchivePage(tx, document);
      return yield* documentDetail(tx, document.id);
    }),
  );
}

export function restoreRevisionWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  revisionId: string,
  { version }: typeof RestoreRevision.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(tx, id);
      yield* requireDocumentEditor(tx, document);
      yield* requireVersion(document, version);
      yield* requireActive(document);
      const { number, title, content } = yield* requireRevision(
        tx.revision(document.id, { id: revisionId }),
      );
      if (number === document.revisionNumber)
        return yield* Effect.fail(problem(400, "This is already the current revision."));
      yield* saveStoredDocument(tx, document, {
        text: { title, content, restoredFromNumber: number },
      });
      return yield* saved(tx, document.id, "updated");
    }),
  );
}

export function setDocumentParentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { version, parentId, position }: typeof SetDocumentParent.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const document = yield* treeDocument(tx, id, "reference");
      const home = documentHome(document);
      if (!home)
        return yield* Effect.fail(
          documentFieldProblem(
            "parentId",
            "Give this document a home before nesting or ordering it.",
          ),
        );
      yield* requireDocumentEditor(tx, document);
      yield* requireVersion(document, version);
      yield* requireActive(document);
      const parent = parentId ? (yield* requireParent(tx, parentId, home, document)).id : null;
      if (parent === document.parentId && !position)
        return yield* saved(tx, document.id, "unchanged");
      const place = position && siblingPlace(position);
      const rank = yield* tx.allocateRank(home, parent, place, document.id);
      yield* changeStoredDocument(tx, document, { parentId: parent, rank });
      return yield* saved(tx, document.id, "updated");
    }),
  );
}

/** Moves the entire subtree. Its links stay, and a new project home links every page. */
export function moveDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { home: named, version }: typeof MoveDocument.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(tx, id);
      const current = documentHome(document);
      const home = homeNamed(named);
      yield* requireHomeManager(tx, [current, home]);
      yield* requireVersion(document, version);
      if (sameHome(current, home)) return yield* saved(tx, document.id, "unchanged");
      const rank = yield* tx.allocateRank(home, null);
      const pages = yield* tx.subtree(document.id);
      for (const page of pages)
        yield* changeStoredDocument(tx, page, {
          ...newDocumentHome(home),
          ...(page.id === document.id && { parentId: null, rank }),
        });
      const ids = pages.map((page) => page.id);
      if (home.kind === "project") yield* linkToProject(tx, home.id, ids);
      return yield* saved(tx, document.id, "updated");
    }),
  );
}

export function changeDocumentReferencesWith(
  store: ProjectDocumentStore,
  member: Member,
  kind: ReferenceKind,
  reference: string,
  input: typeof ChangeReferences.Type,
  attach: boolean,
) {
  return store.transaction(member, (tx) =>
    Effect.map(
      changeReferences(tx, kind, reference, input, attach, () =>
        documentFieldProblem("documentIds", "Unarchive a document before linking it."),
      ),
      ({ target, version, changed }) => ({
        orgId: tx.actor.organisationId,
        target,
        version,
        outcome: changed ? ("updated" as const) : ("unchanged" as const),
      }),
    ),
  );
}
