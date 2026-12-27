import {
  and,
  asc,
  count,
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
import { homeColumns, type documentVisibility } from "./access";
import type { DocumentFilter, DocumentOrder, RevisionKey } from "./contract";
import { documentsLinkedTo, type LinkTables } from "./links";

type Tables = LinkTables &
  Pick<
    typeof postgres | typeof sqlite,
    | "initiatives"
    | "documentRevisions"
    | "projectDocumentTypes"
    | "documents"
    | "documentFavourites"
    | "projects"
  >;

/** What the two engines spell differently. */
export type Dialect = {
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

/** The queries of the revisions of one document that the caller can read. */
export function documentRevisionQueries<S extends Pick<Tables, "documentRevisions">>(
  schema: S,
  organisationId: string,
) {
  const revisions = column(schema, "documentRevisions");
  const scope = (documentId: string) =>
    and(eq(revisions.organisationId, organisationId), eq(revisions.documentId, documentId));
  return {
    fields: {
      id: column(revisions, "id"),
      number: column(revisions, "number"),
      title: column(revisions, "title"),
      note: column(revisions, "note"),
      authorId: column(revisions, "authorId"),
      restoredFromNumber: column(revisions, "restoredFromNumber"),
      createdAt: column(revisions, "createdAt"),
    },
    through: (documentId: string, number: number) =>
      and(scope(documentId), lte(revisions.number, number)),
    byKey: (documentId: string, key: RevisionKey) =>
      and(
        scope(documentId),
        "id" in key ? eq(revisions.id, key.id.toLowerCase()) : eq(revisions.number, key.number),
      ),
    byNumbers: (documentId: string, numbers: readonly number[]) =>
      and(scope(documentId), inArray(revisions.number, [...numbers])),
  };
}

/** The project document queries both engines run with their own schema and dialect. */
export function projectDocumentQueries<S extends Tables>(
  schema: S,
  dialect: Dialect,
  member: Member,
  policy: InitiativePolicy | null,
) {
  const documents = column(schema, "documents");
  const revisions = column(schema, "documentRevisions");
  const types = column(schema, "projectDocumentTypes");
  const projects = column(schema, "projects");
  const initiatives = column(schema, "initiatives");
  const organisationId = member.organisationId;

  const favourites = column(schema, "documentFavourites");
  const favourite = (select: SQLWrapper, userId: string, only?: SQL) =>
    sql`(select ${select} from ${favourites} where ${and(
      eq(favourites.organisationId, organisationId),
      eq(favourites.userId, userId),
      only,
    )})`;
  /** The document's place among the caller's favourites. */
  const favouriteRank = favourite(
    favourites.rank,
    member.id,
    eq(favourites.documentId, documents.id),
  );

  const sortKey = {
    updatedAt: dialect.milliseconds(revisions.createdAt),
    title: dialect.folded(revisions.title),
    position: documents.rank,
    favourite: favouriteRank,
  };

  const matches = ({
    ids,
    activeOnly,
    favouritesOf,
    host,
    home,
    parentId,
    savedById,
    search,
  }: DocumentFilter) => {
    const found = search && dialect.search(search.text);
    return and(
      eq(documents.organisationId, organisationId),
      dialect.visibility(member, policy),
      ids && inArray(documents.id, [...ids]),
      activeOnly ? isNull(documents.archivedAt) : undefined,
      favouritesOf === undefined
        ? undefined
        : inArray(documents.id, favourite(favourites.documentId, favouritesOf)),
      host?.linked === undefined
        ? undefined
        : (host.linked ? inArray : notInArray)(
            documents.id,
            documentsLinkedTo(schema, organisationId, host),
          ),
      home && eq(documents[homeColumns[home.kind]], home.id),
      parentId === null
        ? isNull(documents.parentId)
        : parentId === undefined
          ? undefined
          : eq(documents.parentId, parentId),
      savedById === undefined ? undefined : eq(revisions.authorId, savedById),
      found &&
        (search.in === "title"
          ? found(revisions.title)
          : or(found(revisions.title), found(revisions.content))),
    );
  };

  const after = (order?: DocumentOrder) => {
    if (!order?.after) return undefined;
    const key =
      order.sort === "title"
        ? dialect.folded(sql`${order.after.key}`)
        : order.sort === "updatedAt"
          ? sql.param(order.after.key, revisions.createdAt)
          : sql.param(order.after.key, documents.rank);
    return sql`(${sortKey[order.sort]}, ${documents.id})
      ${order.direction === "asc" ? sql`>` : sql`<`} (${key}, ${sql.param(order.after.id, documents.id)})`;
  };

  return {
    fields: (host?: DocumentFilter["host"]) => ({
      document: documents,
      documentType: types,
      title: column(revisions, "title"),
      savedAt: column(revisions, "createdAt"),
      savedById: column(revisions, "authorId"),
      homeName: sql<string | null>`coalesce(${projects.name}, ${initiatives.name})`,
      childCount: sql`(select count(*) from ${documents} as child
        where child.organisation_id = ${documents.organisationId}
          and child.parent_id = ${documents.id} and child.archived_at is null)`.mapWith(Number),
      favouriteRank: sql<number | null>`${favouriteRank}`.mapWith(Number),
      linked: (host
        ? sql`${inArray(documents.id, documentsLinkedTo(schema, organisationId, host))}`
        : sql`false`
      ).mapWith(Boolean),
    }),
    count: { count: count() },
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
    project: (id: string) => and(eq(projects.organisationId, organisationId), eq(projects.id, id)),
    ownedInitiative: (id: string) =>
      and(
        eq(initiatives.organisationId, organisationId),
        eq(initiatives.id, id),
        eq(initiatives.ownerId, member.id),
      ),
  };
}
