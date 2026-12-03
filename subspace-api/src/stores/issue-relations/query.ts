import { and, eq, or, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { LinkedRelationKind, LinkedRelationQuery } from "./selection";

type LinkedRelationTables = Pick<typeof postgres | typeof sqlite, "issueRelations" | "issues">;

/**
 * Shares one issue's linked-row predicates and projection. The native store supplies the collation
 * that orders the key, so each engine compares the same bytes.
 */
export function linkedRelationQueries<T extends LinkedRelationTables>(
  tables: T,
  query: LinkedRelationQuery,
  collate: (text: SQL<string>) => SQL<string>,
) {
  const { issueRelations, issues } = tables;
  const outgoing = eq(issueRelations.sourceId, query.issueId);
  const kind = sql<LinkedRelationKind>`case when ${outgoing} then ${issueRelations.kind}
    when ${issueRelations.kind} = 'blocks' then 'blockedBy'
    when ${issueRelations.kind} = 'duplicateOf' then 'duplicatedBy'
    else 'relatedTo' end
  `;
  const otherId = sql`case when ${outgoing} then ${issueRelations.targetId} else ${issueRelations.sourceId} end`;
  const key = collate(sql<string>`(${kind} || ':' || ${issues.identifier} || ':' || ${issues.id})`);
  const id: T["issues"]["id"] = issues.id;
  return {
    fields: { id, kind, key },
    join: and(eq(issues.organisationId, query.organisationId), eq(issues.id, otherId)),
    where: and(
      eq(issueRelations.organisationId, query.organisationId),
      or(outgoing, eq(issueRelations.targetId, query.issueId)),
      query.visible,
      query.anchor === undefined ? undefined : sql`${key} > ${query.anchor}`,
    ),
    key,
  };
}
