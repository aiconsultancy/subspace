import { Effect } from "effect";
import type { Member } from "../../identity";
import { byKey, cursorAfter, cursorAnchor, page } from "../../paging";
import type { ChangeReferences, ListQuery, NewDocument } from "../../project-documents/records";
import { readTypeWith } from "../../project-documents/types";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import { requireProjectContributor } from "../initiative-access/policy";
import type {
  DocumentSummary,
  ListedDocument,
  RevisionMetadata,
  ProjectDocumentEdits,
  ProjectRow,
  ProjectDocumentStore,
} from "./contract";

function mayWrite(member: Member, project: ProjectRow) {
  return member.role === "admin" || member.id === project.leadId;
}

function summary({ document, title, documentType }: DocumentSummary) {
  return {
    id: document.id,
    title,
    revisionNumber: document.revisionNumber,
    version: document.version,
    archivedAt: dateTimeOrNull(document.archivedAt),
    documentType: documentType
      ? {
          id: documentType.id,
          name: documentType.name,
          isActive: documentType.isActive,
        }
      : null,
  };
}

function lockedProject(tx: ProjectDocumentEdits, reference: string, version: number) {
  return Effect.gen(function* () {
    const { project: named } = yield* tx.project(reference);
    const project = yield* tx.lockProject(named.id);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    const actor = yield* tx.requireProjectWrite(project);
    if (!mayWrite(actor, project))
      return yield* Effect.fail(
        problem(403, "Project documents require the project lead or an organisation admin."),
      );
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before changing documents."));
    if (version !== project.version)
      return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
    return project;
  });
}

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
      const policy = yield* reads.scope();
      const rows = yield* reads.listed(project.id, candidates, policy, query.q);
      const key = (row: ListedDocument) => `${row.title.toLowerCase()}:${row.document.id}`;
      const entries = yield* page(
        rows.sort(byKey(key)),
        { org: member.organisationId, project: project.id, candidates, q: query.q },
        key,
        query.limit,
        query.cursor,
      );
      const canContribute = yield* requireProjectContributor(policy, project).pipe(
        Effect.match({ onFailure: () => false, onSuccess: () => true }),
      );
      const canChangeReferences = !project.archivedAt && canContribute && mayWrite(member, project);
      return {
        ...entries,
        items: entries.items.map((row) => ({
          ...summary(row),
          alreadyReferenced: row.linkedDocumentId !== null,
        })),
        version: project.version,
        canChangeReferences,
        canCreate: canChangeReferences,
      };
    }),
  );
}

function revisionDetails(row: Omit<RevisionMetadata, "title">) {
  return {
    createdAt: dateTime(row.createdAt),
    // Only the initial publication has a recorded author in legacy project documents.
    authorUserId: row.number === 1 ? row.authorId : null,
    latestRevisionNumber: row.latestRevisionNumber,
  };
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
      const { project } = yield* reads.project(reference);
      const policy = yield* reads.scope();
      const scope = {
        org: member.organisationId,
        project: project.id,
        projectDocument: document.toLowerCase(),
      };
      const anchor = yield* cursorAnchor(scope, cursor);
      const before = anchor === undefined ? undefined : Number(anchor);
      if (
        before !== undefined &&
        (!Number.isInteger(before) ||
          before < 1 ||
          before > 2147483647 ||
          String(before) !== anchor)
      )
        return yield* Effect.fail(problem(400, "Invalid revision cursor."));
      const rows = yield* reads.revisions(project.id, document, policy, limit + 1, before);
      if (!rows.length)
        return yield* Effect.fail(problem(404, "Document not found on this project."));
      const items = rows
        .slice(0, limit)
        .map((row) => ({ number: row.number, title: row.title, ...revisionDetails(row) }));
      const last = items.at(-1);
      return {
        items,
        nextCursor: last && rows.length > limit ? cursorAfter(scope, String(last.number)) : null,
      };
    }),
  );
}

export function readProjectDocumentWith(
  store: ProjectDocumentStore,
  member: Member,
  reference: string,
  document: string,
  revision?: number,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { project } = yield* reads.project(reference);
      const policy = yield* reads.scope();
      const row = yield* reads.read(project.id, document, policy, revision);
      if (!row) return yield* Effect.fail(problem(404, "Document not found on this project."));
      const number = revision ?? row.document.revisionNumber;
      return {
        ...summary(row),
        ...revisionDetails({
          number,
          createdAt: row.createdAt,
          authorId: row.document.authorId,
          latestRevisionNumber: row.document.revisionNumber,
        }),
        revisionNumber: number,
        content: row.content,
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
      const policy = yield* reads.scope();
      const rows = yield* reads.recent(project.id, policy);
      return {
        items: rows.map((row) => ({ ...summary(row), lastEditedAt: dateTime(row.edited) })),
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
      const project = yield* lockedProject(tx, reference, input.version);
      const documentType = input.documentTypeId
        ? yield* readTypeWith(tx.documentType, member, input.documentTypeId)
        : null;
      const document = yield* tx.createDocument({
        organisationId: member.organisationId,
        projectId: project.id,
        authorId: member.id,
        typeId: documentType?.id,
        title: input.title,
        content: input.content,
      });
      if (!document)
        return yield* Effect.fail(problem(500, "The project document could not be created."));
      yield* tx.bumpProject(project.id, project.version + 1);
      return { ...summary({ document, title: input.title, documentType }), content: input.content };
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
    Effect.gen(function* () {
      const project = yield* lockedProject(tx, reference, input.version);
      const ids = input.documentIds.map((id) => id.toLowerCase());
      const policy = yield* tx.scope();
      const found = yield* tx.lockDocuments(ids, attach, policy);
      if (found !== ids.length)
        return yield* Effect.fail(problem(404, "A document was not found."));
      const changed = attach
        ? yield* tx.attachDocuments(project.id, ids)
        : yield* tx.detachDocuments(project.id, ids);
      if (changed === 0) return { version: project.version };
      yield* tx.bumpProject(project.id, project.version + 1);
      return { version: project.version + 1 };
    }),
  );
}
