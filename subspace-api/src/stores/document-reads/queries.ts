import { and, asc, desc, eq, gt, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { column } from "../../db/column";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { currentDocumentRevision, type Dialect } from "../documents/query";
import {
  homeIssueId,
  homeIssueJoin,
  issueDocumentJoin,
  type IssueDocumentTables,
} from "../documents/issue-home";
import { documentReference } from "./policy";
import type { InboxCursorAnchor } from "../../paging";
import type { DocumentFilter } from "./contract";

type Tables = IssueDocumentTables &
  Pick<
    typeof postgres | typeof sqlite,
    "documentRevisions" | "issues" | "projectDocumentTypes" | "users"
  >;

export function documentQueries<S extends Tables>(
  schema: S,
  organisationId: string,
  { search, milliseconds }: Pick<Dialect, "search" | "milliseconds">,
) {
  const docs = column(schema, "documents");
  const metadata = column(schema, "issueDocuments");
  const revs = column(schema, "documentRevisions");
  const users = column(schema, "users");
  const issues = column(schema, "issues");
  const metadataJoin = issueDocumentJoin(schema);
  const scope = eq(docs.organisationId, organisationId);
  const types = column(schema, "projectDocumentTypes");
  const title = sql`${revs.title}`.mapWith(revs.title);
  const createdAt = sql`${revs.createdAt}`.mapWith(revs.createdAt);
  const created = milliseconds(docs.createdAt);
  const olderThan = ({ createdAt, id }: InboxCursorAnchor) => {
    const time = sql.param(createdAt, docs.createdAt);
    return or(lt(created, time), and(eq(created, time), gt(docs.id, id)));
  };
  return {
    documentMetadata: {
      title,
      createdAt,
      id: sql`${revs.id}`.mapWith(revs.id),
      authorId: sql<string | null>`${revs.authorId}`,
    },
    revisionMetadata: {
      title,
      createdAt,
      number: sql`${revs.number}`.mapWith(revs.number),
      note: sql`${revs.note}`.mapWith(revs.note),
    },
    document: {
      id: column(docs, "id"),
      organisationId: column(docs, "organisationId"),
      issueId: homeIssueId(schema),
      originalProjectId: column(metadata, "originalProjectId"),
      reference: column(metadata, "reference"),
      type: column(metadata, "type"),
      subtype: column(metadata, "subtype"),
      documentTypeId: column(docs, "typeId"),
      authorId: column(docs, "authorId"),
      version: column(docs, "version"),
      currentRevision: column(docs, "revisionNumber"),
      archivedAt: column(docs, "archivedAt"),
      createdAt: column(docs, "createdAt"),
      updatedAt: column(metadata, "updatedAt"),
    },
    metadataJoin,
    newestFirst: [desc(created), asc(docs.id)],
    currentRevision: currentDocumentRevision(schema),
    typeJoin: and(eq(types.organisationId, docs.organisationId), eq(types.id, docs.typeId)),
    authorJoin: and(eq(users.organisationId, organisationId), eq(users.id, docs.authorId)),
    revisionAuthorJoin: and(eq(users.id, revs.authorId), eq(users.organisationId, organisationId)),
    revisions: (documentId: string, number: number | undefined, visible: SQL | undefined) => {
      const id = documentId.toLowerCase();
      return and(
        eq(revs.organisationId, organisationId),
        eq(revs.documentId, id),
        number === undefined ? undefined : eq(revs.number, number),
        sql`exists (select 1 from ${docs} inner join ${metadata} on ${metadataJoin}
          where ${and(scope, eq(docs.id, id), visible)})`,
      );
    },
    byReference: (reference: string, visible: SQL | undefined) => {
      const key = documentReference(reference);
      return and(
        scope,
        key.kind === "id"
          ? eq(docs.id, key.value.toLowerCase())
          : eq(metadata.reference, key.value),
        visible,
      );
    },
    issueJoin: homeIssueJoin(schema),
    projectDocuments: (
      projectId: string,
      visible: SQL | undefined,
      anchor: InboxCursorAnchor | undefined,
      text: string,
    ) => {
      const matches = text ? search(text) : undefined;
      return and(
        scope,
        eq(issues.projectId, projectId),
        visible,
        anchor && olderThan(anchor),
        matches &&
          or(
            matches(revs.title),
            matches(metadata.reference),
            matches(issues.identifier),
            matches(metadata.subtype),
            matches(metadata.type),
          ),
      );
    },
    issueDocuments: (
      issueId: string,
      filter: DocumentFilter,
      visible: SQL | undefined,
      after?: InboxCursorAnchor,
    ) => {
      const matches = filter.search ? search(filter.search) : undefined;
      return and(
        scope,
        eq(docs.homeIssueId, issueId),
        filter.type ? eq(metadata.type, filter.type) : undefined,
        filter.documentTypeId ? eq(docs.typeId, filter.documentTypeId.toLowerCase()) : undefined,
        filter.includeArchived ? undefined : isNull(docs.archivedAt),
        matches && or(matches(revs.title), matches(revs.content)),
        after && olderThan(after),
        visible,
      );
    },
  };
}
