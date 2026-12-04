import { and, eq, or, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { LinkedRelationQuery } from "./selection";

type LinkedRelationTables = Pick<typeof postgres | typeof sqlite, "issueRelations" | "issues">;

export const duplicateTargetQuery = (
  { issueRelations }: Pick<LinkedRelationTables, "issueRelations">,
  organisationId: string,
  issueId: string,
) => sql`
  select ${issueRelations.targetId} as id from ${issueRelations}
  where ${eq(issueRelations.organisationId, organisationId)}
    and ${issueRelations.kind} = 'duplicateOf'
    and ${eq(issueRelations.sourceId, issueId)}
  limit 1
`;

/**
 * The native collation applies to both ordering and continuation within the caller's snapshot.
 */
export function linkedRelationQuery(
  tables: LinkedRelationTables,
  query: LinkedRelationQuery,
  collate: (text: SQL<string>) => SQL<string>,
) {
  const { issueRelations, issues } = tables;
  const outgoing = eq(issueRelations.sourceId, query.issueId);
  const kind = sql`case when ${outgoing} then ${issueRelations.kind}
    when ${issueRelations.kind} = 'blocks' then 'blockedBy'
    when ${issueRelations.kind} = 'duplicateOf' then 'duplicatedBy'
    else 'relatedTo' end
  `;
  const otherId = sql`case when ${outgoing} then ${issueRelations.targetId} else ${issueRelations.sourceId} end`;
  const key = collate(sql<string>`(${kind} || ':' || ${issues.identifier} || ':' || ${issues.id})`);
  return sql`
    select ${issues.id} as id, ${kind} as kind, ${key} as key
    from ${issueRelations}
    inner join ${issues} on ${and(eq(issues.organisationId, query.organisationId), eq(issues.id, otherId))}
    where ${and(
      eq(issueRelations.organisationId, query.organisationId),
      or(outgoing, eq(issueRelations.targetId, query.issueId)),
      query.visible,
      query.anchor === undefined ? undefined : sql`${key} > ${query.anchor}`,
    )}
    order by ${key}
    limit ${query.limit}
  `;
}
