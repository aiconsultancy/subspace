import { sql } from "drizzle-orm";
import { type Database } from "../../db";
import { issueRelations, issues } from "../../schema";
import { linkedRelationQuery } from "./query";
import type { LinkedRelationQuery, LinkedRelationRow } from "./selection";

type PgReader = Pick<(typeof Database)["Service"], "execute">;

/**
 * Selects one issue's linked rows in explicit bytewise key order. The caller owns the
 * repeatable-read transaction, cursor scope and issue DTO enrichment.
 */
export function selectLinkedRelationsPostgres(db: PgReader, query: LinkedRelationQuery) {
  return db.execute<LinkedRelationRow>(
    linkedRelationQuery(
      { issueRelations, issues },
      query,
      (text) => sql<string>`${text} collate "C"`,
    ),
    "objects",
  );
}
