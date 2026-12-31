import type { SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { issueAliases, issues, projects } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { issueBatchLookup, issueLookup } from "./query";

export function lookupIssuePostgres(
  db: Pick<EffectPgDatabase, "select">,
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

export function lookupIssuesPostgres(
  db: Pick<EffectPgDatabase, "select">,
  organisationId: string,
  references: readonly string[],
  policy: InitiativePolicy | null,
) {
  return issueBatchLookup(
    { issues, issueAliases, projects },
    (where) => db.select().from(issues).where(where),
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
