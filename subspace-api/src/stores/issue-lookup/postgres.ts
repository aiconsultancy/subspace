import { and, eq, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { issueAliases, issues } from "../../schema";
import { resolveIssue } from "./reference";

export function lookupIssuePostgres(
  db: Pick<EffectPgDatabase, "select">,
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
