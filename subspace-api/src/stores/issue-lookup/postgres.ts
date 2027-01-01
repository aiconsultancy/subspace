import { and, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { issueAliases, issues, projects } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { issueBatchLookup, issueByReference } from "./query";

export function lookupIssuePostgres(
  db: Pick<EffectPgDatabase, "select">,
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

export function lookupIssuesPostgres(
  db: Pick<EffectPgDatabase, "select">,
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
