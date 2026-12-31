import type { SQL } from "drizzle-orm";
import type { SqliteDatabase } from "../../db/sqlite";
import { issueAliases, issues, projects } from "../../db/sqlite-schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { issueBatchLookup, issueLookup } from "./query";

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

export function lookupIssuesSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  references: readonly string[],
  policy: InitiativePolicy | null,
) {
  const select = (where?: SQL) => db.select().from(issues).where(where);
  return issueBatchLookup(
    { issues, issueAliases, projects },
    (first, second) => (second ? select(first).unionAll(select(second)) : select(first)),
    (where) =>
      db
        .select({ identifier: issueAliases.identifier, issueId: issueAliases.issueId })
        .from(issueAliases)
        .where(where),
    organisationId,
    references,
    policy,
  );
}
