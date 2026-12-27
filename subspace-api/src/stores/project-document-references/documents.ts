import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type { CandidateQuery, CoreDocumentQuery } from "../../core-documents/schemas";
import type { Member } from "../../identity";
import { cursorAfter, cursorAnchor, encodeInboxCursor, readInboxCursor } from "../../paging";
import { problem } from "../../problems";
import { person } from "../../projects";
import { dateTime, isUuid } from "../../validation";
import { waitingForInitiative } from "../initiative-access/policy";
import { documentHome } from "./access";
import type {
  DocumentFilter,
  DocumentOrder,
  DocumentRow,
  DocumentSummary,
  DocumentUses,
  ProjectDocumentReads,
  ProjectDocumentStore,
  ReferenceKind,
  ReferenceTarget,
  RevisionKey,
  RevisionRow,
} from "./contract";
import { canChangeReferences, referenceHost, requireReferenceWrite } from "./rights";
import { documentSummary, requireRevision, revisionPage } from "./summaries";

type Sorted = Pick<DocumentOrder, "sort" | "direction">;
type PageOptions = { readonly limit?: number; readonly cursor?: string };

const invalidCursor = () => problem(400, "The cursor is invalid for these filters.");

/** The document, when the caller can read it. A hidden one answers as a missing one does. */
export function requireDocument(reads: ProjectDocumentReads, id: string) {
  return Effect.gen(function* () {
    const [row] = isUuid(id) ? yield* reads.documents({ ids: [id] }) : [];
    return row ?? (yield* Effect.fail(problem(404, "Document not found.")));
  });
}

export const currentRevision = (reads: ProjectDocumentReads, document: DocumentRow) =>
  requireRevision(reads.revision(document.id, { number: document.revisionNumber }));

/** The people the IDs name, former members included. */
function peopleNamed(reads: ProjectDocumentReads, ids: readonly (string | null)[]) {
  const named = [...new Set(ids.flatMap((id) => (id ? [id] : [])))];
  return Effect.map(reads.people(named), (rows) => {
    const people = new Map(rows.map((row) => [row.id, person(row)]));
    return (id: string | null) => (id && people.get(id)) || null;
  });
}
type People = Effect.Success<ReturnType<typeof peopleNamed>>;

function savedSummary(row: DocumentSummary, people: People) {
  const home = documentHome(row.document);
  return {
    ...documentSummary(row),
    lastSavedAt: dateTime(row.savedAt),
    lastSavedBy: people(row.savedById),
    home: home && { ...home, name: row.homeName ?? "" },
  };
}

export function documentDetail(reads: ProjectDocumentReads, id: string) {
  return Effect.gen(function* () {
    const row = yield* requireDocument(reads, id);
    const { document } = row;
    const { content } = yield* currentRevision(reads, document);
    const people = yield* peopleNamed(reads, [
      document.authorId,
      row.savedById,
      document.archivedById,
    ]);
    return {
      ...savedSummary(row, people),
      orgId: document.organisationId,
      content,
      createdAt: dateTime(document.createdAt),
      createdBy: people(document.authorId)!,
      archivedBy: people(document.archivedById),
      mentions: [],
      media: [],
    };
  });
}

const usesScope = (reads: ProjectDocumentReads, documentId: string) => ({
  org: reads.actor.organisationId,
  documentUses: documentId,
});

/** A list row and the references route hand out the same cursor, so one continues the other. */
function usesPage(reads: ProjectDocumentReads, documentId: string, uses?: DocumentUses) {
  const last = uses?.items.at(-1);
  return {
    items: uses?.items ?? [],
    nextCursor:
      uses?.more && last
        ? cursorAfter(usesScope(reads, documentId), `${last.target.kind}:${last.target.id}`)
        : null,
    totalCount: uses?.totalCount ?? 0,
  };
}

/** The newest save first, or titles from A to Z. */
const sortedBy = ({
  sort = "updatedAt",
  direction = sort === "title" ? "asc" : "desc",
}: Partial<Sorted>): Sorted => ({ sort, direction });

/** Reads the last row of the page before from a cursor bound to the sort and every filter. */
function orderAfter({ sort, direction }: Sorted, scope: object, cursor?: string) {
  return Effect.gen(function* () {
    if (sort === "updatedAt") {
      const anchor = yield* readInboxCursor(scope, cursor);
      const after = anchor && { key: anchor.createdAt, id: anchor.id };
      return { sort, direction, after } satisfies DocumentOrder;
    }
    const anchor = yield* cursorAnchor(scope, cursor);
    const after =
      anchor === undefined ? undefined : { key: anchor.slice(37), id: anchor.slice(0, 36) };
    if (after && !isUuid(after.id)) return yield* Effect.fail(invalidCursor());
    return { sort, direction, after } satisfies DocumentOrder;
  });
}

function cursorAt(sort: DocumentOrder["sort"], scope: object, row: DocumentSummary) {
  const { id } = row.document;
  return sort === "title"
    ? cursorAfter(scope, `${id}:${row.title}`)
    : encodeInboxCursor(scope, { createdAt: row.savedAt, id });
}

/** A page's cursor is bound to its sort and to everything in the filter. */
function documentPage(
  reads: ProjectDocumentReads,
  filter: DocumentFilter,
  sorted: Sorted,
  limit: number,
  cursor?: string,
) {
  return Effect.gen(function* () {
    const host = filter.host;
    const scope = {
      ...filter,
      // Preserve cursors issued by the project routes before issue targets were added.
      host: host?.kind === "project" ? { projectId: host.id, linked: host.linked } : host,
      ...sorted,
      org: reads.actor.organisationId,
    };
    const order = yield* orderAfter(sorted, scope, cursor);
    const found = yield* reads.documents(filter, order, limit + 1);
    const rows = found.slice(0, limit);
    const people = yield* peopleNamed(
      reads,
      rows.map((row) => row.savedById),
    );
    const uses = yield* reads.uses(
      rows.map((row) => row.document.id),
      3,
    );
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        ...savedSummary(row, people),
        usedIn: usesPage(reads, row.document.id, uses.get(row.document.id)),
        alreadyAttached: row.linked,
      })),
      nextCursor: last && found.length > limit ? cursorAt(sorted.sort, scope, last) : null,
      totalCount: yield* reads.countDocuments(filter),
    };
  });
}

