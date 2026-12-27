import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { documentReference } from "./policy";
import type { DocumentReadStore } from "./contract";

export function documentQueries(
  {
    issueDocuments: docs,
    issueDocumentRevisions: revs,
    users,
  }: Pick<typeof postgres | typeof sqlite, "issueDocuments" | "issueDocumentRevisions" | "users">,
  organisationId: string,
) {
  const scope = eq(docs.organisationId, organisationId);
  const documentMetadata = { title: sql`${revs.title}`.mapWith(revs.title) };
  return {
    documentMetadata,
    revisionMetadata: {
      ...documentMetadata,
      number: sql`${revs.number}`.mapWith(revs.number),
      createdAt: sql`${revs.createdAt}`.mapWith(revs.createdAt),
      note: sql`${revs.note}`.mapWith(revs.note),
    },
    currentRevisionJoin: and(
      eq(revs.organisationId, organisationId),
      eq(revs.documentId, docs.id),
      eq(revs.number, docs.currentRevision),
    ),
    authorJoin: and(eq(users.organisationId, organisationId), eq(users.id, docs.authorId)),
    revisionAuthorJoin: and(eq(users.id, revs.authorId), eq(users.organisationId, organisationId)),
    revisions: (documentId: string, number: number | undefined, visible: SQL | undefined) =>
      and(
        eq(revs.organisationId, organisationId),
        eq(revs.documentId, documentId.toLowerCase()),
        number === undefined ? undefined : eq(revs.number, number),
        inArray(
          revs.documentId,
          sql`(select ${docs.id} from ${docs} where ${and(scope, visible)})`,
        ),
      ),
    document: (reference: string, visible: SQL | undefined) => {
      const key = documentReference(reference);
      return and(
        scope,
        key.kind === "id" ? eq(docs.id, key.value.toLowerCase()) : eq(docs.reference, key.value),
        visible,
      );
    },
    issueDocuments: (
      issueId: string,
      filter: Parameters<DocumentReadStore["issueDocuments"]>[1],
      visible: SQL | undefined,
    ) =>
      and(
        scope,
        eq(docs.issueId, issueId),
        filter.type ? eq(docs.type, filter.type) : undefined,
        filter.includeArchived ? undefined : isNull(docs.archivedAt),
        visible,
      ),
  };
}
