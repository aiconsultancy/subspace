import { and, eq, isNull, not, or, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { LinkedRelationQuery } from "./selection";

type LinkedRelationTables = Pick<typeof postgres | typeof sqlite, "issueRelations" | "issues">;

/** The issue that each selected issue duplicates, as a column of a query on issues. */
export const duplicateTarget = (
  { issueRelations, issues }: LinkedRelationTables,
  organisationId: string,
) => sql<string | null>`(
  select ${issueRelations.targetId} from ${issueRelations}
  where ${eq(issueRelations.organisationId, organisationId)}
    and ${issueRelations.kind} = 'duplicateOf'
    and ${eq(issueRelations.sourceId, issues.id)}
  limit 1
)`;

/** Filter the stored direction directly so each engine can use the source or target index. */
function relationEdge(table: LinkedRelationTables["issueRelations"], query: LinkedRelationQuery) {
  const outgoing = eq(table.sourceId, query.issueId);
  const incoming = eq(table.targetId, query.issueId);
  switch (query.kind) {
    case "blockedBy":
      return and(incoming, eq(table.kind, "blocks"));
    case "duplicatedBy":
      return and(incoming, eq(table.kind, "duplicateOf"));
    case "blocks":
    case "duplicateOf":
      return and(outgoing, eq(table.kind, query.kind));
    case "relatedTo":
      return and(or(outgoing, incoming), eq(table.kind, "relatedTo"));
    case undefined:
      return or(outgoing, incoming);
  }
}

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
  const savedDuplicate = query.savedDuplicateId;
  const edges = sql`
    select ${otherId} as target_id, ${kind} as kind
    from ${issueRelations}
    where ${and(
      eq(issueRelations.organisationId, query.organisationId),
      relationEdge(issueRelations, query),
      savedDuplicate === undefined
        ? undefined
        : not(
            and(
              eq(issueRelations.kind, "duplicateOf"),
              // Meanwhile the saved target can have become a duplicate of this issue instead.
              or(
                outgoing,
                savedDuplicate ? eq(issueRelations.sourceId, savedDuplicate) : undefined,
              ),
            )!,
          ),
    )}
    ${savedDuplicate ? sql`union all select ${savedDuplicate}, 'duplicateOf'` : sql.empty()}
  `;
  const key = collate(
    sql<string>`(edge.kind || ':' || ${issues.identifier} || ':' || ${issues.id})`,
  );
  return sql`
    select ${issues.id} as id, edge.kind as kind, ${key} as key
    from (${edges}) as edge
    inner join ${issues} on ${and(eq(issues.organisationId, query.organisationId), eq(issues.id, sql`edge.target_id`))}
    where ${and(
      sql`true`,
      query.visible,
      query.includeArchived === false ? isNull(issues.archivedAt) : undefined,
      query.anchor === undefined ? undefined : sql`${key} > ${query.anchor}`,
    )}
    order by ${key}
    limit ${query.limit}
  `;
}
