import { and, eq, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { ReferenceKind, ReferenceTarget } from "./contract";

export type LinkTables = Pick<
  typeof postgres | typeof sqlite,
  "projectDocumentReferences" | "issueDocumentReferences"
>;

export function referenceLinks(tables: LinkTables, kind: ReferenceKind) {
  switch (kind) {
    case "project":
      return {
        table: tables.projectDocumentReferences,
        hostId: tables.projectDocumentReferences.projectId,
      };
    case "issue":
      return {
        table: tables.issueDocumentReferences,
        hostId: tables.issueDocumentReferences.issueId,
      };
  }
}

export function documentsLinkedTo(
  tables: LinkTables,
  organisationId: string,
  target: { readonly kind: ReferenceKind; readonly id: string | SQL },
) {
  const { table, hostId } = referenceLinks(tables, target.kind);
  return sql`(select ${table.documentId} from ${table}
    where ${and(eq(table.organisationId, organisationId), eq(hostId, target.id))})`;
}

export function changeLinkRows(
  tables: LinkTables,
  organisationId: string,
  target: ReferenceTarget,
  documentIds: readonly string[],
  attach: boolean,
) {
  const { table, hostId } = referenceLinks(tables, target.kind);
  if (attach) {
    const rows = documentIds.map((id) => sql`(${organisationId}, ${target.id}, ${id})`);
    return sql`insert into ${table} (organisation_id, ${sql.identifier(hostId.name)}, document_id)
      values ${sql.join(rows, sql`, `)} on conflict do nothing returning document_id`;
  }
  return sql`delete from ${table}
    where organisation_id = ${organisationId} and ${hostId} = ${target.id}
      and document_id in (${sql.join(
        documentIds.map((id) => sql`${id}`),
        sql`, `,
      )})
    returning document_id`;
}
