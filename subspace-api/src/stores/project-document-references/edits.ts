import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type {
  MoveDocument,
  NewCoreDocument,
  RestoreRevision,
  SaveDocument,
} from "../../core-documents/schemas";
import type { Member } from "../../identity";
import type { ChangeReferences } from "../../project-documents/records";
import { documentConflict, problem } from "../../problems";
import { unixLines } from "../../validation";
import { documentHome } from "./access";
import {
  changeReferences,
  changeStoredDocument,
  createStoredDocument,
  linkToProject,
} from "./changes";
import type {
  DocumentHome,
  DocumentRow,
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
import { requireRevision } from "./summaries";

const requireVersion = (document: DocumentRow, version: number) =>
  document.version === version
    ? Effect.void
    : Effect.fail(problem(409, "The document version is stale.", document.version));

const requireActive = (document: DocumentRow) =>
  document.archivedAt ? Effect.fail(documentConflict()) : Effect.void;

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

function requireActiveType(tx: ProjectDocumentEdits, id: string) {
  return Effect.gen(function* () {
    const type = yield* tx.documentType(tx.actor.organisationId, id);
    if (!type?.isActive) return yield* Effect.fail(documentFieldProblem("documentTypeId"));
    return type.id;
  });
}

const homeNamed = (home: typeof MoveDocument.Type.home): DocumentHome => ({
  kind: home.kind,
  id: (home.kind === "project" ? home.projectId : home.initiativeId).toLowerCase(),
});

export function createDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  { title, content, documentTypeId, home: named, referenceContext }: typeof NewCoreDocument.Type,
) {
  const target = referenceContext?.target;
  const home = named
    ? homeNamed(named)
    : target?.kind === "project"
      ? { kind: "project" as const, id: target.id.toLowerCase() }
      : undefined;
  if (!home) return Effect.fail(documentFieldProblem("home"));
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const host = target && (yield* referenceHost(tx, target.kind, target.id));
      yield* requireCreationRights(tx, home, host);
      if (host && referenceContext) yield* requireHostVersion(host, referenceContext.version);
      const typeId = documentTypeId ? yield* requireActiveType(tx, documentTypeId) : null;
      const hosts = host ? [host] : [];
      if (home.kind === "project" && !(host?.kind === "project" && host.row.id === home.id))
        hosts.push(yield* referenceHost(tx, "project", home.id));
      const id = yield* createStoredDocument(tx, {
        home,
        typeId,
        hosts,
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
      yield* changeStoredDocument(tx, document, {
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
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(tx, id);
      yield* requireHomeManager(tx, [documentHome(document)]);
      if (archive !== (document.archivedAt !== null))
        yield* changeStoredDocument(tx, document, {
          archivedAt: archive ? new Date() : null,
          archivedById: archive ? tx.actor.id : null,
        });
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
      yield* changeStoredDocument(tx, document, {
        text: { title, content, restoredFromNumber: number },
      });
      return yield* saved(tx, document.id, "updated");
    }),
  );
}

/** Moves a document, archived or not. Its links stay, and a new project home adds its own. */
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
      if (current?.kind === home.kind && current.id === home.id)
        return yield* saved(tx, document.id, "unchanged");
      yield* changeStoredDocument(tx, document, { home });
      if (home.kind === "project") yield* linkToProject(tx, home.id, document.id);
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
