import { sql } from "drizzle-orm";
import { type SqliteDatabase } from "../../db/sqlite";
import { issueRelations, issues } from "../../db/sqlite-schema";
import { linkedRelationQueries } from "./query";
import type { LinkedRelationQuery } from "./selection";

type SqliteReader = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/**
 * Selects one issue's linked rows in explicit bytewise key order. SQLite's `BINARY` collation
 * compares the same UTF-8 bytes as PostgreSQL's `COLLATE "C"`.
 */
export function selectLinkedRelationsSqlite(db: SqliteReader, query: LinkedRelationQuery) {
  const linked = linkedRelationQueries(
    { issueRelations, issues },
    query,
    (text) => sql<string>`(${text} collate binary)`,
  );
  return db
    .select(linked.fields)
    .from(issueRelations)
    .innerJoin(issues, linked.join)
    .where(linked.where)
    .orderBy(linked.key)
    .limit(query.limit);
}
