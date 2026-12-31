import { and, eq, inArray, or, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readableIds } from "../initiative-access/query";
import { resolveIssue, resolveIssueReferences } from "./reference";

type Reader<Row> = (
  where: SQL | undefined,
) => Effect.Effect<readonly Row[], EffectDrizzleQueryError>;

type Issues = typeof postgres.issues | typeof sqlite.issues;
type Aliases = typeof postgres.issueAliases | typeof sqlite.issueAliases;

function lookupPredicates(issues: Issues, aliases: Aliases, organisationId: string, visible?: SQL) {
  return {
    issue: (match: SQL | undefined) =>
      and(eq(issues.organisationId, organisationId), match, visible),
    alias: (match: SQL) => and(eq(aliases.organisationId, organisationId), match),
  };
}

export function issueLookup<Row>(
  issues: Issues,
  aliases: Aliases,
  readIssue: Reader<Row>,
  readAlias: Reader<{ readonly id: string }>,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  const where = lookupPredicates(issues, aliases, organisationId, visible);
  return resolveIssue(
    reference,
    (identifier) =>
      readAlias(where.alias(eq(aliases.identifier, identifier))).pipe(
        Effect.map(([row]) => row?.id),
      ),
    ({ kind, value }) =>
      readIssue(
        where.issue(kind === "id" ? eq(issues.id, value) : eq(issues.identifier, value)),
      ).pipe(Effect.map(([row]) => row)),
  );
}

export function issueBatchLookup<Row extends { id: string; identifier: string }>(
  {
    issues,
    issueAliases,
    projects,
  }: Pick<typeof postgres | typeof sqlite, "issues" | "issueAliases" | "projects">,
  readIssues: Reader<Row>,
  readAliases: Reader<{ readonly identifier: string; readonly issueId: string }>,
  organisationId: string,
  references: readonly string[],
  policy: InitiativePolicy | null,
) {
  const visible = policy
    ? inArray(issues.id, readableIds(projects, issues).readableIssues({ organisationId }, policy))
    : undefined;
  const where = lookupPredicates(issues, issueAliases, organisationId, visible);
  return resolveIssueReferences(
    references,
    (identifiers) => readAliases(where.alias(inArray(issueAliases.identifier, identifiers))),
    (ids, identifiers) =>
      readIssues(where.issue(or(inArray(issues.id, ids), inArray(issues.identifier, identifiers)))),
  );
}
