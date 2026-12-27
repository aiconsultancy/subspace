import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNull,
  lt,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { column } from "../../db/column";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { currentDocumentRevision } from "../documents/query";
import { issueDocumentJoin, type IssueDocumentTables } from "../documents/issue-home";
import { documentReference } from "./policy";
import type { DocumentReadStore } from "./contract";

type Tables = IssueDocumentTables &
  Pick<typeof postgres | typeof sqlite, "documentRevisions" | "issues" | "users">;

export function documentQueries<S extends Tables>(schema: S, organisationId: string) {
  const docs = column(schema, "documents");
  const metadata = column(schema, "issueDocuments");
  const revs = column(schema, "documentRevisions");
  const users = column(schema, "users");
  const issues = column(schema, "issues");
  const metadataJoin = issueDocumentJoin(schema);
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
    document: {
      id: column(docs, "id"),
      organisationId: column(docs, "organisationId"),
      // The join only accepts issue homes.
      issueId: sql`${docs.homeIssueId}`.mapWith(docs.id),
      originalProjectId: column(metadata, "originalProjectId"),
      reference: column(metadata, "reference"),
      type: column(metadata, "type"),
      subtype: column(metadata, "subtype"),
      documentTypeId: column(docs, "typeId"),
      authorId: column(docs, "authorId"),
      currentRevision: column(docs, "revisionNumber"),
      archivedAt: column(docs, "archivedAt"),
      createdAt: column(docs, "createdAt"),
      updatedAt: column(metadata, "updatedAt"),
    },
    metadataJoin,
    currentRevisionJoin: currentDocumentRevision(schema),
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
    issueJoin: and(eq(issues.id, docs.homeIssueId), eq(issues.organisationId, docs.organisationId)),
    projectDocuments: (
      projectId: string,
      visible: SQL | undefined,
      created: SQLWrapper,
      anchor: { createdAt: Date; id: string } | undefined,
      matches: ((value: SQLWrapper) => SQL) | undefined,
    ) => {
      const after = anchor && sql.param(anchor.createdAt, docs.createdAt);
      return {
        where: and(
          scope,
          eq(issues.projectId, projectId),
          visible,
          anchor &&
            after &&
            or(lt(created, after), and(eq(created, after), gt(docs.id, anchor.id))),
          matches &&
            or(
              matches(revs.title),
              matches(metadata.reference),
              matches(issues.identifier),
              matches(metadata.subtype),
              matches(metadata.type),
            ),
        ),
        order: [desc(created), asc(docs.id)],
      };
    },
    issueDocuments: (
      issueId: string,
      filter: Parameters<DocumentReadStore["issueDocuments"]>[1],
      visible: SQL | undefined,
    ) =>
      and(
        scope,
        eq(docs.homeIssueId, issueId),
        filter.type ? eq(metadata.type, filter.type) : undefined,
        filter.includeArchived ? undefined : isNull(docs.archivedAt),
        visible,
      ),
  };
}
