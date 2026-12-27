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
  | T["projectDocumentRevisions"]["authorId"]
>;

/** The project document queries both engines run with their own schema and visibility predicate. */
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
    listed: (candidates: boolean, visibility: SQL | undefined) =>
      and(
        scope,
        visibility,
        candidates ? isNull(documents.archivedAt) : isNotNull(links.documentId),
      ),
    read: (documentId: string, visibility: SQL | undefined) =>
      and(scope, eq(documents.id, documentId), visibility),
    recent: (visibility: SQL | undefined) => and(scope, visibility),
    locked: (ids: readonly string[], activeOnly: boolean, visibility: SQL | undefined) =>
      and(
        scope,
        inArray(documents.id, [...ids]),
        activeOnly ? isNull(documents.archivedAt) : undefined,
        visibility,
      ),
  };
}
