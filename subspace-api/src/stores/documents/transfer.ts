import { Effect } from "effect";
import { createHash } from "node:crypto";
import type {
  ExportedDocument,
  ImportDocuments,
  ImportedDocuments,
} from "../../core-documents/transfer";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { maxDocumentLength, unixLines } from "../../validation";
import { documentHome } from "./access";
import { createStoredDocument, requestedType, requireActive, saveStoredDocument } from "./changes";
import type { DocumentHome, ProjectDocumentEdits, ProjectDocumentStore } from "./contract";
import { currentRevision, requireDocument } from "./documents";
import { sameHome } from "./nesting";
import { pendingImport, queueImportedDraft, reviewRequired } from "./review";
import { requireCreationRights, requireDocumentEditor } from "./rights";
import { documentSummary, requireRevision } from "./summaries";
import { exportLinks, importLinks } from "./transfer-links";
import type { ImportReceipt } from "./transfer-queries";

type File = (typeof ImportDocuments.Type.files)[number];
type Item = (typeof ImportedDocuments.Type.items)[number];

function localType(tx: ProjectDocumentEdits, file: File, current?: string | null) {
  return Effect.gen(function* () {
    let requested = file.documentTypeId;
    if (requested === undefined && file.documentType === null) requested = null;
    if (requested === undefined && file.documentType) {
      requested = yield* tx.sourceType(file.documentType.name);
      if (!requested)
        return yield* Effect.fail(
          problem(400, "No matching document type. Supply a local documentTypeId or null."),
        );
    }
    return yield* requestedType(tx, requested, current);
  });
}

function update(
  tx: ProjectDocumentEdits,
  home: DocumentHome,
  file: File,
  content: string,
  previous: ImportReceipt,
  digest: string,
) {
  return Effect.gen(function* () {
    const { documentId, revision } = previous;
    const { document } = yield* requireDocument(tx, documentId);
    if (!sameHome(home, documentHome(document)))
      return yield* Effect.fail(problem(409, "The imported document has moved."));
    yield* requireDocumentEditor(tx, document);
    yield* requireActive(document);
    const { title, source } = file;
    const item = {
      documentId,
      path: source.path,
      revisionNumber: document.revisionNumber,
      draftNumber: null,
    };
    const pending =
      !previous.revisionNumber && previous.draftNumber
        ? yield* pendingImport(tx, document, previous.draftNumber)
        : null;
    if (revision === source.revision) {
      if (previous.digest !== digest) {
        // An export may have normalised a relative URL (for example ./guide.md to guide.md).
        const saved =
          previous.revisionNumber &&
          (yield* tx.revision(documentId, { number: previous.revisionNumber }));
        if (!saved || saved.title !== title || saved.content !== content)
          return yield* Effect.fail(
            problem(409, "This source revision was already imported with different text."),
          );
      }
      return {
        ...item,
        outcome: "unchanged" as const,
        draftNumber: pending,
      };
    }
    const typeId = yield* localType(tx, file, document.typeId);
    const current = yield* currentRevision(tx, document);
    const sameText = current.title === title && unixLines(current.content) === content;
    if (sameText && pending)
      return yield* Effect.fail(
        problem(409, "Resolve the pending import before reverting its text."),
      );
    if (sameText && typeId === document.typeId) return { ...item, outcome: "unchanged" as const };
    if (previous.base !== document.revisionNumber)
      return yield* Effect.fail(
        problem(
          409,
          "The published document changed locally. Reconcile the text before importing.",
        ),
      );
    if (yield* reviewRequired(tx, document)) {
      if (typeId !== document.typeId)
        return yield* Effect.fail(
          problem(409, "Change the document type separately before importing a draft."),
        );
      const draftNumber = yield* queueImportedDraft(tx, document, { title, content });
      return { ...item, draftNumber, outcome: "drafted" as const };
    }
    yield* saveStoredDocument(tx, document, {
      typeId,
      text: sameText ? undefined : { title, content },
    });
    return {
      ...item,
      revisionNumber: item.revisionNumber + Number(!sameText),
      outcome: "updated" as const,
    };
  });
}

/** Reserve IDs under the normal document write lock so even circular references can be resolved
 * before writing revision one. The files, revisions, notices and receipts commit together. */
export function importDocumentsWith(
  store: ProjectDocumentStore,
  member: Member,
  input: typeof ImportDocuments.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const named = input.home;
      const home = {
        kind: named.kind,
        id: (named.kind === "project" ? named.projectId : named.initiativeId).toLowerCase(),
      };
      yield* requireCreationRights(tx, home);
      const systems = new Map<string, Map<string, string>>();
      const plan = [];
      for (const file of input.files) {
        const { system, path } = file.source;
        const batch = systems.get(system) ?? new Map<string, string>();
        if (batch.has(path))
          return yield* Effect.fail(problem(400, "Duplicate source path in this import."));
        const previous = yield* tx.importedSource(home, file.source);
        const documentId = previous?.documentId ?? crypto.randomUUID();
        batch.set(path, documentId);
        systems.set(system, batch);
        plan.push({ file, batch, documentId, previous });
      }
      const items: Item[] = [];
      for (const { file, batch, documentId, previous } of plan) {
        const { title, source } = file;
        const content = yield* importLinks(tx, home, file, batch);
        if (content.length > maxDocumentLength)
          return yield* Effect.fail(
            problem(400, "The document is too long after resolving links."),
          );
        const digest = createHash("sha256")
          .update(JSON.stringify([title, file.content]))
          .digest("hex");
        let item: Item;
        if (previous) item = yield* update(tx, home, file, content, previous, digest);
        else {
          const typeId = yield* localType(tx, file);
          yield* createStoredDocument(tx, { home, title, content, typeId }, documentId);
          item = {
            documentId,
            path: source.path,
            revisionNumber: 1,
            draftNumber: null,
            outcome: "created",
          };
        }
        if (previous?.revision !== source.revision) {
          yield* tx.recordSource(home, source, {
            documentId,
            sequence: (previous?.sequence ?? 0) + 1,
            revisionNumber: item.draftNumber === null ? item.revisionNumber : null,
            draftNumber: item.draftNumber,
            digest,
          });
        }
        items.push(item);
      }
      return { items };
    }),
  );
}

export function exportDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  revisionNumber?: number,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const row = yield* requireDocument(reads, id);
      const { document } = row;
      const number = revisionNumber ?? document.revisionNumber;
      const revision = yield* requireRevision(reads.revision(document.id, { number }));
      const home = documentHome(document);
      const imported = yield* reads.publishedSource(document.id, number);
      const source = imported ?? {
        system: "subspace",
        path: `${document.id}.md`,
        revision: String(number),
      };
      const markdown = unixLines(revision.content);
      const portable =
        imported && home ? yield* exportLinks(reads, home, imported, markdown) : markdown;
      return {
        format: "markdown-v1",
        documentId: document.id,
        revisionNumber: number,
        home: home && { ...home, name: row.homeName ?? "" },
        documentType: documentSummary(row).documentType,
        title: revision.title,
        // Very long relative paths can push an otherwise valid bundle past the import limit.
        content: portable.length <= maxDocumentLength ? portable : markdown,
        source,
      } satisfies typeof ExportedDocument.Type;
    }),
  );
}
