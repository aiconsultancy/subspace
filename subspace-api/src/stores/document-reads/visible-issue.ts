import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { SqliteDatabase } from "../../db/sqlite";
import { issueAliases as sqliteAliases, issues as sqliteIssues } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readableProjectIds } from "../../initiative-policy";
import { issueAliases, issues } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readableProjectIdsSqlite } from "../initiative-access/sqlite";
import { resolveIssue } from "../issue-lookup/reference";

type Db = (typeof Database)["Service"];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** The issue a reference names, when its project is readable under the caller's policy. */
export function visibleIssuePostgres(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  reference: string,
) {
  const organisationId = member.organisationId;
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
            policy ? inArray(issues.projectId, readableProjectIds(db, member, policy)) : undefined,
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  );
}

/** The SQLite counterpart of `visibleIssuePostgres`, over the caller's connection or transaction. */
export function visibleIssueSqlite(
  db: Pick<SqliteDatabase, "select">,
  member: Member,
  policy: InitiativePolicy | null,
  reference: string,
) {
  const organisationId = canonical(member.organisationId);
  return resolveIssue(
    reference,
    (identifier) =>
      db
        .select({ id: sqliteAliases.issueId })
        .from(sqliteAliases)
        .where(
          and(
            eq(sqliteAliases.organisationId, organisationId),
            eq(sqliteAliases.identifier, identifier),
          ),
        )
        .pipe(Effect.map(([row]) => row?.id)),
    ({ kind, value }) =>
      db
        .select()
        .from(sqliteIssues)
        .where(
          and(
            eq(sqliteIssues.organisationId, organisationId),
            kind === "id" ? eq(sqliteIssues.id, value) : eq(sqliteIssues.identifier, value),
            policy
              ? inArray(sqliteIssues.projectId, readableProjectIdsSqlite(db, member, policy))
              : undefined,
          ),
        )
        .pipe(Effect.map(([row]) => row)),
  );
}
