import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import { documentConflict, problem } from "../../problems";
import { readTypeWith } from "../../project-documents/types";
import { newDocumentHome } from "./access";
import { reviewRequired } from "./review-queries";
import type {
  DocumentHome,
  DocumentPlace,
  DocumentRow,
  DocumentStorage,
  ProjectDocumentEdits,
  ReferenceHost,
  ReferenceKind,
} from "./contract";
import { referenceHost, requireHostVersion, requireReferenceWrite } from "./rights";

const maxVersion = 2147483647;
const revisionLimit = () => problem(409, "The document revision limit has been reached.");

/** The type a write asks for. A missing one keeps the current type, retired or not. */
export function requestedType(
  tx: ProjectDocumentEdits,
  requested: string | null | undefined,
  current: string | null = null,
) {
  const id = requested === undefined ? current : (requested?.toLowerCase() ?? null);
  return id === null || id === current
    ? Effect.succeed(id)
    : Effect.map(
        readTypeWith(tx.documentType, tx.actor, id, () => documentFieldProblem("documentTypeId")),
        (type) => type.id,
      );
}

export const requireVersion = (document: Pick<DocumentRow, "version">, version: number) =>
  document.version === version
    ? Effect.void
    : Effect.fail(problem(409, "The document version is stale.", document.version));

export const requireActive = (document: Pick<DocumentRow, "archivedAt">) =>
  document.archivedAt ? Effect.fail(documentConflict()) : Effect.void;

type NewText = {
  readonly title: string;
  readonly content: string;
  readonly note?: string | null;
  readonly restoredFromNumber?: number;
  readonly authorId?: string;
};
export type DocumentChange = Partial<
  DocumentPlace & Pick<DocumentRow, "parentId" | "rank" | "typeId" | "archivedAt" | "archivedById">
> & {
  /** New text, which becomes the current revision. */
  readonly text?: NewText;
};

/** The one step that changes a stored document, so that its version and revision move together. */
export function changeStoredDocument(
  tx: Pick<DocumentStorage, "insertRevision" | "updateDocument">,
  document: Pick<DocumentRow, "id" | "version" | "revisionNumber">,
  { text, ...columns }: DocumentChange,
) {
  return Effect.gen(function* () {
    const { id, version, revisionNumber } = document;
    if (version === maxVersion || (text && revisionNumber === maxVersion))
      return yield* Effect.fail(revisionLimit());
    if (text) yield* tx.insertRevision({ documentId: id, number: revisionNumber + 1, ...text });
    yield* tx.updateDocument(id, {
      ...columns,
      ...(text && { revisionNumber: revisionNumber + 1 }),
      version: version + 1,
    });
  });
}

/** A save of a core document. Its editor follows it from now on, and its followers hear of new text. */
export function saveStoredDocument(
  tx: ProjectDocumentEdits,
  document: DocumentRow,
  change: Pick<DocumentChange, "typeId" | "text">,
) {
  return Effect.gen(function* () {
    if (change.text && (yield* reviewRequired(tx, document)))
      return yield* Effect.fail(
        problem(409, "Save a draft and request review before publishing this document."),
      );
    yield* publishStoredDocument(tx, document, change);
  });
}

/** Only an approved snapshot or a save that passed the home policy check reaches here. */
export function publishStoredDocument(
  tx: ProjectDocumentEdits,
  document: DocumentRow,
  change: Pick<DocumentChange, "typeId" | "text">,
) {
  return Effect.gen(function* () {
    yield* changeStoredDocument(tx, document, change);
    yield* tx.follow(document.id);
    if (!change.text) return;
    yield* tx.announce({
      documentId: document.id,
      title: change.text.title,
      commentId: null,
      action: "revision.created",
      reviewed: change.text.authorId !== undefined,
    });
  });
}

/** Changes the host once, after a batch changed at least one link. */
function updateHost(tx: ProjectDocumentEdits, host: ReferenceHost) {
  switch (host.kind) {
    case "project":
      return tx.bumpProject(host.row.id, host.row.version + 1);
    case "issue":
      return Effect.andThen(
        tx.issueEdits.updateLockedIssue(host.row.id, { version: host.row.version + 1 }),
        tx.issueEdits.recordActivity(tx.actor, host.row.id, "issue.changed", {
          fields: ["documentReferences"],
        }),
      );
  }
}

/** Adds or removes links, raising the host's version once when any of them changed. */
export function changeLinks(
  tx: ProjectDocumentEdits,
  host: ReferenceHost,
  ids: readonly string[],
  attach: boolean,
) {
  return Effect.gen(function* () {
    const target = { kind: host.kind, id: host.row.id };
    const changed = (yield* tx.changeLinks(target, ids, attach)) > 0;
    if (changed) yield* updateHost(tx, host);
    return { target, version: host.row.version + Number(changed), changed };
  });
}

/** Project pages and private drafts find a document through its link, so a new project home adds one. */
export const linkToProject = (
  tx: ProjectDocumentEdits,
  projectId: string,
  documentIds: readonly string[],
) =>
  Effect.flatMap(referenceHost(tx, "project", projectId), (host) =>
    changeLinks(tx, host, documentIds, true),
  );

/** Creates the document with its first revision, follows it and links it to each specified host. */
export function createStoredDocument(
  tx: ProjectDocumentEdits,
  {
    home,
    parentId = null,
    typeId,
    host,
    title,
    content,
  }: NewText & {
    readonly home: DocumentHome;
    readonly parentId?: string | null;
    readonly typeId: string | null;
    readonly host?: ReferenceHost;
  },
  id: string = crypto.randomUUID(),
) {
  return Effect.gen(function* () {
    const rank = yield* tx.allocateRank(home, parentId);
    yield* tx.insertDocument({ id, typeId, parentId, rank, ...newDocumentHome(home) });
    yield* tx.insertRevision({ documentId: id, number: 1, title, content });
    yield* tx.follow(id);
    if (home.kind === "project") yield* linkToProject(tx, home.id, [id]);
    if (host) yield* changeLinks(tx, host, [id], true);
    return id;
  });
}

/** Changes a host's links to documents the caller can read. */
export function changeReferences<E>(
  tx: ProjectDocumentEdits,
  kind: ReferenceKind,
  reference: string,
  input: { readonly version: number; readonly documentIds: readonly string[] },
  attach: boolean,
  refuseArchived: () => E,
) {
  return Effect.gen(function* () {
    const host = yield* referenceHost(tx, kind, reference);
    yield* requireReferenceWrite(tx, host);
    yield* requireHostVersion(host, input.version);
    const ids = input.documentIds.map((id) => id.toLowerCase());
    const rows = yield* tx.documents({ ids });
    if (rows.length !== ids.length)
      return yield* Effect.fail(problem(404, "A document was not found."));
    if (attach && rows.some(({ document }) => document.archivedAt))
      return yield* Effect.fail(refuseArchived());
    return yield* changeLinks(tx, host, ids, attach);
  });
}
