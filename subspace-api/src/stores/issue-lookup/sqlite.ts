import { and, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { issueAliases, issues } from "../../db/sqlite-schema";
import { issueByReference } from "./query";

export function lookupIssueSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  return db
    .select()
    .from(issues)
    .where(and(issueByReference({ issues, issueAliases }, organisationId, reference), visible))
    .pipe(Effect.map(([row]) => row));
}
