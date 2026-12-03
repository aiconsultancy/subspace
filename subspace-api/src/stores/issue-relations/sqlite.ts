import { and, eq, or, sql } from "drizzle-orm";
import { type SqliteDatabase } from "../../db/sqlite";
import { issueRelations, issues } from "../../db/sqlite-schema";
import type { LinkedRelationKind, LinkedRelationQuery } from "./selection";

type SqliteReader = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/**
 * Selects one issue's linked rows in explicit bytewise key order. SQLite's `BINARY` collation
 * compares the same UTF-8 bytes as PostgreSQL's `COLLATE "C"`.
 */
export function selectLinkedRelationsSqlite(db: SqliteReader, query: LinkedRelationQuery) {
  const outgoing = eq(issueRelations.sourceId, query.issueId);
  const kind = sql<LinkedRelationKind>`case when ${outgoing} then ${issueRelations.kind}
    when ${issueRelations.kind} = 'blocks' then 'blockedBy'
    when ${issueRelations.kind} = 'duplicateOf' then 'duplicatedBy'
    else 'relatedTo' end
  `;
  const otherId = sql`case when ${outgoing} then ${issueRelations.targetId} else ${issueRelations.sourceId} end`;
  const key = sql<string>`((${kind} || ':' || ${issues.identifier} || ':' || ${issues.id}) collate binary)`;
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
