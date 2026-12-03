import { sql } from "drizzle-orm";
import { type Database } from "../../db";
import { issueRelations, issues } from "../../schema";
import { linkedRelationQueries } from "./query";
import type { LinkedRelationQuery } from "./selection";

type PgReader = Pick<(typeof Database)["Service"], "select">;

/**
 * Selects one issue's linked rows in explicit bytewise key order. The caller owns the
 * repeatable-read transaction, cursor scope and issue DTO enrichment.
 */
export function selectLinkedRelationsPostgres(db: PgReader, query: LinkedRelationQuery) {
  const linked = linkedRelationQueries(
    { issueRelations, issues },
    query,
    (text) => sql<string>`${text} collate "C"`,
  );
  return db
    .select(linked.fields)
    .from(issueRelations)
    .innerJoin(issues, linked.join)
    .where(linked.where)
    .orderBy(linked.key)
    .limit(query.limit);
}
