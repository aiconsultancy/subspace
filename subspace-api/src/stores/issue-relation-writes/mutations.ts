import { and, eq, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { canonicalId } from "../workflow/scopes";
import type { RelationEdge } from "./contract";

/** Complete edge mutations; execution and the write transaction stay with the native store. */
export function relationMutations(
  table: typeof postgres.issueRelations | typeof sqlite.issueRelations,
  organisationId: string,
) {
  const org = canonicalId(organisationId);
  const targetId = sql`${sql.identifier(table.targetId.name)} as "targetId"`;
  const duplicateScope = (issueId: string) =>
    and(
      eq(table.organisationId, org),
      eq(table.kind, "duplicateOf"),
      eq(table.sourceId, canonicalId(issueId)),
    );
  const insertEdge = (edge: RelationEdge) => sql`
    insert into ${table} (
      ${sql.identifier(table.organisationId.name)}, ${sql.identifier(table.kind.name)},
      ${sql.identifier(table.sourceId.name)}, ${sql.identifier(table.targetId.name)}
    ) values (
      ${sql.param(org, table.organisationId)}, ${sql.param(edge.kind, table.kind)},
      ${sql.param(canonicalId(edge.sourceId), table.sourceId)},
      ${sql.param(canonicalId(edge.targetId), table.targetId)}
    )
  `;
  return {
    deleteEdge: (edge: RelationEdge) => sql`
      delete from ${table}
      where ${and(
        eq(table.organisationId, org),
        eq(table.kind, edge.kind),
        eq(table.sourceId, canonicalId(edge.sourceId)),
        eq(table.targetId, canonicalId(edge.targetId)),
      )}
      returning ${targetId}
    `,
    addEdge: (edge: RelationEdge) =>
      sql`${insertEdge(edge)} on conflict do nothing returning ${targetId}`,
    deleteDuplicateEdges: (issueId: string) =>
      sql`delete from ${table} where ${duplicateScope(issueId)} returning ${targetId}`,
    addDuplicateEdge: (sourceId: string, targetId: string) =>
      insertEdge({ kind: "duplicateOf", sourceId, targetId }),
  };
}
