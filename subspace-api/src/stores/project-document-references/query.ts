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
import { visibleProjectFilter } from "../initiative-access/query";
import type { projectDocumentVisibility } from "./access";
import type { DocumentFilter, DocumentOrder, DocumentUses } from "./contract";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  | "initiatives"
  | "projectDocumentReferences"
  | "projectDocumentRevisions"
  | "projectDocumentTypes"
  | "projectDocuments"
  | "projects"
>;

/** What the two engines spell differently. */
type Dialect = {
  readonly visibility: ReturnType<typeof projectDocumentVisibility>;
  readonly search: (text: string) => (column: SQLWrapper) => SQL;
  /** A revision's time to the millisecond, which is what the API serves and a cursor holds. */
  readonly milliseconds: (time: SQLWrapper) => SQLWrapper;
  /** Folds ASCII letters and compares bytes, so both engines put titles in the same order. */
  readonly folded: (title: SQLWrapper) => SQL;
};

export type UseRow = {
  documentId: string;
  totalCount: number;
  projectId: string | null;
  name: string | null;
  archived: boolean | number | null;
};

/** The project document queries both engines run with their own schema and dialect. */
export function projectDocumentQueries<S extends Tables>(
  schema: S,
  dialect: Dialect,
  member: Member,
) {
  const documents = column(schema, "projectDocuments");
  const revisions = column(schema, "projectDocumentRevisions");
  const links = column(schema, "projectDocumentReferences");
  const types = column(schema, "projectDocumentTypes");
  const projects = column(schema, "projects");
  const initiatives = column(schema, "initiatives");
  const organisationId = member.organisationId;

  const linkScope = (projectId: string) =>
    and(eq(links.organisationId, organisationId), eq(links.projectId, projectId));
  const linkedTo = (projectId: string) =>
    sql`(select ${links.documentId} from ${links} where ${linkScope(projectId)})`;
  const revisionScope = (documentId: string) =>
    and(eq(revisions.organisationId, organisationId), eq(revisions.documentId, documentId));
  const sortKey = {
    updatedAt: dialect.milliseconds(revisions.createdAt),
    title: dialect.folded(revisions.title),
  };

  const matches = ({ policy, ids, activeOnly, host, home, savedById, search }: DocumentFilter) => {
    const found = search && dialect.search(search.text);
    return and(
      eq(documents.organisationId, organisationId),
      dialect.visibility(member, policy),
      ids && inArray(documents.id, [...ids]),
      activeOnly ? isNull(documents.archivedAt) : undefined,
      host?.linked === undefined
        ? undefined
        : (host.linked ? inArray : notInArray)(documents.id, linkedTo(host.projectId)),
      home &&
        eq(home.kind === "project" ? documents.homeProjectId : documents.homeInitiativeId, home.id),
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
        : sql.param(order.after.key, revisions.createdAt);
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
      linked: (host ? sql`${inArray(documents.id, linkedTo(host.projectId))}` : sql`false`).mapWith(
        Boolean,
      ),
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
    currentRevision: and(
      eq(revisions.organisationId, documents.organisationId),
      eq(revisions.documentId, documents.id),
      eq(revisions.number, documents.revisionNumber),
    ),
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
      and(eq(documents.organisationId, organisationId), eq(documents.id, id)),
    project: (id: string) => and(eq(projects.organisationId, organisationId), eq(projects.id, id)),
    links: (projectId: string, ids: readonly string[]) =>
      and(linkScope(projectId), inArray(links.documentId, [...ids])),
    ownedInitiative: (id: string) =>
      and(
        eq(initiatives.organisationId, organisationId),
        eq(initiatives.id, id),
        eq(initiatives.ownerId, member.id),
      ),
    /** The total covers every use the caller may open, even when no use is left after the cursor. */
    uses: (
      ids: readonly string[],
      policy: InitiativePolicy | null,
      limit: number,
      after?: string,
    ) => sql`
      with places as (
        select ${links.documentId} as document_id, ${projects.id} as project_id,
          ${projects.name} as name, ${projects.archivedAt} is not null as archived
        from ${links}
        inner join ${projects} on ${and(
          eq(projects.organisationId, links.organisationId),
          eq(projects.id, links.projectId),
        )}
        where ${and(
          eq(links.organisationId, organisationId),
          inArray(links.documentId, [...ids]),
          visibleProjectFilter(policy, projects.id, projects.initiativeId),
        )}
      ), ranked as (
        select places.*,
          row_number() over (partition by document_id order by project_id) as position
        from places
        ${after === undefined ? sql`` : sql`where project_id > ${sql.param(after, projects.id)}`}
      ), totals as (
        select document_id, cast(count(*) as integer) as total from places group by document_id
      )
      select totals.document_id as "documentId", totals.total as "totalCount",
        ranked.project_id as "projectId", ranked.name as name, ranked.archived as archived
      from totals
      left join ranked on ranked.document_id = totals.document_id and ranked.position <= ${limit + 1}
      order by totals.document_id, ranked.project_id
    `,
  };
}

/** Groups the rows of `uses`, which hold one use more than the limit when there are more. */
export function documentUses(rows: readonly UseRow[], limit: number): Map<string, DocumentUses> {
  return new Map(
    [...Map.groupBy(rows, (row) => row.documentId)].map(([documentId, group]) => {
      const items = group.flatMap(({ projectId, name, archived }) =>
        projectId === null || name === null
          ? []
          : [{ projectId, name, archived: Boolean(archived) }],
      );
      return [
        documentId,
        {
          items: items.slice(0, limit),
          more: items.length > limit,
          totalCount: group[0]?.totalCount ?? 0,
        },
      ];
    }),
  );
}
