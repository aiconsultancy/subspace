import {
  and,
  asc,
  count,
  type Column,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  notInArray,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { homeColumns, isCoreDocument, type documentVisibility } from "./access";
import type { DocumentFilter, DocumentOrder } from "./contract";
import { documentsLinkedTo, type LinkTables } from "./links";

type Tables = LinkTables &
  Pick<
    typeof postgres | typeof sqlite,
    "initiatives" | "documentRevisions" | "projectDocumentTypes" | "documents" | "projects"
  >;

/** What the two engines spell differently. */
type Dialect = {
  readonly visibility: typeof documentVisibility.postgres;
  readonly search: (text: string) => (column: SQLWrapper) => SQL;
  /** A revision's time to the millisecond, which is what the API serves and a cursor holds. */
  readonly milliseconds: (time: SQLWrapper) => SQLWrapper;
  /** Folds ASCII letters and compares bytes, so both engines put titles in the same order. */
  readonly folded: (title: SQLWrapper) => SQL;
};

export function currentDocumentRevision({
  documents,
  documentRevisions: revisions,
}: Pick<Tables, "documents" | "documentRevisions">) {
  return and(
    eq(revisions.organisationId, documents.organisationId),
    eq(revisions.documentId, documents.id),
    eq(revisions.number, documents.revisionNumber),
  );
}

type CurrentRevision = Record<"title" | "content" | "authorId" | "createdAt", Column>;

/** The project document queries both engines run with their own schema and dialect. */
export function projectDocumentQueries<S extends Tables>(
  schema: S,
  dialect: Dialect,
  member: Member,
  policy: InitiativePolicy | null,
  currentRevision?: CurrentRevision,
) {
  const documents = column(schema, "documents");
  const revisions = column(schema, "documentRevisions");
  const types = column(schema, "projectDocumentTypes");
  const projects = column(schema, "projects");
  const initiatives = column(schema, "initiatives");
  const organisationId = member.organisationId;
  const current = currentRevision ?? revisions;

  const revisionScope = (documentId: string) =>
    and(
      eq(revisions.organisationId, organisationId),
      eq(revisions.documentId, documentId),
      sql`exists (
        select 1 from ${documents}
        where ${and(eq(documents.organisationId, organisationId), eq(documents.id, documentId), isCoreDocument(documents))}
      )`,
    );
  const sortKey = {
    updatedAt: dialect.milliseconds(current.createdAt),
    title: dialect.folded(current.title),
  };

  const matches = ({ ids, activeOnly, host, home, savedById, search }: DocumentFilter) => {
    const found = search && dialect.search(search.text);
    return and(
      eq(documents.organisationId, organisationId),
      dialect.visibility(member, policy),
      ids && inArray(documents.id, [...ids]),
      activeOnly ? isNull(documents.archivedAt) : undefined,
      host?.linked === undefined
        ? undefined
        : (host.linked ? inArray : notInArray)(
            documents.id,
            documentsLinkedTo(schema, organisationId, host),
          ),
      home && eq(documents[homeColumns[home.kind]], home.id),
      savedById === undefined ? undefined : eq(current.authorId, savedById),
      found &&
        (search.in === "title"
          ? found(current.title)
          : or(found(current.title), found(current.content))),
    );
  };

  const after = (order?: DocumentOrder) => {
    if (!order?.after) return undefined;
    const key =
      order.sort === "title"
        ? dialect.folded(sql`${order.after.key}`)
        : sql.param(order.after.key, revisions.createdAt);
    return sql`(${sortKey[order.sort]}, ${documents.id})
      ${order.direction === "asc" ? sql`>` : sql`<`} (${key}, ${sql.param(order.after.id, documents.id)})`;
  };

  return {
    fields: (host?: DocumentFilter["host"]) => ({
      document: documents,
      documentType: types,
      title: sql`${current.title}`.mapWith(revisions.title),
      savedAt: sql`${current.createdAt}`.mapWith(revisions.createdAt),
      savedById: sql`${current.authorId}`.mapWith(revisions.authorId),
      homeName: sql<string | null>`coalesce(${projects.name}, ${initiatives.name})`,
      linked: (host
        ? sql`${inArray(documents.id, documentsLinkedTo(schema, organisationId, host))}`
        : sql`false`
      ).mapWith(Boolean),
    }),
    count: { count: count() },
    revisionFields: {
      id: column(revisions, "id"),
      number: column(revisions, "number"),
      title: column(revisions, "title"),
      authorId: column(revisions, "authorId"),
      restoredFromNumber: column(revisions, "restoredFromNumber"),
      createdAt: column(revisions, "createdAt"),
    },
    currentRevision: currentDocumentRevision(schema),
    type: and(eq(types.organisationId, documents.organisationId), eq(types.id, documents.typeId)),
    homeProject: and(
      eq(projects.organisationId, documents.organisationId),
      eq(projects.id, documents.homeProjectId),
    ),
    homeInitiative: and(
      eq(initiatives.organisationId, documents.organisationId),
      eq(initiatives.id, documents.homeInitiativeId),
    ),
    matches,
    page: (filter: DocumentFilter, order?: DocumentOrder) => and(matches(filter), after(order)),
    ordering: (order: DocumentOrder = { sort: "updatedAt", direction: "desc" }) => {
      const direction = order.direction === "asc" ? asc : desc;
      return [direction(sortKey[order.sort]), direction(documents.id)];
    },
    revisions: (documentId: string, through: number) =>
      and(revisionScope(documentId), lte(revisions.number, through)),
    revision: (documentId: string, key: { id: string } | { number: number }) =>
      and(
        revisionScope(documentId),
        "id" in key ? eq(revisions.id, key.id) : eq(revisions.number, key.number),
      ),
    revisionNumbers: (documentId: string, numbers: readonly number[]) =>
      and(revisionScope(documentId), inArray(revisions.number, [...numbers])),
    document: (id: string) =>
      and(
        eq(documents.organisationId, organisationId),
        eq(documents.id, id),
        isCoreDocument(documents),
      ),
    project: (id: string) => and(eq(projects.organisationId, organisationId), eq(projects.id, id)),
    ownedInitiative: (id: string) =>
      and(
        eq(initiatives.organisationId, organisationId),
        eq(initiatives.id, id),
        eq(initiatives.ownerId, member.id),
      ),
  };
}
