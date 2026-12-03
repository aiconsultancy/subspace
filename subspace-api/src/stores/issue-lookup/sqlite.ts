import { and, eq, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { issueAliases, issues } from "../../db/sqlite-schema";
import { resolveIssue } from "./reference";

export function lookupIssueSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  return resolveIssue(
    reference,
    (identifier) =>
      db
        .select({ id: issueAliases.issueId })
        .from(issueAliases)
        .where(
          and(
            eq(issueAliases.organisationId, organisationId),
            eq(issueAliases.identifier, identifier),
          ),
        )
        .pipe(Effect.map(([row]) => row?.id)),
    ({ kind, value }) =>
      db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.organisationId, organisationId),
            kind === "id" ? eq(issues.id, value) : eq(issues.identifier, value),
            visible,
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  );
}
