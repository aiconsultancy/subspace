import { Effect } from "effect";
import { problem } from "../../problems";
import { newDocumentHome } from "./access";
import type { DocumentHome, DocumentRow, ProjectDocumentEdits, ProjectRow } from "./contract";
import { requireProjectManager } from "./rights";

const maxVersion = 2147483647;
export const revisionLimit = () => problem(409, "The document revision limit has been reached.");

type NewText = {
  readonly title: string;
  readonly content: string;
  readonly restoredFromNumber?: number;
};
type Change = Partial<Pick<DocumentRow, "typeId" | "archivedAt" | "archivedById">> & {
  readonly home?: DocumentHome;
  /** New text, which becomes the current revision. */
  readonly text?: NewText;
};

/** The one step that changes a stored document, so that its version and revision move together. */
export function changeStoredDocument(
  tx: ProjectDocumentEdits,
  document: Pick<DocumentRow, "id" | "version" | "revisionNumber">,
  { home, text, ...columns }: Change,
) {
  return Effect.gen(function* () {
    const { id, version, revisionNumber } = document;
    if (version === maxVersion || (text && revisionNumber === maxVersion))
      return yield* Effect.fail(revisionLimit());
    if (text) yield* tx.insertRevision({ documentId: id, number: revisionNumber + 1, ...text });
    yield* tx.updateDocument(id, {
      ...columns,
      ...(home && newDocumentHome(home)),
      ...(text && { revisionNumber: revisionNumber + 1 }),
      version: version + 1,
    });
  });
}

/** Adds or removes links, raising the project's version once when any of them changed. */
export function changeLinks(
  tx: ProjectDocumentEdits,
  project: ProjectRow,
  ids: readonly string[],
  attach: boolean,
) {
  return Effect.gen(function* () {
    const changed = yield* attach
      ? tx.attachDocuments(project.id, ids)
      : tx.detachDocuments(project.id, ids);
    if (!changed) return { version: project.version, changed: false };
    yield* tx.bumpProject(project.id, project.version + 1);
    return { version: project.version + 1, changed: true };
  });
}

/** Project pages and private drafts find a document through its link, so a project home has one. */
export const linkToProject = (tx: ProjectDocumentEdits, projectId: string, documentId: string) =>
  Effect.flatMap(tx.project(projectId), ({ project }) =>
    changeLinks(tx, project, [documentId], true),
  );

/** Creates the document with its first revision and links it to the projects. Returns its ID. */
export function createStoredDocument(
  tx: ProjectDocumentEdits,
  {
    home,
    typeId,
    projectIds,
    title,
    content,
  }: NewText & {
    readonly home: DocumentHome;
    readonly typeId: string | null;
    readonly projectIds: ReadonlySet<string>;
  },
) {
  return Effect.gen(function* () {
    const id = crypto.randomUUID();
    yield* tx.insertDocument({ id, typeId, ...newDocumentHome(home) });
    yield* tx.insertRevision({ documentId: id, number: 1, title, content });
    yield* Effect.forEach(projectIds, (projectId) => linkToProject(tx, projectId, id), {
      discard: true,
    });
    return id;
  });
}

export const requireProjectVersion = (project: ProjectRow, version: number) =>
  project.version === version
    ? Effect.void
    : Effect.fail(problem(409, "The project version is stale.", project.version));

/** Changes a project's links to documents the caller can read. */
export function changeReferences<E>(
  tx: ProjectDocumentEdits,
  reference: string,
  input: { readonly version: number; readonly documentIds: readonly string[] },
  attach: boolean,
  refuseArchived: () => E,
) {
  return Effect.gen(function* () {
    const project = yield* requireProjectManager(tx, reference);
    yield* requireProjectVersion(project, input.version);
    const ids = input.documentIds.map((id) => id.toLowerCase());
    const rows = yield* tx.documents({ policy: yield* tx.scope(), ids });
    if (rows.length !== ids.length)
      return yield* Effect.fail(problem(404, "A document was not found."));
    if (attach && rows.some(({ document }) => document.archivedAt))
      return yield* Effect.fail(refuseArchived());
    return { projectId: project.id, ...(yield* changeLinks(tx, project, ids, attach)) };
  });
}