export function listDocumentsWith(
  store: ProjectDocumentStore,
  member: Member,
  { limit = 25, cursor, ...query }: typeof CoreDocumentQuery.Type,
) {
  const { homeKind, homeId } = query;
  if ((homeKind === undefined) !== (homeId === undefined))
    return Effect.fail(documentFieldProblem("homeId"));
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      if (reads.policy?.waiting) return yield* Effect.fail(waitingForInitiative());
      return yield* documentPage(
        reads,
        {
          activeOnly: !query.includeArchived,
          home: homeKind && homeId ? { kind: homeKind, id: homeId } : undefined,
          savedById: query.updatedBy,
          search: query.q ? { text: query.q, in: "titleAndContent" } : undefined,
        },
        sortedBy(query),
        limit,
        cursor,
      );
    }),
  );
}

export const documentWith = (store: ProjectDocumentStore, member: Member, id: string) =>
  store.reads(member, (reads) => documentDetail(reads, id));

/** Whether the ID names a core document that the caller can read. */
export const isCoreDocumentWith = (store: ProjectDocumentStore, member: Member, id: string) =>
  store.reads(member, (reads) =>
    Effect.map(reads.countDocuments({ ids: [id] }), (found) => found > 0),
  );

const revisionSummary = (
  revision: RevisionRow,
  document: DocumentRow,
  people: People,
  ids: ReadonlyMap<number, string>,
) => ({
  id: revision.id,
  number: revision.number,
  savedAt: dateTime(revision.createdAt),
  savedBy: people(revision.authorId),
  isCurrent: revision.number === document.revisionNumber,
  restoredFromRevisionId: ids.get(revision.restoredFromNumber ?? 0) ?? null,
  restoredFromRevisionNumber: revision.restoredFromNumber,
});

export function documentRevisionsWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { limit = 20, cursor }: PageOptions,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(reads, id);
      const scope = { org: member.organisationId, documentRevisions: document.id };
      const { rows, nextCursor } = yield* revisionPage(reads, document, scope, limit, cursor);
      const people = yield* peopleNamed(
        reads,
        rows.map((row) => row.authorId),
      );
      const ids = yield* reads.revisionIds(
        document.id,
        rows.flatMap((row) => row.restoredFromNumber ?? []),
      );
      return { items: rows.map((row) => revisionSummary(row, document, people, ids)), nextCursor };
    }),
  );
}

export function documentRevisionWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  key: RevisionKey,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(reads, id);
      const revision = yield* requireRevision(reads.revision(document.id, key));
      const { number, restoredFromNumber } = revision;
      const ids = yield* reads.revisionIds(document.id, [
        number - 1,
        ...(number < document.revisionNumber ? [number + 1] : []),
        ...(restoredFromNumber ? [restoredFromNumber] : []),
      ]);
      const people = yield* peopleNamed(reads, [revision.authorId]);
      return {
        ...revisionSummary(revision, document, people, ids),
        title: revision.title,
        content: revision.content,
        mentions: [],
        media: [],
        documentId: document.id,
        documentVersion: document.version,
        currentRevisionNumber: document.revisionNumber,
        isArchived: document.archivedAt !== null,
        olderRevisionId: ids.get(number - 1) ?? null,
        newerRevisionId: ids.get(number + 1) ?? null,
      };
    }),
  );
}

function useAnchor(anchor: string): ReferenceTarget | undefined {
  // Before issue links, a reference cursor held only a project ID.
  if (isUuid(anchor)) return { kind: "project", id: anchor };
  const [kind, id, extra] = anchor.split(":");
  if (extra !== undefined || !id || !isUuid(id) || (kind !== "project" && kind !== "issue"))
    return undefined;
  return { kind, id };
}

export function documentUsesWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { limit = 20, cursor }: PageOptions,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const { document } = yield* requireDocument(reads, id);
      const anchor = yield* cursorAnchor(usesScope(reads, document.id), cursor);
      const after = anchor === undefined ? undefined : useAnchor(anchor);
      if (anchor !== undefined && !after) return yield* Effect.fail(invalidCursor());
      const uses = yield* reads.uses([document.id], limit, after);
      return usesPage(reads, document.id, uses.get(document.id));
    }),
  );
}

/** A page of the host's linked documents, or the active documents it could link to. */
export function documentReferencesWith(
  store: ProjectDocumentStore,
  member: Member,
  kind: ReferenceKind,
  reference: string,
  { query, group, sort, direction, limit = 20, cursor }: typeof CandidateQuery.Type,
  candidates: boolean,
) {
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      const host = yield* referenceHost(reads, kind, reference);
      if (candidates) yield* requireReferenceWrite(reads, host);
      const target = { kind, id: host.row.id };
      const linked = candidates ? group && group === "attached" : true;
      const page = yield* documentPage(
        reads,
        {
          activeOnly: candidates,
          host: { ...target, linked },
          search: query ? { text: query, in: "title" } : undefined,
        },
        sortedBy({ sort, direction }),
        limit,
        cursor,
      );
      return {
        ...page,
        orgId: host.row.organisationId,
        target,
        version: host.row.version,
        canChangeReferences: candidates || (yield* canChangeReferences(reads, host)),
      };
    }),
  );
}
