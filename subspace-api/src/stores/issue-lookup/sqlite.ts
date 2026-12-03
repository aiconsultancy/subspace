import type { SQL } from "drizzle-orm";
import type { SqliteDatabase } from "../../db/sqlite";
import { issueAliases, issues } from "../../db/sqlite-schema";
import { issueLookup } from "./query";

export function lookupIssueSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  return issueLookup(
    issues,
    issueAliases,
    (where) => db.select().from(issues).where(where),
    (where) => db.select({ id: issueAliases.issueId }).from(issueAliases).where(where),
    organisationId,
    reference,
    visible,
  );
}
