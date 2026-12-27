import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";
import type { DocumentUses, ReferenceKind, ReferenceTarget } from "./contract";
import { isCoreDocument } from "./access";
import type { LinkTables } from "./links";

type Tables = LinkTables &
  Pick<typeof postgres | typeof sqlite, "documents" | "issues" | "projects">;

export type UseRow = {
  documentId: string;
  totalCount: number;
  kind: ReferenceTarget["kind"] | null;
  id: string | null;
  label: string | null;
  archived: boolean | number | null;
  projectId: string | null;
  projectName: string | null;
};

/** One query for the whole page, with each document's full visible count and limited uses. */
export function documentUsesQuery(
  tables: Tables,
  organisationId: string,
  policy: InitiativePolicy | null,
  ids: readonly string[],
  page: { limit: number; after?: ReferenceTarget },
) {
  const {
    documentLinks: projectLinks,
    issueDocumentReferences: issueLinks,
    projects,
    issues,
    documents,
  } = tables;
  const visible = visibleProjectFilter(policy, projects.id, projects.initiativeId);
  const { limit, after } = page;
  const places: Record<ReferenceKind, SQL> = {
    project: sql`
      select ${projectLinks.documentId}, 'project', ${projects.id},
        ${projects.name}, ${projects.archivedAt} is not null, null, null
      from ${projectLinks}
      inner join ${projects} on ${and(
        eq(projects.organisationId, projectLinks.organisationId),
        eq(projects.id, projectLinks.projectId),
      )}
      where ${and(
        eq(projectLinks.organisationId, organisationId),
        inArray(projectLinks.documentId, [...ids]),
        visible,
      )}`,
    issue: sql`
      select ${issueLinks.documentId}, 'issue', ${issues.id},
        ${issues.identifier} || ': ' || ${issues.title}, ${issues.archivedAt} is not null,
        ${projects.id}, ${projects.name}
      from ${issueLinks}
      inner join ${issues} on ${and(
        eq(issues.organisationId, issueLinks.organisationId),
        eq(issues.id, issueLinks.issueId),
      )}
      inner join ${projects} on ${and(
        eq(projects.organisationId, issues.organisationId),
        eq(projects.id, issues.projectId),
      )}
      where ${and(
        eq(issueLinks.organisationId, organisationId),
        inArray(issueLinks.documentId, [...ids]),
        visible,
      )}`,
  };
  return sql`
    with links (document_id, kind, id, label, archived, project_id, project_name) as (
      ${sql.join(Object.values(places), sql` union all `)}
    ), places as (
      select links.* from links
      inner join ${documents} on ${and(
        eq(documents.organisationId, organisationId),
        eq(documents.id, sql`links.document_id`),
        isCoreDocument(documents),
      )}
    ), ranked as (
      select places.*, row_number() over (partition by document_id order by kind, id) as position
      from places
      ${after ? sql`where (kind, id) > (${after.kind}, ${after.id})` : sql``}
    ), totals as (
      select document_id, cast(count(*) as integer) as total from places group by document_id
    )
    select totals.document_id as "documentId", totals.total as "totalCount",
      ranked.kind, ranked.id, ranked.label, ranked.archived,
      ranked.project_id as "projectId", ranked.project_name as "projectName"
    from totals
    left join ranked on ranked.document_id = totals.document_id and ranked.position <= ${limit + 1}
    order by totals.document_id, ranked.position
  `;
}

export function documentUses(rows: readonly UseRow[], limit: number): Map<string, DocumentUses> {
  const uses = new Map<string, DocumentUses>();
  for (const [documentId, group] of Map.groupBy(rows, (row) => row.documentId)) {
    const items = group.flatMap(({ kind, id, label, archived, projectId, projectName }) =>
      kind === null || id === null || label === null
        ? []
        : [
            {
              target: { kind, id },
              label,
              archived: Boolean(archived),
              project:
                projectId === null || projectName === null
                  ? null
                  : { id: projectId, name: projectName },
            },
          ],
    );
    uses.set(documentId, {
      items: items.slice(0, limit),
      more: items.length > limit,
      totalCount: group[0]?.totalCount ?? 0,
    });
  }
  return uses;
}
