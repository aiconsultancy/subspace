import { and, eq, inArray, isNotNull, isNull, lt, lte, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type ProjectDocumentTables = Pick<
  typeof postgres | typeof sqlite,
  | "projectDocumentReferences"
  | "projectDocumentRevisions"
  | "projectDocumentTypes"
  | "projectDocuments"
>;

/** The extra columns a document row carries beyond its document and type, as one engine spells them. */
export type DocumentFields<T extends ProjectDocumentTables> = Record<
  string,
  | T["projectDocumentRevisions"]["title"]
  | T["projectDocumentRevisions"]["content"]
  | T["projectDocumentRevisions"]["createdAt"]
  | T["projectDocumentReferences"]["documentId"]
  | SQL<string | null>
>;

/**
 * The project document rules both engines run. Each engine supplies its own schema and its own
 * source-scope predicate, because PostgreSQL stores sources as an array and SQLite as JSON.
 */
export function projectDocumentQueries(schema: ProjectDocumentTables, organisationId: string) {
  const documents = schema.projectDocuments;
  const revisions = schema.projectDocumentRevisions;
  const links = schema.projectDocumentReferences;
  const types = schema.projectDocumentTypes;
  const scope = eq(documents.organisationId, organisationId);
  const linkScope = (projectId: string) =>
    and(eq(links.organisationId, organisationId), eq(links.projectId, projectId));
  const published = and(
    eq(revisions.organisationId, documents.organisationId),
    eq(revisions.documentId, documents.id),
    lte(revisions.number, documents.revisionNumber),
  );
  return {
    // The document's creator is known for legacy revision one.
    revisionAuthor: sql<string | null>`coalesce(${revisions.authorId},
      case when ${revisions.number} = 1 then ${documents.authorId} end)`,
    historyJoin: (before?: number) =>
      and(published, before === undefined ? undefined : lt(revisions.number, before)),
    revisionJoin: (number?: number) =>
      and(published, eq(revisions.number, number ?? documents.revisionNumber)),
    typeJoin: and(
      eq(types.organisationId, documents.organisationId),
      eq(types.id, documents.typeId),
    ),
    linkScope,
    linkJoin: (projectId: string) => and(linkScope(projectId), eq(links.documentId, documents.id)),
    listed: (candidates: boolean, sourceScope: SQL | undefined) =>
      and(
        scope,
        sourceScope,
        candidates ? isNull(documents.archivedAt) : isNotNull(links.documentId),
      ),
    read: (documentId: string, sourceScope: SQL | undefined) =>
      and(scope, eq(documents.id, documentId), sourceScope),
    recent: (sourceScope: SQL | undefined) => and(scope, sourceScope),
    locked: (ids: readonly string[], activeOnly: boolean, sourceScope: SQL | undefined) =>
      and(
        scope,
        inArray(documents.id, [...ids]),
        activeOnly ? isNull(documents.archivedAt) : undefined,
        sourceScope,
      ),
  };
}
