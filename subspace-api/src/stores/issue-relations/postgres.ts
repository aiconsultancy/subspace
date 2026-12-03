import { and, eq, or, sql } from "drizzle-orm";
import { type Database } from "../../db";
import { issueRelations, issues } from "../../schema";
import type { LinkedRelationQuery } from "./selection";

type PgReader = Pick<(typeof Database)["Service"], "select">;

/**
 * Selects one issue's linked rows in explicit bytewise key order. The caller owns the
 * repeatable-read transaction, cursor scope and issue DTO enrichment.
 */
export function selectLinkedRelationsPostgres(db: PgReader, query: LinkedRelationQuery) {
  const outgoing = eq(issueRelations.sourceId, query.issueId);
  const kind = sql<typeof issueRelations.$inferSelect.kind | "blockedBy" | "duplicatedBy">`
            case when ${outgoing} then ${issueRelations.kind}
              when ${issueRelations.kind} = 'blocks' then 'blockedBy'
              when ${issueRelations.kind} = 'duplicateOf' then 'duplicatedBy'
              else 'relatedTo' end
          `;
  const otherId = sql`case when ${outgoing} then ${issueRelations.targetId} else ${issueRelations.sourceId} end`;
  const key = sql<string>`(${kind} || ':' || ${issues.identifier} || ':' || ${issues.id}) collate "C"`;
  return db
    .select({ id: issues.id, kind, key })
    .from(issueRelations)
    .innerJoin(issues, and(eq(issues.organisationId, query.organisationId), eq(issues.id, otherId)))
    .where(
      and(
        eq(issueRelations.organisationId, query.organisationId),
        or(outgoing, eq(issueRelations.targetId, query.issueId)),
        query.visible,
        query.anchor === undefined ? undefined : sql`${key} > ${query.anchor}`,
      ),
    )
    .orderBy(key)
    .limit(query.limit);
}
