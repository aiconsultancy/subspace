import { Effect } from "effect";
import type { Member } from "../../identity";
import { byKey, page } from "../../paging";
import type { ChangeReferences, ListQuery, NewDocument } from "../../project-documents/records";
import { readTypeWith } from "../../project-documents/types";
import { problem } from "../../problems";
import { dateTime } from "../../validation";
import { changeReferences, createStoredDocument, requireProjectVersion } from "./changes";
import type {
  DocumentSummary,
  ProjectDocumentReads,
  ProjectDocumentStore,
  RevisionRow,
} from "./contract";
import { managesProject, requireProjectManager } from "./rights";
import { documentSummary, requireRevision, revisionPage } from "./summaries";

const missing = () => problem(404, "Document not found on this project.");

/** A document linked to the project that the reference names. */
function linkedDocument(reads: ProjectDocumentReads, reference: string, id: string) {
  return Effect.gen(function* () {
    const { project } = yield* reads.project(reference);
    const [row] = yield* reads.documents({
      policy: yield* reads.scope(),
      ids: [id],
      host: { projectId: project.id, linked: true },
    });
    return row ? { project, row } : yield* Effect.fail(missing());
  });
}

const revisionDetails = (row: RevisionRow, latestRevisionNumber: number) => ({
  createdAt: dateTime(row.createdAt),
  authorUserId: row.authorId,
  latestRevisionNumber,
});

export function listProjectDocumentsWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
  query: typeof ListQuery.Type,
  candidates: boolean,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { project } = yield* reads.project(reference);
      const rows = yield* reads.documents({
        policy: yield* reads.scope(),
        activeOnly: candidates,
        host: { projectId: project.id, linked: candidates ? undefined : true },
        search: query.q ? { text: query.q, in: "title" } : undefined,
      });
      const key = (row: DocumentSummary) => `${row.title.toLowerCase()}:${row.document.id}`;
      const entries = yield* page(
        rows.sort(byKey(key)),
        { org: member.organisationId, project: project.id, candidates, q: query.q },
        key,
        query.limit,
        query.cursor,
      );
      const canChangeReferences = yield* managesProject(reads, project);
      return {
        ...entries,
        items: entries.items.map((row) => ({
          ...documentSummary(row),
          alreadyReferenced: row.linked,
        })),
        version: project.version,
        canChangeReferences,
        canCreate: canChangeReferences,
      };
    }),
  );
}

export function projectRevisionsWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
  document: string,
  { limit = 50, cursor }: { limit?: number; cursor?: string },
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { project, row } = yield* linkedDocument(reads, reference, document);
      const { id, revisionNumber } = row.document;
      const scope = { org: member.organisationId, project: project.id, projectDocument: id };
      const { rows, nextCursor } = yield* revisionPage(reads, row.document, scope, limit, cursor);
      const items = rows.map((revision) => ({
        number: revision.number,
        title: revision.title,
        ...revisionDetails(revision, revisionNumber),
      }));
      return { items, nextCursor };
    }),
  );
}

export function readProjectDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
  document: string,
  number?: number,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { row } = yield* linkedDocument(reads, reference, document);
      const { id, revisionNumber } = row.document;
      const revision = yield* requireRevision(
        reads.revision(id, { number: number ?? revisionNumber }),
        missing,
      );
      return {
        ...documentSummary(row),
        ...revisionDetails(revision, revisionNumber),
        title: revision.title,
        revisionNumber: revision.number,
        content: revision.content,
      };
    }),
  );
}

export function recentProjectDocumentsWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { project } = yield* reads.project(reference);
      const rows = yield* reads.documents(
        { policy: yield* reads.scope(), host: { projectId: project.id, linked: true } },
        { sort: "updatedAt", direction: "desc" },
        10,
      );
      return {
        items: rows.map((row) => ({
          ...documentSummary(row),
          lastEditedAt: dateTime(row.savedAt),
        })),
      };
    }),
  );
}

export function createProjectDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
  input: typeof NewDocument.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const project = yield* requireProjectManager(tx, reference);
      yield* requireProjectVersion(project, input.version);
      const documentType = input.documentTypeId
        ? yield* readTypeWith(tx.documentType, tx.actor, input.documentTypeId)
        : null;
      const id = yield* createStoredDocument(tx, {
        home: { kind: "project", id: project.id },
        typeId: documentType?.id ?? null,
        projectIds: new Set([project.id]),
        title: input.title,
        content: input.content,
      });
      const { row } = yield* linkedDocument(tx, project.id, id);
      return { ...documentSummary(row), content: input.content };
    }),
  );
}

export function changeReferencesWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
  input: typeof ChangeReferences.Type,
  attach: boolean,
) {
  return store.transaction(member, (tx) =>
    Effect.map(
      changeReferences(tx, reference, input, attach, () =>
        problem(404, "A document was not found."),
      ),
      ({ version }) => ({ version }),
    ),
  );
}
